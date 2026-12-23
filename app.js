"use strict";
// Klartext front end. State comes from the local API, render() writes only what differs.

const $ = (id) => document.getElementById(id);
const part = (root, name) => root.querySelector(`[data-${name}]`);

const editor = $("editor");
const paste = $("paste");
const drafts = new Map(); // songId -> pasted text that is not saved yet
const form = $("editor-form");
const fields = form.elements;
const search = $("search");
const lyricsBox = $("lyrics");

let about = { packaged: false }; // which program this is, see /api/app
let ended = false;
let songs = null; // summaries without lyrics, null until the first answer
let plays = [];
let spotify = null;
let now = { status: "idle" };
let nowAt = 0; // performance.now() when `now` arrived
const details = new Map(); // songId -> { key, song, synced, lines }

const songById = (id) => songs?.find((song) => song.id === id);
const openId = () => decodeURIComponent(/^#\/song\/([^/]+)$/.exec(location.hash)?.[1] ?? "") || null;

// ---------- API ----------

async function api(path, method = "GET", body = {}) {
  let response, data;
  try {
    response = await fetch(path, {
      method,
      signal: AbortSignal.timeout(30000),
      ...(method !== "GET" && { headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }),
    });
    data = response.status === 204 ? null : await response.json().catch(() => null);
  } catch {
    const error = new Error(`Klartext antwortet nicht. Öffne ${about.packaged ? "das Programm noch einmal" : "„Klartext starten“"}, dann geht es hier von selbst weiter.`);
    error.offline = true;
    throw error;
  }
  if (!response.ok) throw new Error(data?.error ?? "Das hat nicht geklappt. Versuch es noch einmal.");
  return data;
}

let refreshRun = 0;
let refreshedAt = 0;
async function refresh() {
  const run = ++refreshRun;
  const [newSongs, newHistory] = await Promise.all([api("/api/songs"), api("/api/history")]);
  if (run !== refreshRun) return; // a newer refresh, for example after saving, wins
  songs = newSongs;
  plays = newHistory;
  refreshedAt = Date.now();
  render();
  loadGames();
}

// Full song for the open and the playing one, again whenever its summary has changed.
async function loadDetails() {
  await Promise.all([...new Set([openId(), now.songId])].map(async (id) => {
    const summary = songById(id);
    if (!summary) return;
    const key = [summary.updatedAt, summary.lookup, summary.hasLyrics].join("|");
    if (details.get(id)?.key === key) return;
    const song = await api(`/api/songs/${encodeURIComponent(id)}`);
    details.delete(id);
    details.set(id, { key, song, ...parseLyrics(song.lyrics) });
    if (details.size > 30) details.delete(details.keys().next().value); // the oldest, the app may run for days
    render();
  }));
}

let polling = false;
let pollTimer;
let offline = false;
async function poll() {
  if (polling || ended) return;
  polling = true;
  clearTimeout(pollTimer);
  try {
    if (!songs || offline) {
      spotify = await api("/api/spotify");
      await refresh();
      offline = false;
      await loadDetails();
    }
    const answer = await api("/api/now");
    const changed = answer.songId !== now.songId;
    now = answer;
    nowAt = performance.now();
    clearNotice("server");
    if (now.status === "error") notice(now.message ?? "Spotify antwortet gerade nicht. Klartext versucht es weiter.", "spotify");
    else clearNotice("spotify");
    if (now.status !== "error" && spotify.connected === (now.status === "disconnected")) spotify = await api("/api/spotify");
    // The server imports recent plays about once a minute.
    if (changed || !plays.length || songs.some((s) => s.lookup === "pending") || Date.now() - refreshedAt > 60000) await refresh();
    await loadDetails();
  } catch (error) {
    if (error.offline) {
      offline = true;
      now = { status: "idle" };
    }
    notice(error.message, "server");
  }
  render();
  polling = false;
  pollTimer = setTimeout(poll, pollDelay(now, position(), document.hidden));
}

// ---------- Helpers ----------

function setText(element, text) {
  if (element.textContent !== text) element.textContent = text;
}

function setCover(img, url) {
  if (!url) img.hidden = true;
  if ((img.getAttribute("src") ?? null) === (url || null)) return;
  img.hidden = !url;
  if (url) img.src = url;
  else img.removeAttribute("src");
}

let noticeSource = null;
function notice(text, source = "action") {
  noticeSource = source;
  setText($("notice"), text);
  $("notice").hidden = false;
}
function clearNotice(source) {
  if (noticeSource !== source) return;
  noticeSource = null;
  $("notice").hidden = true;
  setText($("notice"), "");
}

function showError(id, text) {
  $(id).textContent = text;
  $(id).hidden = !text;
}

// Runs a click action, a failure ends up in #notice.
const attempt = (action) => () => action().catch((error) => notice(error.message));

let answer = null; // closes #confirm and settles the open question
function ask(text, yesLabel) {
  $("confirm-text").textContent = text;
  $("confirm-yes").textContent = yesLabel;
  $("confirm").showModal();
  return new Promise((resolve) => {
    answer = (yes) => {
      $("confirm").close();
      resolve(yes);
    };
  });
}

function ago(iso) {
  const then = new Date(iso);
  const minutes = Math.floor((Date.now() - then) / 60000);
  if (minutes < 1) return "gerade eben";
  if (minutes < 60) return `vor ${minutes} Min.`;
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(iso).setHours(0, 0, 0, 0)) / 86400000);
  if (days === 0) return `vor ${Math.floor(minutes / 60)} Std.`;
  if (days === 1) return "gestern";
  if (days < 7) return `vor ${days} Tagen`;
  return then.toLocaleDateString("de-DE");
}

const fold = (text) => text.normalize("NFD").replace(/\p{M}/gu, "").toLowerCase();

