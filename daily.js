"use strict";
// "Zeile des Tages" and its rematches: the card on the start page and the view of its own. The server keeps the answer until the round is over.
// Loaded before app.js, whose helpers it uses once the page runs.

let daily = null; // last answer of /api/daily, { status: "unavailable" } if this server does not know it
let rematch = null; // the same for /api/rematch, { status: "none" } before the first one
let dailyRun = 0;
let rematchRun = 0;
let dailyShown = null; // what the sheet was built from
let guessing = false;
let choice = null; // the song that is about to be guessed
let suggestions = [];
let picked = -1; // highlighted suggestion
let countdown = null;

const COVER_HINT = "liegt unscharf auf der Hülle";
const isRematch = () => location.hash === "#/rematch";
const isDaily = () => location.hash === "#/daily" || isRematch(); // both share one view
const round = () => isRematch() ? rematch : daily; // what the view shows
const isOver = (game = round()) => game?.status === "won" || game?.status === "lost";
const make = (tag, className = "", text = "") => Object.assign(document.createElement(tag), { className, textContent: text });

async function loadDaily() {
  const run = ++dailyRun;
  let answer;
  try {
    answer = await api("/api/daily");
  } catch (error) {
    if (daily) return; // what is there stays, the next refresh asks again
    answer = { status: "unavailable", message: error.message, offline: !!error.offline };
  }
  if (run !== dailyRun || guessing) return;
  const isNew = daily?.date && answer.date !== daily.date;
  daily = answer;
  if (isNew && !isRematch()) resetGuess();
  render();
}

async function loadRematch() {
  const run = ++rematchRun;
  let answer;
  try {
    answer = await api("/api/rematch");
  } catch (error) {
    if (rematch) return;
    answer = { status: "unavailable", message: error.message, offline: !!error.offline };
  }
  if (run !== rematchRun || guessing) return;
  rematch = answer;
  if (answer.status === "none" && isRematch()) return location.replace("#/daily");
  render();
}

function loadGames() {
  loadDaily();
  if (isRematch()) loadRematch();
}

// ---------- Text ----------

const plural = (n, one, many) => n === 1 ? `1 ${one}` : `${n} ${many}`;
const dayText = (date) => new Date(`${date}T12:00`).toLocaleDateString("de-DE", { weekday: "long", day: "numeric", month: "long" });

function dailyStatus({ status, guesses, tries, have, need }) {
  if (status === "few") return `${have} von ${need} Songs`;
  if (status === "won") return guesses.length === 1 ? "Auf Anhieb erkannt" : `Im ${guesses.length}. Versuch erkannt`;
  if (status === "lost") return "Nicht erkannt";
  return guesses.length ? `Noch ${plural(tries - guesses.length, "Versuch", "Versuche")}` : "Noch offen";
}

// Says how it went, not what it was.
function shareText({ date, status, guesses, tries, stats }) {
  const day = date.split("-").reverse().join(".");
  const marks = Array.from({ length: tries }, (_, i) => !guesses[i] ? "⬜" : guesses[i].correct ? "🟨" : "⬛").join("");
  return [`Klartext. Zeile des Tages vom ${day}`, `${marks} ${status === "won" ? guesses.length : "X"}/${tries}`,
    ...(stats.streak > 1 ? [`Serie: ${stats.streak} Tage`] : [])].join("\n");
}

function timeLeft(ms) {
  const seconds = Math.max(0, Math.ceil(ms / 1000));
  return [Math.floor(seconds / 3600), Math.floor(seconds / 60) % 60, seconds % 60].map((n) => String(n).padStart(2, "0")).join(":");
}

