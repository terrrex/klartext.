"use strict";
// The cinematic fullscreen view: sleeve and record on the left, lyrics on the right. It follows the playing song.
// Everything that moves for longer runs on transform and opacity, so it can stay on for hours.

// What the stage shows. mode: "synced" | "plain" (text without times) | "loading" | "solo" (no text) | "idle" (no song)
function stageScene({ status, playing = null, opened = null, detail = null }) {
  const song = playing ?? opened;
  if (!song) {
    return { mode: "idle", song: null, message: {
      disconnected: "Verbinde Spotify, dann läuft hier dein Song.",
      error: "Spotify antwortet gerade nicht. Klartext versucht es weiter.",
    }[status] ?? "Gerade läuft nichts. Spiel etwas auf Spotify, dann geht es hier los." };
  }
  if (!detail) return { mode: "loading", song, message: "" };
  if (detail.lines.length) return { mode: detail.synced ? "synced" : "plain", song, message: "" };
  return { mode: "solo", song, message: { pending: "Lyrics werden gesucht", instrumental: "Instrumental" }[song.lookup] ?? "Keine Lyrics zu diesem Song" };
}

// Asks again right after the song should be over, so that the next one does not appear seconds late.
function pollDelay({ isPlaying, durationMs }, positionMs, hidden) {
  if (hidden) return 30000;
  return isPlaying && durationMs ? Math.max(1500, Math.min(5000, durationMs - positionMs + 600)) : 5000;
}

const clock = (ms) => `${Math.floor(ms / 60000)}:${String(Math.floor(ms / 1000) % 60).padStart(2, "0")}`;

// Played and remaining time as text, "" for what is not known. Both change in the same moment and add up to the length.
function songTimes(positionMs, durationMs) {
  if (positionMs == null) return { played: "", left: "" };
  const played = Math.floor(Math.max(0, durationMs ? Math.min(positionMs, durationMs) : positionMs) / 1000);
  return { played: clock(played * 1000), left: durationMs ? `noch ${clock(Math.max(0, Math.floor(durationMs / 1000) - played) * 1000)}` : "" };
}

function showTimes(element) {
  const { played, left } = songTimes(now.progressMs == null ? null : position(), now.durationMs);
  setText(element.firstElementChild, played);
  setText(element.lastElementChild, left);
}

const stage = {
  on: false,
  forced: false, // shown although the browser refused fullscreen
  dismissed: false, // left with the button while the window stays in F11 fullscreen
  from: null, // where the cover was before the window changed its size
  songId: undefined, // what is on screen; null for "nothing plays"
  lyricsKey: null,
  detail: null,
  line: null,
  seenAt: -Infinity, // when something was playing last
  run: 0, // the newest song change wins
  changing: false, // a new sleeve is on its way, the record waits inside
  cleared: null, // resolves when the old lyrics are gone
  leaving: false,
  nudge: 0,
  bar: null, // animation of the progress line
  drift: null, // animation of a text without times
  spin: null,
  speed: 0, // of the record, 1 is full speed
  lock: null,
};

const inFullscreen = () => !!document.fullscreenElement || matchMedia("(display-mode: fullscreen)").matches;
const pause = (ms) => new Promise((resolve) => setTimeout(resolve, reducedMotion.matches ? 0 : ms));

// Plays keyframes, or nothing at all for those who prefer it calm.
function move(element, frames, options) {
  return reducedMotion.matches ? null : element.animate(frames, { easing: "cubic-bezier(.3, 0, .1, 1)", fill: "backwards", ...options });
}

// ---------- Enter and leave ----------

// The cover on the normal page that belongs to the song, if it is in view.
function pageCover(songId) {
  const cover = openId() ? openId() === songId && $("song-cover").parentElement : now.songId === songId && $("now").querySelector(".cover");
  const box = cover && cover.getBoundingClientRect();
  return box && box.width && box.bottom > 0 && box.top < innerHeight ? box : null;
}
const windowOrigin = () => ({ x: screenX + (outerWidth - innerWidth) / 2, y: screenY + outerHeight - innerHeight });

async function enterStage() {
  if (stage.on) return;
  const box = stage.leaving ? $("stage-sleeve").getBoundingClientRect() : pageCover(now.songId ?? openId());
  const origin = windowOrigin();
  stage.from = box && { x: box.x + origin.x, y: box.y + origin.y, width: box.width };
  stage.dismissed = false;
  try {
    await document.documentElement.requestFullscreen({ navigationUI: "hide" });
  } catch {
    stage.forced = true;
  }
  updateStage();
}