// ---------- Rendering ----------

function render() {
  if (changing) return; // the change of view draws everything itself
  renderView();
  renderStage();
  tick();
  updateTicker();
}

function renderView() {
  let id = openId();
  if (id && songs && !songById(id)) {
    history.replaceState(null, "", "#/");
    shownId = id = null;
    notice("Diesen Song gibt es nicht mehr in deiner Sammlung.");
  }
  const daily = isDaily();
  document.body.dataset.view = id ? "song" : daily ? "daily" : "home";
  $("home").hidden = !!id || daily;
  $("daily").hidden = !daily;
  $("song").hidden = !id;
  $("connect").hidden = !!id || daily || !spotify || spotify.connected || localStorage.getItem("klartext-ohne-spotify") === "ja";
  renderNow();
  if (id) renderSong(songById(id));
  else if (!daily) renderHome();
  renderDaily();
  renderColours();
}

let nowShown = null; // the song on the card

function renderNow() {
  const song = songById(now.songId);
  const changed = !!song && !!nowShown && nowShown !== song.id;
  nowShown = song?.id ?? null;
  $("now").hidden = !song;
  if (!song) return;
  if (changed) changeNowCard();
  $("now").href = `#/song/${encodeURIComponent(song.id)}`;
  $("now").classList.toggle("is-paused", !now.isPlaying);
  setText($("now-state"), now.isPlaying ? "Läuft gerade" : "Pausiert");
  setText(part($("now"), "title"), song.title);
  setText(part($("now"), "artist"), song.artist);
  setCover(part($("now"), "cover"), song.cover);
}

// The old cover fades out over the new one, title and artist come up after it.
function changeNowCard() {
  if (reducedMotion.matches || stage.on || !$("now").offsetWidth) return;
  const img = part($("now"), "cover");
  if (!img.hidden) {
    const old = img.cloneNode();
    old.removeAttribute("data-cover");
    old.className = "is-leaving";
    img.after(old);
    const fade = () => { old.animate([{}, { opacity: 0 }], { duration: 700, easing: "ease-in-out", fill: "forwards" }).finished.then(() => old.remove()); };
    queueMicrotask(() => img.decode().then(fade, fade)); // by then it has its new address
  }
  for (const name of ["title", "artist"]) part($("now"), name).animate([{ opacity: 0, translate: "0 10px" }, {}], { duration: 500, delay: name === "title" ? 80 : 160, easing: "cubic-bezier(.2, .7, .2, 1)", fill: "backwards" });
}

const collator = new Intl.Collator("de", { numeric: true });
const sorters = {
  added: (a, b) => b.addedAt.localeCompare(a.addedAt),
  title: (a, b) => collator.compare(a.title, b.title),
  artist: (a, b) => collator.compare(a.artist, b.artist) || collator.compare(a.title, b.title),
};

function renderHome() {
  document.title = "Klartext.";
  const all = songs ?? [];
  const query = search.value.trim();

  const recent = new Map(); // newest play per song, history comes newest first
  for (const play of plays) {
    if (recent.size === 12) break;
    if (!recent.has(play.songId) && songById(play.songId)) recent.set(play.songId, play.playedAt);
  }
  $("recent-section").hidden = !recent.size || !!query;
  const places = reducedMotion.matches || stage.on ? [] : [...$("recent").children].map((row) => [row, row.getBoundingClientRect()]);
  renderRows($("recent"), [...recent].map(([id, playedAt]) => [songById(id), ago(playedAt)]));
  for (const [row, was] of places) {
    const is = row.getBoundingClientRect();
    if (!was.width || !is.width || (Math.abs(was.x - is.x) < 1 && Math.abs(was.y - is.y) < 1)) continue;
    row.animate([{ translate: `${was.x - is.x}px ${was.y - is.y}px` }, {}], { duration: 600, easing: "cubic-bezier(.3, 0, .1, 1)" });
  }

  const words = fold(query).split(/\s+/);
  const found = all.filter((song) => {
    const text = fold(`${song.title} ${song.artist} ${song.album ?? ""}`);
    return words.every((word) => text.includes(word));
  });
  found.sort(sorters[$("sort").value]);
  renderRows($("library"), found.map((song) => [song, lyricsState(song)]));

  setText($("song-count"), !all.length ? "" : query ? `${found.length} von ${all.length}` : all.length === 1 ? "1 Song" : `${all.length} Songs`);
  $("empty").hidden = found.length > 0;
  $("empty-add").hidden = !songs || all.length > 0;
  setText($("empty-text"),
    !songs ? (offline ? "Deine Songs konnten nicht geladen werden." : "Songs werden geladen.")
    : all.length ? `Kein Song passt zu „${query}“.`
    : spotify?.connected ? "Noch keine Songs. Spiel etwas auf Spotify oder füge einen Song hinzu."
    : "Noch keine Songs. Verbinde Spotify oder füge einen Song hinzu.");
}

function lyricsState(song) {
  if (song.hasLyrics) return song.hasSync ? "Läuft mit" : "";
  return { pending: "Lyrics werden gesucht", instrumental: "Instrumental" }[song.lookup] ?? "Keine Lyrics";
}

// Keeps existing rows in place so that focus, scroll and selection survive an update.
function renderRows(list, items) {
  const wanted = new Set(items.map(([song]) => song.id));
  const rows = new Map();
  for (const row of [...list.children]) {
    if (wanted.has(row.songId)) rows.set(row.songId, row);
    else row.remove();
  }
  let next = list.firstElementChild;
  for (const [song, meta] of items) {
    let row = rows.get(song.id);
    if (!row) {
      row = $("song-row").content.firstElementChild.cloneNode(true);
      row.songId = song.id;
      part(row, "link").href = `#/song/${encodeURIComponent(song.id)}`;
      part(row, "cover").hidden = true;
    }
    setText(part(row, "title"), song.title);
    setText(part(row, "artist"), song.artist);
    setText(part(row, "meta"), meta);
    setCover(part(row, "cover"), smallCover(song.cover));
    if (song.id === now.songId) row.setAttribute("aria-current", "true");
    else row.removeAttribute("aria-current");
    if (row === next) next = next.nextElementSibling;
    else list.insertBefore(row, next);
  }
}