// Songs that fit what was typed, versions of one song count once. Titles that start with it come first.
function suggest(songs, query, limit = 6) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const groups = new Map();
  for (const song of songs) {
    const key = songKey(song);
    const group = groups.get(key) ?? { key, song, text: "" };
    if ((!group.song.cover && song.cover) || (!!group.song.cover === !!song.cover && song.title.length < group.song.title.length)) group.song = song;
    group.text += ` ${fold(`${song.title} ${song.artist}`)}`;
    groups.set(key, group);
  }
  const start = words.join(" ");
  const rank = ({ song, text }) => fold(song.title).startsWith(start) ? 0 : text.includes(` ${start}`) ? 1 : 2;
  return [...groups.values()].filter(({ text }) => words.every((word) => text.includes(word)))
    .sort((a, b) => rank(a) - rank(b) || a.song.title.localeCompare(b.song.title, "de")).slice(0, limit);
}

// ---------- Rendering ----------

function renderDailyCard() {
  const card = $("daily-card");
  card.hidden = !daily || daily.status === "unavailable" || !songs?.length || !!search.value.trim();
  if (card.hidden) return;
  setText(part(card, "line"), daily.lines ? daily.lines.join(" / ") : `Für das Daily Game braucht es ${daily.need} verschiedene Songs mit Lyrics.`);
  setText(part(card, "status"), dailyStatus(daily));
  setText(part(card, "meta"), daily.stats.streak > 0 ? `Serie: ${plural(daily.stats.streak, "Tag", "Tage")}` : "");
  setCover(part(card, "cover"), daily.solution?.cover);
  card.classList.toggle("is-open", daily.status === "playing");
  $("daily-card-next").hidden = $("card-rematch").hidden = !isOver(daily);
}