async function leaveStage() {
  stage.forced = false;
  stage.dismissed = true;
  // The way back starts when the window has its own size again, else the cover would land beside its place.
  if (document.fullscreenElement) await document.exitFullscreen().catch(() => {});
  updateStage();
}

// Follows the window: the button, the key F, Esc and F11 all end up here.
function updateStage() {
  const full = inFullscreen();
  if (!full && !stage.forced) stage.dismissed = false;
  // F11 while a dialog is open is about the dialog.
  if (full && !stage.on && document.querySelector("dialog[open]")) stage.dismissed = true;
  const wanted = stage.forced || (full && !stage.dismissed);
  if (wanted === stage.on) return;
  if (wanted) openStage();
  else closeStage();
}

const stopAnimations = (element) => { for (const animation of element.getAnimations()) animation.cancel(); };

function openStage() {
  const seen = stage.leaving ? +getComputedStyle($("stage")).opacity : 0; // called back while it was fading out
  stage.on = true;
  stage.leaving = false;
  for (const id of ["stage", "stage-sleeve"]) stopAnimations($(id));
  stopGlide();
  Object.assign(stage, { songId: undefined, lyricsKey: null, cleared: null, detail: null, line: null, seenAt: -Infinity });
  $("stage").hidden = false;
  document.body.classList.add("is-stage");
  render();
  const sleeve = $("stage-sleeve");
  const box = sleeve.getBoundingClientRect();
  const origin = windowOrigin();
  const from = stage.from ?? { x: origin.x + box.x, y: origin.y + box.y + 40, width: box.width * .94 };
  move(sleeve, [{ transformOrigin: "0 0", transform: `translate(${from.x - origin.x - box.x}px, ${from.y - origin.y - box.y}px) scale(${from.width / box.width})` },
    { transformOrigin: "0 0", transform: "none" }], { duration: 1100, easing: "cubic-bezier(.6, 0, .1, 1)" });
  // The page darkens instead of switching off.
  if (seen) move($("stage"), [{ opacity: seen }, {}], { duration: 300 });
  else move($("stage"), [{ backgroundColor: getComputedStyle(document.documentElement).backgroundColor }, {}], { duration: 700 });
  move($("stage-sky"), [{ opacity: 0 }, {}], { duration: 900 });
  // Not quite 0: the browser then paints the words before the flight and not in the middle of it.
  move($("stage-text"), [{ opacity: .001, transform: "translateY(16px)" }, {}], { duration: 900, delay: 700 });
  move($("stage-window"), [{ opacity: .001, transform: "translateX(4vw)" }, {}], { duration: 1200, delay: 600 });
  stage.from = null;
  $("stage-exit").focus({ preventScroll: true });
  wakeControls();
  keepAwake();
}

async function closeStage() {
  const songId = stage.songId;
  const sleeve = $("stage-sleeve");
  const seen = sleeve.getBoundingClientRect(); // perhaps still on its way in
  stopAnimations(sleeve);
  stage.on = false;
  stage.leaving = true;
  stage.run++;
  stage.lock?.release().catch(() => {});
  clearTimeout(controlsTimer);
  document.body.classList.remove("is-stage");
  $("stage").classList.remove("is-calm");
  // The page behind has slept, so it takes up the current line without a journey.
  centredLine = null;
  jump = true;
  render();
  const target = pageCover(songId);
  const box = sleeve.getBoundingClientRect();
  sleeve.classList.remove("is-out");
  const at = (place) => ({ transformOrigin: "0 0", transform: `translate(${place.x - box.x}px, ${place.y - box.y}px) scale(${place.width / box.width})` });
  const flight = move(sleeve, [at(seen), at(target ?? seen)], { duration: 600, easing: "cubic-bezier(.5, 0, .1, 1)", fill: "both" });
  const fade = move($("stage"), [{}, { opacity: 0 }], { duration: 400, delay: target ? 250 : 0, easing: "ease-in-out", fill: "both" });
  try { await fade?.finished; } catch { return; } // called back, openStage() has taken over
  if (!stage.on) {
    stage.leaving = false;
    $("stage").hidden = true;
    for (const id of ["stage-sky", "stage-covers", "stage-lyrics"]) $(id).replaceChildren();
    for (const name of ["bar", "drift", "spin"]) {
      stage[name]?.cancel();
      stage[name] = null;
    }
    cancelAnimationFrame(spinFrame);
    stage.speed = 0;
    spinTarget = 0;
  }
  flight?.cancel();
  fade?.cancel();
}