let renderedLyrics = null; // id and text that #lyrics shows

function renderSong(summary) {
  if (!summary) return; // songs are still loading
  document.title = `${summary.title} – Klartext.`;
  setText($("song-title"), summary.title);
  setText($("song-artist"), summary.artist);
  setText($("song-album"), summary.album ?? "");
  setCover($("song-cover"), summary.cover);

  const detail = details.get(summary.id);
  const lyricsKey = detail ? `${summary.id}\n${detail.song.lyrics}` : null;
  if (lyricsKey !== renderedLyrics || !detail) {
    renderedLyrics = lyricsKey;
    shownLine = null;
    centredLine = null;
    manualLine = null;
    lyricsBox.classList.remove("has-played");
    lyricsBox.classList.toggle("is-synced", !!detail?.synced);
    lyricsBox.replaceChildren(...(detail?.lines ?? []).map((line) => lineElement(line, detail.synced)));
    if (detail && !reducedMotion.matches) lyricsBox.animate([{ opacity: 0 }, {}], { duration: 350, easing: "ease-out" });
  }
  const draft = drafts.get(summary.id) ?? "";
  if (paste.songId !== summary.id) {
    paste.songId = summary.id;
    paste.value = draft;
    showError("paste-error", "");
  }
  $("genius").href = geniusUrl(summary);
  $("no-lyrics").hidden = !detail || (detail.lines.length > 0 && !draft);
  setText($("no-lyrics-text"), detail?.lines.length ? "Inzwischen sind Lyrics da. Dein eingefügter Text ist noch nicht gespeichert." : {
    pending: "Lyrics werden gesucht. Sobald etwas gefunden ist, steht es hier.",
    missing: "Zu diesem Song wurden keine Lyrics gefunden.",
    instrumental: "Dieser Song ist als Instrumental eingetragen, er hat keinen Text.",
  }[detail?.song.lookup] ?? "Zu diesem Song sind noch keine Lyrics gespeichert.");
  setText($("lyrics-source"), !detail ? "Lyrics werden geladen."
    : !detail.lines.length ? ""
    : { lrclib: "Lyrics von lrclib.net", manual: "Von dir gespeichert" }[detail.song.source] ?? "");
}

function lineElement(line, synced) {
  const timed = synced && line.type === "line" && line.time !== null;
  const element = document.createElement(timed ? "button" : line.type === "gap" ? "div" : "p");
  element.className = line.type;
  element.textContent = line.text;
  if (timed) {
    element.type = "button";
    element.dataset.time = line.time;
  }
  return element;
}

// ---------- Colours ----------

let look = readLook(localStorage.getItem("textblatt-look"));
let coloursKey = null; // what the colours on screen were made from

// Resolves to the palette of a cover, null if there is none or it cannot be read.
async function coverColours(url) {
  if (!url) return null;
  try {
    const img = new Image();
    img.crossOrigin = "anonymous";
    img.src = url;
    await img.decode();
    const canvas = document.createElement("canvas");
    canvas.width = canvas.height = 32;
    const context = canvas.getContext("2d");
    context.drawImage(img, 0, 0, 32, 32);
    return coverPalette(context.getImageData(0, 0, 32, 32).data).map((rgb) => `rgb(${rgb.join(" ")})`);
  } catch {
    return null;
  }
}

async function renderColours() {
  // In the daily game the answer gives its colours only once it is known.
  const [open, playing] = [songById(openId() ?? (isDaily() ? round()?.solution?.songId : null)), songById(now.songId)];
  const url = (look.cover ? playing ?? open : open ?? playing)?.cover ?? null;
  const key = JSON.stringify([look, url]);
  if (key === coloursKey) return;
  coloursKey = key;
  const colours = await coverColours(url); // the old colours stay until the new ones are ready
  if (key !== coloursKey) return;
  const fromCover = look.cover && !!colours;
  const tint = look.accent !== "auto" && !fromCover ? look.accent : colours?.[0];
  if (tint) document.body.style.setProperty("--tint", tint);
  else document.body.style.removeProperty("--tint");
  document.documentElement.classList.toggle("is-accented", fromCover || look.accent !== "auto");
  document.documentElement.classList.toggle("has-backdrop", fromCover);
  showBackdrop(fromCover ? colours : null);
}

// Each palette is a layer of its own that fades in over the one before.
function showBackdrop(colours) {
  const old = [...$("backdrop").children];
  if (colours) {
    const layer = document.createElement("div");
    colours.forEach((colour, i) => {
      for (const element of [layer, document.documentElement]) element.style.setProperty(`--c${i + 1}`, colour);
    });
    $("backdrop").append(layer);
    layer.getBoundingClientRect(); // starts the transition from transparent
    layer.classList.add("is-shown");
  } else for (const layer of old) layer.classList.remove("is-shown");
  setTimeout(() => { for (const layer of old) layer.remove(); }, 1300);
}

// ---------- Playback ----------

let shownLine = null;
let centredLine = null; // null: centre again at the next chance
let manualLine = null; // line the reader clicked while the song is not playing
let pausedUntil = 0; // auto-scroll rests until then
let jump = true; // first scroll after opening a song is instant
let ticker = null;
let lineTimer;
const reducedMotion = matchMedia("(prefers-reduced-motion: reduce)");