function renderDaily() {
  renderDailyCard();
  runCountdown();
  if (!isDaily()) return;
  const extra = isRematch();
  if (extra && !rematch) loadRematch();
  document.title = `${extra ? "Rematch" : "Zeile des Tages"} – Klartext.`;
  const game = round();
  const key = JSON.stringify([extra, game, spotify?.connected, daily?.status]);
  if (key === dailyShown) return;
  if (dailyShown && JSON.parse(dailyShown)[0] !== extra) resetGuess();
  dailyShown = key;

  const { status = "loading", solution, guesses = [], hints = [], tries } = game ?? {};
  const playable = status === "playing" || isOver();
  $("daily").dataset.status = status;
  setText($("daily-heading"), extra ? "Rematch" : "Zeile des Tages");
  setText($("daily-sub"), extra ? "Extrarunde, zählt nicht mit" : ["Daily Game", game?.date && dayText(game.date)].filter(Boolean).join(", "));
  setText($("daily-back-text"), extra ? "Zeile des Tages" : "Zurück");
  $("daily-back").href = extra ? "#/daily" : "#/";
  $("daily-new").hidden = !extra || daily?.status !== "playing";
  setText($("daily-title"), solution?.title ?? (playable || !game ? "Welcher Song ist das?" : "Noch keine Zeile"));
  setText($("daily-artist"), solution?.artist ?? "");
  setText($("daily-album"), solution?.album ?? "");
  setCover($("daily-cover"), solution?.cover);
  $("daily-cover").alt = solution ? `Cover von ${solution.title}` : "";
  showBlurredCover(hints.some((hint) => hint.type === "cover") && !solution ? `${extra ? "/api/rematch" : "/api/daily"}/cover?${game.id ?? game.date}` : null);
  $("daily-tries").hidden = !playable;
  if (playable) {
    $("daily-marks").replaceChildren(...Array.from({ length: tries }, (_, i) => make("i", !guesses[i] ? "" : guesses[i].correct ? "is-hit" : "is-miss")));
    setText($("daily-count"), isOver() ? dailyStatus(game) : `Versuch ${guesses.length + 1} von ${tries}`);
  }
  $("daily-lines").replaceChildren(...(playable ? sheetLines(game) : []));

  const note = !game ? "Die Zeile wird geholt."
    : status === "unavailable" ? (game.offline ? game.message : "Diese Klartext-Fassung kennt das Spiel noch nicht. Schließe das Klartext-Fenster und öffne „Klartext starten“ noch einmal.")
    : status === "few" ? `Für ${extra ? "ein Rematch" : "das Daily Game"} braucht es ${game.need} verschiedene Songs mit Lyrics, bei dir ${game.have === 1 ? "ist es einer" : `sind es ${game.have || "keine"}`}. `
      + (spotify?.connected ? "Hör ein paar Songs auf Spotify oder trage Lyrics dort nach, wo sie fehlen." : "Verbinde Spotify oder füge Songs mit Lyrics hinzu.")
    : isOver() ? ""
    : game.replaced ? `Der Song von vorhin ist gelöscht, darum gibt es ${extra ? "hier" : "für heute"} eine neue Zeile.`
    : !extra && game.stats.missed && !guesses.length ? "Seit deiner letzten Zeile ist ein Tag ausgefallen, die Serie beginnt neu."
    : game.fromLibrary && !spotify?.connected ? "Ohne Spotify kommt die Zeile aus deiner eigenen Sammlung."
    : game.fromLibrary ? "Dein Hörverlauf ist dafür noch zu kurz. Bis er reicht, kommt die Zeile aus allen deinen Songs." : "";
  setText($("daily-note"), note);
  $("daily-note").hidden = !note;
  $("daily-form").hidden = status !== "playing";
  if (status === "playing") setText($("guess-hint"), tries - guesses.length === 1 ? "Das ist dein letzter Versuch." : "Nach jedem Fehlversuch kommt ein Hinweis dazu.");

  $("daily-log").replaceChildren(...guesses.map((guess, i) => {
    const row = $("guess-row").content.firstElementChild.cloneNode(true);
    row.classList.toggle("is-hit", guess.correct);
    setCover(part(row, "cover"), guess.cover);
    part(row, "title").textContent = guess.title;
    part(row, "artist").textContent = guess.artist;
    part(row, "verdict").textContent = guess.correct ? "Richtig" : "Falsch";
    const hint = hints[i];
    part(row, "hint").hidden = !hint || isOver();
    if (hint) {
      part(row, "label").textContent = `${hint.label}:`;
      part(row, "value").textContent = { after: "steht jetzt oben auf dem Blatt", before: "steht jetzt oben auf dem Blatt", cover: COVER_HINT }[hint.type] ?? hint.text;
    }
    return row;
  }).reverse());
  $("daily-log").hidden = !guesses.length;

  $("daily-result").hidden = !isOver();
  if (!isOver()) return;
  setText($("daily-verdict"), status === "lost" ? `${extra ? "Diesmal" : "Heute"} nicht erkannt. Es war „${solution.title}“.`
    : ["Auf Anhieb erkannt.", "Im zweiten Versuch erkannt.", "Im dritten Versuch erkannt.", "Im vierten Versuch erkannt.", "Im letzten Versuch erkannt."][guesses.length - 1]);
  $("daily-open").hidden = !solution.songId;
  if (solution.songId) $("daily-open").href = `#/song/${encodeURIComponent(solution.songId)}`;
  $("daily-sleeve").songId = solution.songId;
  $("daily-today").hidden = !extra || !isOver(daily);
  $("daily-rematch").hidden = !isOver(daily) && daily?.status !== "few"; // a new day comes first
  $("daily-copy").hidden = $("daily-stats").hidden = extra;
  if (extra) return;
  const { stats } = daily;
  for (const [name, value] of Object.entries({ streak: stats.streak, best: stats.best, rate: `${stats.winRate} %`, played: stats.played })) setText($(`stat-${name}`), String(value));
  const most = Math.max(1, ...stats.distribution);
  $("daily-chart").replaceChildren(...stats.distribution.map((count, i) => {
    const row = make("li", status === "won" && guesses.length === i + 1 ? "is-today" : "");
    const bar = make("span", "chart-bar");
    bar.style.setProperty("--part", count / most);
    row.append(make("span", "", String(i + 1)), bar, make("span", "", String(count)));
    row.ariaLabel = `Im ${i + 1}. Versuch: ${count}-mal`;
    return row;
  }));
}