async function keepAwake() {
  if (!stage.on || stage.lock || document.hidden) return;
  try {
    const lock = await navigator.wakeLock.request("screen");
    if (!stage.on || stage.lock) return void lock.release();
    stage.lock = lock;
    lock.addEventListener("release", () => { if (stage.lock === lock) stage.lock = null; });
  } catch { /* not available or refused, for example on low battery */ }
}

let controlsTimer;
function wakeControls() {
  $("stage").classList.remove("is-calm");
  clearTimeout(controlsTimer);
  controlsTimer = setTimeout(() => $("stage").classList.add("is-calm"), 3000);
}

// ---------- Song ----------

function renderStage() {
  if (!stage.on) return;
  const playing = songById(now.songId) ?? null;
  if (playing) stage.seenAt = performance.now();
  // Between two songs Spotify sometimes reports nothing for a moment.
  else if (performance.now() - stage.seenAt < 10000) return;
  const opened = stage.seenAt < 0 ? songById(openId()) : null;
  const song = playing ?? opened;
  const detail = song && details.get(song.id);
  const scene = stageScene({ status: now.status, playing, opened, detail });

  $("stage").classList.toggle("is-paused", !!playing && !now.isPlaying);
  setText($("stage-state"), scene.message || (playing && !now.isPlaying ? "Pausiert" : ""));
  const songId = song?.id ?? null;
  if (songId !== stage.songId) showStageSong(song);
  else setRecord();
  if (scene.mode === "loading") return; // the layout waits, most songs do have lyrics
  $("stage").classList.toggle("is-solo", scene.mode === "solo" || scene.mode === "idle");
  const lyricsKey = `${songId}\n${detail?.song.lyrics ?? ""}`;
  if (lyricsKey !== stage.lyricsKey) showStageLyrics(lyricsKey, scene.mode, detail);
}

// The record looks out of the sleeve while its song is on, and turns while it plays.
function setRecord() {
  stage.spin ??= Object.assign($("stage-disc").animate([{ transform: "rotate(0)" }, { transform: "rotate(1turn)" }], { duration: 8000, iterations: Infinity }), { playbackRate: .01 });
  const plays = !!now.songId && now.songId === stage.songId;
  $("stage-sleeve").classList.toggle("is-out", plays && !stage.changing);
  spinTo(plays && now.isPlaying && !reducedMotion.matches ? 1 : 0);
}

let spinFrame;
let spinTarget = 0;
// Like a real turntable it takes a moment to start and to stop. The angle always stays where it is.
function spinTo(target) {
  if (!target && !stage.speed) stage.spin.pause();
  if (target === spinTarget) return;
  spinTarget = target;
  cancelAnimationFrame(spinFrame);
  if (target) stage.spin.play();
  const from = stage.speed;
  const start = performance.now();
  const step = () => {
    const part = Math.min(1, (performance.now() - start) / 1600);
    stage.speed = from + (target - from) * part * part * (3 - 2 * part);
    stage.spin.playbackRate = Math.max(.01, stage.speed);
    if (part < 1) spinFrame = requestAnimationFrame(step);
    else if (!target) stage.spin.pause();
  };
  step();
}

// The record slips into the sleeve, the next sleeve slides over it, its record comes out.
async function showStageSong(song) {
  const first = stage.songId === undefined;
  const run = ++stage.run;
  stage.songId = song?.id ?? null;
  stage.detail = null; // the old text must not follow the new song
  const url = song?.cover ?? null;
  const image = new Image();
  image.alt = "";
  stage.changing = true;
  stage.lyricsKey &&= "-"; // also when the song before comes back, its lyrics are put up again
  if (url) image.src = url;
  const loaded = url ? image.decode().then(() => true, () => false) : false;
  const colours = coverColours(url);
  const put = () => {
    setText($("stage-title"), song?.title ?? "Klartext.");
    setText($("stage-artist"), song?.artist ?? "");
  };
  setRecord();
  if (first) put();
  else {
    stage.cleared = clearLyrics();
    move($("stage-text"), [{}, { opacity: 0, transform: "translateY(-12px)" }], { duration: 450, fill: "forwards" });
    await pause(600);
  }
  const hasImage = await loaded;
  const palette = await colours;
  if (run !== stage.run) return;

  const old = [...$("stage-covers").children];
  const sleeve = document.createElement("span");
  sleeve.className = "cover";
  if (hasImage) sleeve.append(image);
  $("stage-covers").append(sleeve);
  showSky(palette);
  if (old.length) {
    for (const element of old) move(element, [{}, { opacity: 0, transform: "scale(.94)" }], { duration: 800, delay: 150, fill: "both" });
    move(sleeve, [{ opacity: 0, transform: "translateX(-22%) rotate(-5deg)" }, { opacity: 1, offset: .5 }, { transform: "none" }], { duration: 1100 });
  }
  if (!first) {
    put();
    stopAnimations($("stage-text"));
    move($("stage-text"), [{ opacity: 0, transform: "translateY(16px)" }, {}], { duration: 800, delay: 300 });
  }
  await pause(1100);
  for (const element of old) element.remove();
  if (run !== stage.run || !stage.on) return;
  stage.changing = false;
  setRecord();
}