function position() {
  if (now.progressMs == null) return 0; // Spotify does not always say
  const ms = now.progressMs + (now.isPlaying ? performance.now() - nowAt : 0);
  return Math.min(ms, now.durationMs || Infinity);
}

function tick() {
  const detail = details.get(now.songId);
  // The ticker is coarse, so the next line gets a timer of its own.
  clearTimeout(lineTimer);
  // So does the next second, the shown time has to tick evenly.
  const wait = !ticker ? Infinity : Math.min(1000 - position() % 1000, detail?.synced ? nextLineTime(detail.lines, position() / 1000) * 1000 - position() : Infinity);
  if (wait < 250) lineTimer = setTimeout(tick, wait + 1);
  if (stage.on) return followStage(); // the page behind the stage rests
  if (now.songId) {
    showTimes($("now-times"));
    $("now").style.setProperty("--progress", now.durationMs ? (position() / now.durationMs).toFixed(4) : 0);
    const line = detail?.synced ? detail.lines[lineIndexAt(detail.lines, position() / 1000)] : null;
    const text = line?.type === "line" ? line.text : "";
    if ($("now-line").textContent !== text) {
      setText($("now-line"), text);
      if (!reducedMotion.matches) $("now-line").animate([{ opacity: 0, translate: "0 8px" }, {}], { duration: 350, easing: "ease-out" });
    }
  }
  followLyrics();
}

// Spotify's answers differ by some milliseconds: that alone must not flip back to the line before.
function currentLine(detail, shown) {
  const seconds = position() / 1000;
  const index = lineIndexAt(detail.lines, seconds);
  return now.isPlaying && index < shown && detail.lines[shown]?.time - seconds < .4 ? shown : index;
}

const nextLineTime = (lines, seconds) => lines.find((line) => line.time !== null && line.time > seconds)?.time ?? Infinity;

function updateTicker() {
  const run = !!now.isPlaying && !document.hidden;
  if (run && !ticker) ticker = setInterval(tick, 200);
  if (!run) {
    clearInterval(ticker);
    ticker = null;
  }
}

const openSongPlays = () => !!now.isPlaying && now.songId === openId();

function followLyrics() {
  const id = openId();
  const detail = details.get(id);
  if (!id || !detail?.synced) {
    $("follow").hidden = true;
    return;
  }
  // The address changes a moment before the lyrics on screen do.
  if (renderedLyrics !== `${id}\n${detail.song.lyrics}`) return;
  const plays = now.songId === id;
  const live = openSongPlays();
  if (live) manualLine = null;
  // Room above the first line, so that it can sit in the middle too. Stays until the lyrics change.
  if (plays && !lyricsBox.classList.contains("has-played")) {
    const top = lyricsBox.lastElementChild.getBoundingClientRect().top;
    lyricsBox.classList.add("has-played");
    // What is being read stays where it is, then it glides.
    if (!jump) scrollBy({ top: lyricsBox.lastElementChild.getBoundingClientRect().top - top, behavior: "instant" });
  }
  const index = manualLine ?? (plays ? currentLine(detail, shownLine) : -1);
  const resting = performance.now() < pausedUntil;
  $("follow").hidden = !(live && resting);
  lyricsBox.classList.toggle("is-focused", live && !resting);

  if (index !== shownLine) {
    shownLine = index;
    // Fast lines get faster transitions, so each one arrives before the next begins.
    const gap = live && index >= 0 ? nextLineTime(detail.lines, detail.lines[index].time) - detail.lines[index].time : Infinity;
    lyricsBox.style.setProperty("--glide", `${Math.max(.12, Math.min(.5, gap * .7)).toFixed(2)}s`);
    glideRate = Math.max(7, Math.min(20, 5 / gap));
    [...lyricsBox.children].forEach((element, i) => {
      element.style.setProperty("--distance", Math.min(Math.abs(i - index), 4));
      if (!element.classList.contains("line")) return;
      element.classList.toggle("is-current", i === index);
      element.classList.toggle("is-past", i < index);
    });
  }
  // Before the first line there is nothing to centre, unless the song was wound back to there.
  if (index !== centredLine && !resting && (index >= 0 || centredLine !== null)) {
    centredLine = index;
    glideTo(lyricsBox.children[Math.max(index, 0)]);
    jump = false;
  }
}

let glide = null; // the running scroll: { x, speed, target, at, frame }
let glideRate = 7; // higher is faster

function stopGlide() {
  if (glide) cancelAnimationFrame(glide.frame);
  glide = null;
}

// Scrolls the element to the middle like a damped spring: a new target bends the movement instead of restarting it.
function glideTo(element) {
  const box = element.getBoundingClientRect();
  const max = document.documentElement.scrollHeight - innerHeight;
  const target = Math.max(0, Math.min(max, scrollY + box.top + box.height / 2 - innerHeight / 2));
  if (jump || reducedMotion.matches) {
    stopGlide();
    scrollTo({ top: target, behavior: "instant" });
    return;
  }
  const running = glide !== null;
  glide ??= { x: scrollY, speed: 0, at: performance.now() };
  glide.target = target;
  // After a long seek only the last stretch glides.
  if (Math.abs(target - glide.x) > innerHeight) {
    glide.x = target - Math.sign(target - glide.x) * innerHeight / 2;
    glide.speed = 0;
  }
  if (!running) glide.frame = requestAnimationFrame(glideStep);
}

function glideStep(at) {
  const seconds = Math.max(0, Math.min(.05, (at - glide.at) / 1000));
  const offset = glide.x - glide.target;
  const push = (glide.speed + glideRate * offset) * seconds;
  const fade = Math.exp(-glideRate * seconds);
  glide.at = at;
  glide.x = glide.target + (offset + push) * fade;
  glide.speed = (glide.speed - glideRate * push) * fade;
  const done = Math.abs(glide.x - glide.target) < .5 && Math.abs(glide.speed) < 5;
  scrollTo({ top: done ? glide.target : glide.x, behavior: "instant" });
  if (done) glide = null;
  else glide.frame = requestAnimationFrame(glideStep);
}