// The sheet: everything around the line is covered until a hint or the answer uncovers it.
function sheetLines({ lines, hints, solution }) {
  const covered = (n) => Array.from({ length: n }, () => Object.assign(make("p", "is-covered"), { ariaHidden: "true" }));
  const text = (className) => (line) => make("p", className, line);
  const hint = (type) => hints.filter((h) => h.type === type).map((h) => h.text).map(text("is-uncovered"));
  const marked = lines.map((line) => {
    const row = make("p", "is-marked");
    row.append(make("span", "", line));
    return row;
  });
  if (solution) return [...solution.before.map(text("")), ...marked, ...solution.after.map(text(""))];
  const [before, after] = [hint("before"), hint("after")];
  return [...covered(2 - before.length), ...before, ...marked, ...after, ...covered(3 - after.length)];
}

// Only a handful of pixels reach the page, so there is nothing to sharpen or to save.
let blurred = null; // address of the cover that is shown or on its way
async function showBlurredCover(url) {
  const canvas = $("daily-blur");
  if (url === blurred) return;
  blurred = url;
  canvas.hidden = true;
  if (!url) return;
  try {
    const img = new Image();
    img.src = URL.createObjectURL(await (await fetch(url)).blob());
    await img.decode();
    if (url !== blurred) return;
    canvas.width = canvas.height = 9;
    canvas.getContext("2d").drawImage(img, 0, 0, 9, 9);
    canvas.hidden = false;
    if (!reducedMotion.matches) canvas.animate([{ opacity: 0 }, {}], { duration: 900, easing: "ease-in-out" });
  } catch {
    if (url !== blurred) return;
    const value = [...$("daily-log").querySelectorAll("[data-value]")].find((element) => element.textContent === COVER_HINT);
    if (value) value.textContent = "ist gerade nicht erreichbar";
  }
}

// Counts to a moment, not down from a number, so sleep and clock changes cannot put it off. At zero the new line is fetched.
function runCountdown() {
  clearTimeout(countdown);
  if (!daily?.nextAt) return;
  const left = Date.parse(daily.nextAt) - Date.now();
  $("daily-timer").hidden = !isOver() || !isOver(daily);
  if (isOver(daily)) for (const clock of document.querySelectorAll("[data-countdown]")) showDigits(clock, timeLeft(left));
  if (document.hidden) return; // coming back draws everything anew
  if (left > 0) countdown = setTimeout(runCountdown, left % 1000 + 5);
  else if (Date.now() - askedAt > 2000) {
    askedAt = Date.now();
    loadDaily();
  }
}
let askedAt = 0; // when a new line was last asked for

// Every digit has a box of its own, so nothing moves in fonts whose digits differ in width.
function showDigits(element, text) {
  if (element.childElementCount !== text.length) element.replaceChildren(...[...text].map((sign) => Object.assign(make("span", sign === ":" ? "" : "digit"), { ariaHidden: "true" })));
  [...text].forEach((sign, i) => setText(element.children[i], sign));
  element.ariaLabel = text;
}

// ---------- Guessing ----------

const guessInput = () => $("guess");

function resetGuess() {
  choice = null;
  guessInput().value = "";
  showSuggestions([]);
  showError("guess-error", "");
}

function showSuggestions(list) {
  suggestions = list;
  picked = list.findIndex(({ tried }) => !tried);
  $("guess-list").replaceChildren(...list.map(({ song, tried }, i) => {
    const row = $("suggestion").content.firstElementChild.cloneNode(true);
    row.id = `suggestion-${i}`;
    setCover(part(row, "cover"), song.cover);
    part(row, "title").textContent = song.title;
    part(row, "artist").textContent = tried ? `${song.artist}, schon geraten` : song.artist;
    if (tried) row.ariaDisabled = "true";
    return row;
  }));
  $("guess-list").hidden = !list.length;
  guessInput().ariaExpanded = String(list.length > 0);
  markSuggestion();
  if (list.length) $("guess-list").scrollIntoView({ block: "nearest", behavior: reducedMotion.matches ? "instant" : "smooth" });
}