function showSky(palette) {
  const accent = look.accent === "auto" ? null : look.accent;
  $("stage").style.setProperty("--tint", palette?.[0] ?? accent ?? "rgb(255 214 0)");
  const old = [...$("stage-sky").children];
  const layer = document.createElement("div");
  layer.append(...[1, 2, 3].map(() => document.createElement("i")));
  if (palette) palette.forEach((colour, i) => layer.style.setProperty(`--c${i + 1}`, colour));
  else layer.className = "is-plain"; // the colours of the chosen style
  $("stage-sky").append(layer);
  if (!old.length) return;
  move(layer, [{ opacity: 0 }, {}], { duration: 2400, easing: "ease-in-out" });
  setTimeout(() => { for (const element of old) element.remove(); }, reducedMotion.matches ? 0 : 2500);
}

// ---------- Lyrics ----------

// The old lyrics leave with their song, even when the new ones are still loading.
function clearLyrics() {
  move($("stage-lyrics"), [{}, { opacity: 0 }], { duration: 450, easing: "ease-out", fill: "forwards" });
  return pause(900);
}

async function showStageLyrics(key, mode, detail) {
  const first = stage.lyricsKey === null;
  stage.lyricsKey = key;
  stage.detail = null; // nothing to follow until the new text stands
  setNudge(0);
  const box = $("stage-lyrics");
  if (!first) {
    await (stage.cleared ?? clearLyrics());
    if (key !== stage.lyricsKey || !stage.on) return;
    stage.cleared = null;
  }
  stage.drift?.cancel();
  stage.drift = null;
  box.replaceChildren(...(mode === "synced" || mode === "plain" ? detail.lines : []).map((line) => {
    const element = document.createElement("p");
    element.className = `stage-${line.type}${line.type === "gap" && line.time !== null ? " is-rest" : ""}`;
    if (line.type === "gap" && line.time !== null) element.append(...[1, 2, 3].map(() => document.createElement("i")));
    else if (line.type === "line") element.append(Object.assign(document.createElement("span"), { textContent: line.text }));
    else element.textContent = line.text;
    return element;
  }));
  box.className = `is-${mode}`;
  stage.detail = detail;
  stage.line = null;
  followStage();
  for (const animation of box.getAnimations()) if (animation !== stage.drift) animation.cancel();
  if (!first) move($("stage-window"), [{ opacity: 0, transform: "translateY(5vh)" }, {}], { duration: 1100 });
}

// Keeps an animation that spans the whole song at the song's position.
function followSong(animation) {
  if (!animation) return;
  if (Math.abs(animation.currentTime - position()) > 400) animation.currentTime = position();
  if (now.isPlaying && !reducedMotion.matches) {
    if (animation.playState !== "running") animation.play();
  } else {
    animation.pause();
    // Without gliding the text moves on a page now and then instead.
    if (reducedMotion.matches) animation.currentTime = Math.floor(position() / 12000) * 12000;
  }
}

function followStage() {
  const plays = now.songId && now.songId === stage.songId;
  $("stage-progress").hidden = !plays || !now.durationMs;
  $("stage-times").hidden = !plays;
  if (plays) showTimes($("stage-times"));
  if (plays && now.durationMs) {
    if (stage.bar?.effect.getTiming().duration !== now.durationMs) {
      stage.bar?.cancel();
      stage.bar = $("stage-progress").firstElementChild.animate([{ transform: "scaleX(0)" }, { transform: "scaleX(1)" }], { duration: now.durationMs, fill: "both" });
    }
    followSong(stage.bar);
  }
  const { detail } = stage;
  if (!detail?.lines.length) return;
  if (!detail.synced) return followPlainText(plays);
  const index = plays ? currentLine(detail, stage.line) : -1;
  if (index !== stage.line) placeStageLine(index);
}