function userScrolled() {
  if (stage.on || document.querySelector("dialog[open]")) return;
  stopGlide();
  if (!openSongPlays()) return;
  pausedUntil = performance.now() + 4000;
  centredLine = null; // centre again after the rest
  followLyrics();
}

addEventListener("wheel", (event) => { if (!event.ctrlKey) userScrolled(); }, { passive: true });
addEventListener("touchmove", userScrolled, { passive: true });
addEventListener("pointerdown", (event) => {
  // A press beyond the client area of a scroll container is a press on its scrollbar.
  const box = event.target;
  if (box.contains(lyricsBox) && event.clientX >= box.getBoundingClientRect().left + box.clientLeft + box.clientWidth) userScrolled();
});
addEventListener("resize", () => { centredLine = null; });
// While resting the app never scrolls, so any scroll is the user's: dragging the scrollbar, momentum.
document.addEventListener("scroll", () => { if (performance.now() < pausedUntil) userScrolled(); }, { capture: true, passive: true });

$("follow").addEventListener("click", () => {
  pausedUntil = 0;
  followLyrics();
});

lyricsBox.addEventListener("click", (event) => {
  const line = event.target.closest("button.line");
  if (!line || openSongPlays()) return;
  manualLine = [...lyricsBox.children].indexOf(line);
  pausedUntil = 0;
  followLyrics();
});

// ---------- Hover ----------

// Covers lean towards the pointer. Only their own custom properties change, the style sheet does the rest.
if (matchMedia("(hover: hover)").matches) {
  let leaning = null;
  document.addEventListener("pointermove", (event) => {
    const target = reducedMotion.matches || stage.on ? null : event.target.closest?.("#recent .song-row, #now-box, .song-side");
    const cover = target?.querySelector(".cover") ?? null;
    if (leaning && leaning !== cover) for (const name of ["--lean-x", "--lean-y"]) leaning.style.removeProperty(name);
    leaning = cover;
    if (!cover) return;
    const box = target.getBoundingClientRect();
    cover.style.setProperty("--lean-y", `${((event.clientX - box.left) / box.width - .5) * 14}deg`);
    cover.style.setProperty("--lean-x", `${(.5 - (event.clientY - box.top) / box.height) * 14}deg`);
  }, { passive: true });
}

// ---------- Views and keys ----------

const viewId = () => openId() ?? (isRematch() ? "rematch" : isDaily() ? "daily" : null); // null: the start page
let shownId = viewId();
let homeScroll = 0;
let changing = false; // from the click until the browser has its picture of the old view
let clickedCover = null; // the cover a song was opened from
let viewRun = 0; // the newest change of view wins
let flyingCover = null;
let flight = null; // the running change of view

function fly(cover) {
  if (flyingCover) flyingCover.style.viewTransitionName = "";
  flyingCover = cover;
  if (cover) cover.style.viewTransitionName = "cover";
}

// The cover travels between the list and the sheet, the rest fades.
function changeView(songId, update) {
  const run = ++viewRun;
  if (!document.startViewTransition || reducedMotion.matches || stage.on || document.hidden) {
    changing = false;
    return update();
  }
  const inView = (cover) => {
    const box = cover?.getBoundingClientRect();
    return box?.width && box.bottom > 0 && box.top < innerHeight ? cover : null;
  };
  const clicked = clickedCover?.isConnected && (clickedCover.closest(".song-row, #daily-sleeve")?.songId ?? now.songId) === songId ? clickedCover : null;
  const cover = () => openId() ? $("song-cover").parentElement
    : inView(clicked ?? [...document.querySelectorAll("#recent .song-row, #library .song-row")].find((row) => row.songId === songId)?.querySelector(".cover"));
  const from = openId() ? inView(clicked) : inView($("song-cover").parentElement);
  // Turned back in mid-air: the flight goes on from there.
  const air = flyingCover && !changing ? getComputedStyle(document.documentElement, "::view-transition-group(cover)") : null;
  const midAir = air && air.transform !== "none" ? { transform: air.transform, width: air.width, height: air.height } : null;
  fly(from);
  changing = true;
  const change = document.startViewTransition(() => {
    if (run !== viewRun) return;
    changing = false;
    update();
    fly(from && cover());
  });
  change.ready.then(() => {
    if (midAir && flyingCover) document.documentElement.animate([midAir, {}], { pseudoElement: "::view-transition-group(cover)", duration: 500, easing: "cubic-bezier(.4, 0, .1, 1)" });
  }, () => {}); // skipped, for example because the next one has started
  flight = change;
  change.finished.finally(() => {
    if (run !== viewRun) return;
    fly(null);
    flight = null;
  });
}

// While a view changes the browser gives every click to the page as a whole. It is meant for what lies there.
document.addEventListener("click", (event) => {
  if (!flight || event.target !== document.documentElement) return;
  flight.finished.then(() => document.elementFromPoint(event.clientX, event.clientY)?.closest("a, button")?.click());
  flight.skipTransition();
});

document.addEventListener("click", (event) => {
  const link = event.target.closest(".song-row a, #now, #daily-open");
  if (link) clickedCover = link.id === "daily-open" ? $("daily-sleeve") : link.querySelector(".cover");
}, true);
history.scrollRestoration = "manual";