function markSuggestion() {
  [...$("guess-list").children].forEach((row, i) => { row.ariaSelected = String(i === picked); });
  if (picked < 0) guessInput().removeAttribute("aria-activedescendant");
  else {
    guessInput().setAttribute("aria-activedescendant", `suggestion-${picked}`);
    $("guess-list").children[picked].scrollIntoView({ block: "nearest" });
  }
}

function choose(i) {
  const { song, tried } = suggestions[i] ?? {};
  if (!song || tried) return;
  choice = song;
  guessInput().value = `${song.title} – ${song.artist}`;
  showSuggestions([]);
  showError("guess-error", "");
}

async function sendGuess() {
  if (guessing) return;
  if (!choice) return showError("guess-error", guessInput().value.trim() ? "Wähle einen Song aus der Liste." : "Tippe einen Titel oder Künstler ein und wähle den Song aus.");
  guessing = true;
  const extra = isRematch();
  const load = extra ? loadRematch : loadDaily;
  $("guess-send").setAttribute("aria-disabled", "true");
  showError("guess-error", "");
  const before = round();
  try {
    const answer = await api(`${extra ? "/api/rematch" : "/api/daily"}/guess`, "POST", { date: before.date, id: before.id, songId: choice.id });
    const over = answer.status !== "playing";
    if (over) await turnAway(answer.solution.cover);
    if (extra) rematch = answer;
    else daily = answer;
    guessing = false;
    if (round() === answer) resetGuess();
    render();
    if (round() !== answer) return; // left meanwhile
    showProgress(over);
    setText($("daily-live"), over ? `${$("daily-verdict").textContent} ${answer.solution.title} von ${answer.solution.artist}.`
      : `Das ist es nicht. ${dailyStatus(answer)}. ${answer.hints.at(-1) ? `Hinweis: ${answer.hints.at(-1).label}: ${answer.hints.at(-1).text || COVER_HINT}` : ""}`);
    if (over) $("daily-verdict").focus({ preventScroll: true });
  } catch (error) {
    guessing = false;
    showError("guess-error", error.message);
    await load(); // midnight has passed, or another window was faster
    if (round()?.date !== before.date) showError("guess-error", error.message);
  } finally {
    guessing = false;
    $("guess-send").setAttribute("aria-disabled", "false");
  }
}

const sleeve = () => $("daily-sleeve");
async function turnAway(cover) {
  const ready = cover ? Object.assign(new Image(), { src: cover }).decode().catch(() => {}) : null;
  await Promise.race([ready, new Promise((resolve) => setTimeout(resolve, 1500))]);
  if (reducedMotion.matches || document.hidden || !isDaily()) return;
  await sleeve().animate([{ transform: "perspective(1200px) rotateY(0)" }, { transform: "perspective(1200px) rotateY(90deg)" }], { duration: 320, easing: "cubic-bezier(.5, 0, .9, .6)" }).finished;
}

const turnBack = () => sleeve().animate([{ transform: "perspective(1200px) rotateY(-90deg)" }, { transform: "perspective(1200px) rotateY(0)" }], { duration: 620, easing: "cubic-bezier(.1, .7, .2, 1)" });