// Text without times drifts by, at the pace of the song.
function followPlainText(plays) {
  if (!stage.drift) {
    const room = $("stage-window").clientHeight;
    const height = $("stage-lyrics").scrollHeight;
    const [from, to] = height < room * .7 ? [(room - height) / 2, (room - height) / 2] : [room * .4, room * .6 - height];
    stage.drift = $("stage-lyrics").animate([{ transform: `translateY(${from}px)` }, { transform: `translateY(${to}px)` }], { duration: now.durationMs || 240000, fill: "both" });
    stage.drift.pause();
  }
  if (plays) followSong(stage.drift);
}

const NEAR = 7; // lines further away than this are outside the picture

function placeStageLine(index) {
  const { detail } = stage;
  const box = $("stage-lyrics");
  const active = Math.max(index, detail.lines.findIndex((line) => line.time !== null));
  const target = box.children[active];
  const y = $("stage-window").clientHeight / 2 - target.offsetTop - target.offsetHeight / 2;
  const before = stage.line === null ? null : parseFloat(box.style.getPropertyValue("--y"));
  const far = before === null || Math.abs(y - before) > $("stage-window").clientHeight * .8;
  // Fast lines get faster transitions, so each one arrives before the next begins.
  const gap = index < 0 ? Infinity : nextLineTime(detail.lines, detail.lines[index].time) - detail.lines[index].time;
  const seconds = Math.max(.15, Math.min(.9, gap * .75));
  stage.line = index;
  box.classList.toggle("is-jumping", far);
  box.style.setProperty("--y", `${y.toFixed(1)}px`);
  box.style.setProperty("--glide", `${seconds.toFixed(2)}s`);
  [...box.children].forEach((element, i) => {
    const distance = i - active;
    element.classList.toggle("is-current", i === index);
    element.classList.toggle("is-past", i < index);
    element.classList.toggle("is-far", Math.abs(distance) > NEAR);
    element.style.setProperty("--distance", Math.min(Math.abs(distance), NEAR));
    // Lower lines start a little later: the text is pulled up, not pushed.
    element.style.setProperty("--lag", `${(Math.max(0, Math.min(distance, NEAR)) * seconds * .045).toFixed(3)}s`);
  });
  if (far && before !== null) move(box, [{ opacity: 0 }, {}], { duration: 600 });
}

let nudgeTimer;
function setNudge(value) {
  const reach = $("stage-lyrics").scrollHeight;
  stage.nudge = Math.max(-reach, Math.min(reach, value));
  $("stage-nudge").style.transform = stage.nudge ? `translateY(${stage.nudge}px)` : "";
  $("stage-window").classList.toggle("is-reading", stage.nudge !== 0);
}

// ---------- Input ----------

function setUpStage() {
  for (const id of ["now-full", "song-full"]) $(id).addEventListener("click", enterStage);
  $("stage-exit").addEventListener("click", leaveStage);
  document.addEventListener("fullscreenchange", updateStage);
  matchMedia("(display-mode: fullscreen)").addEventListener("change", updateStage);
  document.addEventListener("visibilitychange", keepAwake);

  let last = "";
  addEventListener("pointermove", (event) => {
    const place = `${event.screenX},${event.screenY}`; // browsers also report a still pointer when the page moves
    if (stage.on && place !== last) wakeControls();
    last = place;
  });
  for (const type of ["pointerdown", "keydown"]) addEventListener(type, () => { if (stage.on) wakeControls(); });
  addEventListener("wheel", (event) => {
    if (!stage.on || event.ctrlKey || !stage.detail?.lines.length) return;
    setNudge(stage.nudge - event.deltaY * (event.deltaMode ? 30 : 1));
    clearTimeout(nudgeTimer);
    if (now.isPlaying) nudgeTimer = setTimeout(() => setNudge(0), 4000);
  }, { passive: true });
  addEventListener("resize", () => {
    if (!stage.on) return;
    stage.line = null;
    stage.drift?.cancel();
    stage.drift = null;
    followStage();
  });
}

if (typeof module !== "undefined") module.exports = { stageScene, pollDelay, songTimes };