addEventListener("hashchange", (event) => {
  if ($("confirm").open) answer(false);
  for (const id of ["settings", "look"]) if ($(id).open) $(id).close();
  if (editor.open) {
    if (saving || isDirty()) {
      history.pushState(null, "", event.oldURL); // stay here until the text is saved or given up
      closeEditor().then((closed) => { if (closed) history.back(); });
      return;
    }
    editor.close();
  }
  const id = viewId();
  const cameFrom = shownId;
  if (id === cameFrom) return;
  if (!cameFrom) homeScroll = scrollY;
  shownId = id;
  pausedUntil = 0;
  centredLine = null;
  jump = true;
  stopGlide();
  clearNotice("action");
  changeView(id ?? cameFrom, () => {
    renderView();
    updateTicker();
    // First to the top, then tick() brings the current line to the middle.
    scrollTo({ top: id ? 0 : homeScroll, behavior: "instant" });
    tick();
    if (document.activeElement !== search) {
      const row = [...$("library").children].find((li) => li.songId === cameFrom);
      const target = isDaily() ? $(round()?.status === "playing" && matchMedia("(hover: hover)").matches ? "guess" : "daily-back")
        : id ? $("back") : ["daily", "rematch"].includes(cameFrom) ? $("daily-link") : row && part(row, "link");
      target?.focus({ preventScroll: true });
    }
  });
  loadDetails().catch((error) => notice(error.message));
});

document.addEventListener("keydown", (event) => {
  const typing = event.target.matches("input, textarea, select");
  const plain = !event.ctrlKey && !event.altKey && !event.metaKey;
  if (stage.on) {
    if (event.key === "Escape" || (plain && event.key.toLowerCase() === "f" && !event.repeat)) leaveStage();
    return;
  }
  if (event.key === "Escape") {
    if ($("settings").open || $("look").open) return; // the browser closes it
    if ($("confirm").open || editor.open) {
      // Left to itself, Chrome can close the editor together with the question on top of it.
      event.preventDefault();
      if (event.repeat) return;
      if ($("confirm").open) answer(false);
      else closeEditor();
    } else if (viewId() && !(event.target === search && search.value)) location.hash = isRematch() ? "#/daily" : "#/";
    return;
  }
  if (document.querySelector("dialog[open]") || typing) return;
  if (plain && event.key.toLowerCase() === "f" && !event.repeat) enterStage();
  else if (event.key === "/" && plain) {
    event.preventDefault();
    const field = isDaily() ? $("guess") : search;
    field.focus();
    field.select();
  } else if (["ArrowUp", "ArrowDown", "PageUp", "PageDown", "Home", "End", "Tab"].includes(event.key)
    || (event.key === " " && !event.target.matches("button"))) userScrolled();
});

search.addEventListener("input", () => {
  if (openId()) {
    homeScroll = 0;
    location.hash = "#/";
  } else {
    renderHome();
    renderDailyCard();
  }
});
$("sort").addEventListener("change", renderHome);

document.addEventListener("visibilitychange", () => {
  if (document.hidden) updateTicker();
  else poll();
});

// Covers that cannot be loaded count as missing.
document.addEventListener("error", (event) => { if (event.target instanceof HTMLImageElement) event.target.hidden = true; }, true);

// ---------- Editor ----------

let editing = null; // the song being edited, null for a new one
let initial = {}; // field values when the dialog opened
let saving = false;
let searchRun = 0;
let searching = false;

const fieldNames = ["title", "artist", "album", "lyrics"];
const values = () => Object.fromEntries(fieldNames.map((name) => [name, fields[name].value]));
const isDirty = () => fieldNames.some((name) => fields[name].value !== initial[name]);

function openEditor(song = null) {
  editing = song;
  for (const name of fieldNames) fields[name].value = song?.[name] ?? "";
  initial = values();
  searchRun++;
  setSearching(false);
  $("editor-heading").textContent = song ? "Song bearbeiten" : "Song hinzufügen";
  $("editor-results").replaceChildren();
  $("editor-results").hidden = true;
  showError("editor-error", "");
  editor.showModal();
}

// -> true if the dialog is closed
async function closeEditor() {
  if (saving) return false;
  if (isDirty() && !(await ask("Deine Änderungen sind noch nicht gespeichert. Verwerfen?", "Verwerfen"))) return false;
  initial = values(); // given up, so no longer dirty
  editor.close();
  return true;
}

function setSearching(on) {
  searching = on;
  $("editor-search").setAttribute("aria-disabled", on);
  $("editor-search").textContent = on ? "Suche läuft" : "Lyrics suchen";
}

async function searchLyrics() {
  if (searching) return;
  const query = `${fields.title.value} ${fields.artist.value}`.trim();
  if (!query) return showError("editor-error", "Gib zuerst Titel und Künstler ein.");
  const run = ++searchRun;
  setSearching(true);
  showError("editor-error", "");
  let results = [];
  let problem = "";
  try {
    results = (await api(`/api/lyrics/search?q=${encodeURIComponent(query)}`)).filter((result) => result.lyrics);
    if (!results.length) problem = "Nichts gefunden. Prüfe Titel und Künstler oder füge den Text selbst ein.";
  } catch (error) {
    problem = error.message;
  }
  if (run !== searchRun) return; // the dialog was opened anew meanwhile
  setSearching(false);
  showError("editor-error", problem);
  $("editor-results").hidden = !results.length;
  $("editor-results").replaceChildren(...results.map((result) => {
    const row = $("result-row").content.firstElementChild.cloneNode(true);
    part(row, "title").textContent = result.title;
    part(row, "artist").textContent = result.artist;
    part(row, "meta").textContent = [result.album, result.durationMs && clock(result.durationMs), result.hasSync && "mit Zeitstempeln"].filter(Boolean).join(", ");
    row.querySelector("button").addEventListener("click", () => takeResult(result));
    return row;
  }));
}