// What a guess has changed comes in one after the other.
function showProgress(over) {
  if (reducedMotion.matches || !isDaily()) return;
  const rise = (element, delay) => element?.animate([{ opacity: 0, translate: "0 12px" }, {}], { duration: 500, delay, easing: "cubic-bezier(.2, .7, .2, 1)", fill: "backwards" });
  if (!over) {
    rise($("daily-log").firstElementChild, 0);
    if (["after", "before"].includes(round().hints.at(-1)?.type)) rise($("daily-lines").querySelector(".is-uncovered"), 250);
    return;
  }
  turnBack();
  [$("daily-title"), $("daily-artist"), $("daily-album")].forEach((element, i) => rise(element, 200 + i * 80));
  [...$("daily-lines").children].forEach((line, i) => { if (!line.classList.contains("is-marked")) rise(line, 250 + i * 60); });
  [...$("daily-result").children].forEach((element, i) => rise(element, 400 + i * 90));
}

// Goes on with a running rematch or starts a new one. The sleeve is put away and an empty one comes.
let starting = false;
async function startRematch() {
  if (starting || guessing) return;
  starting = true;
  try {
    const answer = await api("/api/rematch", "POST");
    const again = isRematch();
    if (again) await turnAway();
    rematchRun++; // an older answer on its way must not win
    rematch = answer;
    if (!again) return void (location.hash = "#/rematch");
    resetGuess();
    render();
    scrollTo({ top: 0, behavior: "instant" });
    if (!reducedMotion.matches) {
      turnBack();
      for (const part of [document.querySelector("#daily .sheet"), $("daily-title"), $("daily-tries")]) part.animate([{ opacity: 0 }, {}], { duration: 450, easing: "ease-out" });
    }
    if (rematch.status === "playing" && matchMedia("(hover: hover)").matches) guessInput().focus({ preventScroll: true });
    else $("daily-back").focus({ preventScroll: true });
  } catch (error) {
    notice(error.message);
    loadGames();
  } finally {
    starting = false;
  }
}

function setUpDaily() {
  for (const id of ["daily-rematch", "card-rematch"]) $(id).addEventListener("click", startRematch);
  const input = guessInput();
  input.addEventListener("input", () => {
    choice = null;
    showError("guess-error", "");
    const tried = new Set((round()?.guesses ?? []).map(songKey));
    showSuggestions(suggest(songs ?? [], input.value).map((entry) => ({ ...entry, tried: tried.has(entry.key) })));
  });
  input.addEventListener("keydown", (event) => {
    if (event.isComposing) return;
    const open = suggestions.length > 0;
    if (event.key === "Escape" && (open || input.value)) {
      event.preventDefault();
      event.stopPropagation(); // the first Escape clears, the next one leaves
      if (open) showSuggestions([]);
      else resetGuess();
    } else if (open && (event.key === "ArrowDown" || event.key === "ArrowUp")) {
      event.preventDefault();
      const step = event.key === "ArrowDown" ? 1 : -1;
      for (let i = 1; i <= suggestions.length; i++) {
        const next = (picked + step * i + suggestions.length * 2) % suggestions.length;
        if (suggestions[next].tried) continue;
        picked = next;
        break;
      }
      markSuggestion();
    } else if (open && event.key === "Enter") {
      event.preventDefault();
      choose(picked);
    }
  });
  input.addEventListener("blur", () => showSuggestions([]));
  $("guess-list").addEventListener("pointerdown", (event) => event.preventDefault()); // keeps the focus in the field
  $("guess-list").addEventListener("click", (event) => choose([...$("guess-list").children].indexOf(event.target.closest("li"))));
  $("daily-form").addEventListener("submit", (event) => {
    event.preventDefault();
    sendGuess();
  });
  $("daily-copy").addEventListener("click", async () => {
    try {
      await navigator.clipboard.writeText(shareText(daily));
      $("daily-copy").textContent = "Kopiert";
      setTimeout(() => { $("daily-copy").textContent = "Ergebnis kopieren"; }, 2000);
    } catch {
      notice("Kopieren hat nicht geklappt. Klicke einmal in die Seite und versuch es noch einmal.");
    }
  });
}

if (typeof module !== "undefined") module.exports = { suggest, shareText, timeLeft, dailyStatus };