async function takeResult(result) {
  const text = result.lyrics.replace(/\r\n?/g, "\n");
  const present = fields.lyrics.value;
  if (present.trim() && present !== text && !(await ask("Im Feld steht schon ein Text. Durch diesen ersetzen?", "Ersetzen"))) return;
  fields.lyrics.value = text;
  fields.lyrics.scrollTop = 0;
  for (const name of ["title", "artist", "album"]) fields[name].value ||= result[name] ?? "";
}

form.addEventListener("submit", async (event) => {
  event.preventDefault();
  if (saving) return;
  saving = true;
  $("editor-save").setAttribute("aria-disabled", "true");
  showError("editor-error", "");
  let saved;
  try {
    const all = values();
    // Only changed fields: sending untouched lyrics would mark them as entered by hand.
    const changed = Object.fromEntries(fieldNames.filter((name) => all[name] !== initial[name]).map((name) => [name, all[name]]));
    if (!editing) saved = await api("/api/songs", "POST", all);
    else if (Object.keys(changed).length) saved = await api(`/api/songs/${encodeURIComponent(editing.id)}`, "PUT", changed);
  } catch (error) {
    showError("editor-error", error.message);
    return;
  } finally {
    saving = false;
    $("editor-save").setAttribute("aria-disabled", "false");
  }
  initial = values();
  editor.close();
  if (!saved) return;
  try {
    await refresh();
    if (!editing) location.hash = `#/song/${encodeURIComponent(saved.id)}`;
    await loadDetails();
  } catch (error) {
    notice(error.message);
  }
});

editor.addEventListener("cancel", (event) => {
  event.preventDefault();
  closeEditor();
});
$("editor-cancel").addEventListener("click", closeEditor);
$("editor-search").addEventListener("click", searchLyrics);
$("editor-genius").addEventListener("click", () => {
  if (!`${fields.title.value}${fields.artist.value}`.trim()) return showError("editor-error", "Gib zuerst Titel und Künstler ein.");
  open(geniusUrl({ title: fields.title.value, artist: fields.artist.value }), "_blank", "noopener");
});
for (const id of ["add-song", "empty-add"]) $(id).addEventListener("click", () => openEditor());

addEventListener("beforeunload", (event) => {
  if ((editor.open && isDirty()) || drafts.size) event.preventDefault();
});

// The editor needs the current lyrics, so it always starts from a fresh copy.
const editOpenSong = (then) => attempt(async () => {
  const id = openId();
  const song = await api(`/api/songs/${encodeURIComponent(id)}`);
  if (openId() !== id || document.querySelector("dialog[open]")) return;
  openEditor(song);
  then?.();
});
$("edit-song").addEventListener("click", editOpenSong());
const geniusUrl = ({ title, artist }) =>
  `https://genius.com/search?q=${encodeURIComponent(`${artist.split(", ")[0]} ${coreTitle(title)}`.trim())}`;

// Text from a lyrics page is cleaned while it is pasted, so what the field shows is what gets saved.
for (const field of [paste, fields.lyrics]) {
  field.addEventListener("paste", (event) => {
    const text = event.clipboardData.getData("text/plain");
    if (!/\n/.test(text.trim())) return; // a word or a line goes in as it is
    event.preventDefault();
    // Keeps Ctrl+Z working, which setting the value would not.
    if (!document.execCommand("insertText", false, cleanLyrics(text))) field.setRangeText(cleanLyrics(text), field.selectionStart, field.selectionEnd, "end");
  });
}

paste.addEventListener("input", () => {
  if (paste.value.trim()) drafts.set(paste.songId, paste.value);
  else drafts.delete(paste.songId);
});

$("paste-form").addEventListener("submit", async (event) => {
  event.preventDefault();
  if ($("paste-save").disabled) return;
  const { songId, value } = paste;
  if (!value.trim()) return showError("paste-error", "Füge zuerst einen Text ein.");
  $("paste-save").disabled = true;
  showError("paste-error", "");
  try {
    await api(`/api/songs/${encodeURIComponent(songId)}`, "PUT", { lyrics: value });
    drafts.delete(songId);
    if (paste.songId === songId) paste.value = "";
    await refresh();
    await loadDetails();
  } catch (error) {
    showError("paste-error", error.message);
  } finally {
    $("paste-save").disabled = false;
  }
});
$("find-lyrics").addEventListener("click", editOpenSong(searchLyrics));

$("delete-song").addEventListener("click", attempt(async () => {
  const song = songById(openId());
  if (!song || !(await ask(`„${song.title}“ mit Lyrics und Verlauf löschen? Das lässt sich nicht rückgängig machen.`, "Löschen"))) return;
  await api(`/api/songs/${encodeURIComponent(song.id)}`, "DELETE");
  drafts.delete(song.id);
  if (openId() === song.id) location.hash = "#/";
  await refresh();
}));
$("confirm-no").addEventListener("click", () => answer(false));
$("confirm-yes").addEventListener("click", () => answer(true));
$("confirm").addEventListener("cancel", (event) => {
  event.preventDefault();
  answer(false);
});

// ---------- Spotify settings ----------

const clientId = $("client-id");

function renderSettings() {
  $("settings-connected").hidden = !spotify.connected;
  $("settings-setup").hidden = spotify.connected;
  $("redirect-uri").textContent = spotify.redirectUri;
  clientId.value = spotify.clientId ?? "";
  showError("settings-error", "");
}

const openSettings = attempt(async () => {
  spotify = await api("/api/spotify");
  if (document.querySelector("dialog[open]")) return;
  renderSettings();
  $("settings").showModal();
});
$("open-settings").addEventListener("click", openSettings);
$("connect-open").addEventListener("click", openSettings);
$("connect-skip").addEventListener("click", () => {
  localStorage.setItem("klartext-ohne-spotify", "ja");
  render();
  openEditor();
});
$("settings-close").addEventListener("click", () => $("settings").close());

$("copy-uri").addEventListener("click", async () => {
  try {
    await navigator.clipboard.writeText(spotify.redirectUri);
    $("copy-uri").textContent = "Kopiert";
    setTimeout(() => { $("copy-uri").textContent = "Kopieren"; }, 2000);
  } catch {
    showError("settings-error", "Kopieren hat nicht geklappt. Halte die Adresse gedrückt und tippe auf „Kopieren“.");
  }
});

clientId.addEventListener("input", () => {
  clientId.value = clientId.value.trim();
  clientId.setCustomValidity(clientId.validity.patternMismatch ? "Die Client ID hat 32 Zeichen, nur Ziffern und die Buchstaben a bis f." : "");
});

$("settings-setup").addEventListener("submit", async (event) => {
  event.preventDefault();
  try {
    await api("/api/spotify", "PUT", { clientId: clientId.value });
    location.href = await klartextLogin();
  } catch (error) {
    showError("settings-error", error.message);
  }
});

$("disconnect").addEventListener("click", async () => {
  try {
    await api("/api/spotify/disconnect", "POST");
    spotify = await api("/api/spotify");
    now = { status: "disconnected" };
    renderSettings();
    render();
  } catch (error) {
    $("settings").close();
    notice(error.message);
  }
});

// ---------- Look ----------

const lookForm = $("look-form");

function addChoice(template, list, value, name) {
  const choice = $(template).content.firstElementChild.cloneNode(true);
  choice.querySelector("input").value = value;
  part(choice, "name").textContent = name;
  $(list).append(choice);
  return choice;
}
for (const [id, name] of STYLES) addChoice("style-choice", "styles", id, name).querySelector(".preview").dataset.style = id;
addChoice("accent-choice", "accents", "auto", "Automatisch");
for (const [colour, name] of ACCENTS) addChoice("accent-choice", "accents", colour, name).querySelector(".dot").style.background = colour;
const ownChoice = addChoice("accent-choice", "accents", "own", "Eigene");
const ownColour = Object.assign(document.createElement("input"), { type: "color", ariaLabel: "Eigene Akzentfarbe" });
ownChoice.querySelector(".dot").replaceWith(ownColour);

for (const [id, name] of FONTS) addChoice("font-choice", "fonts", id, name).dataset.font = id;

$("open-look").addEventListener("click", () => {
  const { style, accent, cover, font } = lookForm.elements;
  font.value = look.font;
  style.value = look.style;
  cover.checked = look.cover;
  const known = look.accent === "auto" || ACCENTS.some(([colour]) => colour === look.accent);
  accent.value = known ? look.accent : "own";
  ownColour.value = look.accent === "auto" ? ACCENTS[0][0] : look.accent;
  $("look").showModal();
});
$("look-close").addEventListener("click", () => $("look").close());
ownColour.addEventListener("click", () => { lookForm.elements.accent.value = "own"; });

lookForm.addEventListener("input", () => {
  const { style, accent, cover, font } = lookForm.elements;
  look = { style: style.value, accent: accent.value === "own" ? ownColour.value : accent.value, cover: cover.checked, font: font.value };
  Object.assign(document.documentElement.dataset, { style: look.style, font: look.font });
  localStorage.setItem("textblatt-look", JSON.stringify(look));
  renderColours();
});
lookForm.addEventListener("submit", (event) => event.preventDefault());

// ---------- Program ----------

// Only the program that gets passed on has a button to quit, and wants to know whether a window is open.
async function setUpProgram() {
  try {
    about = await api("/api/app");
  } catch {
    return;
  }
  if (!about.packaged) return;
  $("quit").hidden = false;
  $("app-version").textContent = `Klartext. Version ${about.version}`;
  let alive;
  const connect = () => {
    alive = new EventSource("/api/alive");
    alive.addEventListener("quit", showEnd);
  };
  const showEnd = () => {
    alive.close();
    ended = true;
    clearTimeout(pollTimer);
    drafts.clear();
    if (stage.on) leaveStage();
    for (const dialog of document.querySelectorAll("dialog[open]")) dialog.close();
    document.body.classList.add("is-ended");
    $("ended").hidden = false;
    document.title = "Klartext. ist beendet";
    window.close(); // works only in a window the program has opened, otherwise the text stays
  };
  connect();
  // The browser may keep a page it has left, with its connection, and show it again on "back".
  addEventListener("pagehide", () => alive.close());
  addEventListener("pageshow", (event) => { if (event.persisted && !ended) connect(); });
}
$("quit").addEventListener("click", attempt(async () => {
  if (drafts.size && !(await ask("Du hast eingefügten Text noch nicht gespeichert. Trotzdem beenden?", "Beenden"))) return;
  await api("/api/quit", "POST");
}));

// ---------- Start ----------

const spotifyError = new URLSearchParams(location.search).get("spotify_error");
if (spotifyError !== null) {
  history.replaceState(null, "", location.pathname + location.hash);
  notice({
    access_denied: "Du hast den Zugriff bei Spotify abgelehnt. Öffne „Spotify“, wenn du es noch einmal versuchen willst.",
    no_client_id: "Es fehlt noch die Client ID. Öffne „Spotify“ und trage sie dort ein.",
    state: "Die Anmeldung bei Spotify ist abgelaufen. Öffne „Spotify“ und starte sie noch einmal.",
    unreachable: "Spotify ist nicht erreichbar. Prüfe deine Internetverbindung und versuch es noch einmal.",
  }[spotifyError] ?? "Die Verbindung mit Spotify hat nicht geklappt. Prüfe Client ID und Redirect URI unter „Spotify“ und versuch es noch einmal.");
}
setUpStage();
setUpDaily();
render();
updateStage();
setUpProgram();
poll();
