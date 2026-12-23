"use strict";
// Klartext on the iPhone. There is no PC behind it: server.js and daily.js run right here in the page, unchanged.
// This file gives them the few parts of Node they use, keeps their files in IndexedDB and answers the page's calls to /api/.
// bauen.js puts the modules in the place of MODULES.
(() => {
const modules = { 
"server.js"(module, exports, require, __dirname, fetch, setTimeout, clearTimeout, Buffer) {
'use strict';
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const { setTimeout: sleep } = require('node:timers/promises');
const { coreTitle, norm, loose, mainArtist, looseArtist } = require('./public/lrc.js');
const { createDaily } = require('./daily.js');

const PUBLIC = path.join(__dirname, 'public');
const MAX_BODY = 1024 * 1024;
const LOOKUP_VERSION = 2; // raise it when findLyrics learns to find more
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
};
const SCOPES = 'user-read-recently-played user-read-currently-playing';
const UNREACHABLE = 'Spotify ist gerade nicht erreichbar. Prüfe deine Internetverbindung, Klartext versucht es weiter.';

const fail = (status, message, extra) => Object.assign(new Error(message), { status, ...extra });
const iso = (time = Date.now()) => new Date(time).toISOString();
const retryAfterMs = (res) => (Number(res.headers.get('retry-after')) || 30) * 1000;

// ---------- Text helpers ----------

const sameSong = (wanted, title, artist) =>
  norm(wanted.title) === norm(title) &&
  [wanted.artist, mainArtist(wanted.artist)].some((name) => norm(name) === norm(artist));

// Looser than sameSong, for lyrics only: "feat.", "Remastered", accents and "&"/"and" may differ.
const sameLyrics = (wanted, title, artist) =>
  loose(coreTitle(wanted.title)) === loose(coreTitle(title)) && looseArtist(wanted.artist) === looseArtist(artist);

const hasSync = (lyrics) => /^\s*\[\d+:\d{2}(?:[.:]\d+)?\]/m.test(lyrics);
const unixLines = (text) => text.replace(/\r\n?/g, '\n');

// ---------- Files ----------

function readJson(file, fallback, isValid) {
  let text;
  try {
    text = fs.readFileSync(file, 'utf8');
  } catch (err) {
    if (err.code === 'ENOENT') return fallback;
    throw new Error(`${file} lässt sich nicht lesen (${err.code}). Prüfe die Datei und starte Klartext neu.`);
  }
  try {
    const data = JSON.parse(text);
    if (isValid(data)) return data;
  } catch {}
  throw new Error(`${file} ist beschädigt. Klartext lässt die Datei unverändert. ` +
    'Repariere sie oder benenne sie um, dann starte Klartext neu.');
}

// Synchronous on purpose: that alone serializes all writes.
function writeJson(file, data) {
  const temp = `${file}.tmp`;
  try {
    fs.writeFileSync(temp, JSON.stringify(data, null, 1), { flush: true });
    for (let attempt = 1; ; attempt++) {
      try {
        return fs.renameSync(temp, file);
      } catch (err) {
        // Virus scanners on Windows briefly lock fresh files.
        if (attempt === 5) throw err;
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 40);
      }
    }
  } catch (err) {
    console.error('Speichern fehlgeschlagen:', err.message);
    throw fail(500, 'Die Datei ließ sich nicht schreiben. Prüfe den freien Speicherplatz. ' +
      'Deine Änderung wird beim nächsten Speichern mitgeschrieben, solange Klartext läuft.');
  }
}

// ---------- App ----------

const readFromDisk = (name) => fs.readFileSync(path.join(PUBLIC, name));

// about, watch and onQuit belong to the program that gets passed on, see desktop.js.
function createApp(dataDir, { retryMs = 60_000, clock, random, readPublic = readFromDisk, about = { packaged: false }, watch, onQuit } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const libraryFile = path.join(dataDir, 'library.json');
  const spotifyFile = path.join(dataDir, 'spotify.json');
  const library = readJson(libraryFile, { songs: [], history: [], lastPlayedAt: null },
    (d) => Array.isArray(d?.songs) && Array.isArray(d.history));
  const spotify = readJson(spotifyFile, { clientId: null, tokens: null },
    (d) => d && typeof d === 'object' && !Array.isArray(d));
  const saveLibrary = () => writeJson(libraryFile, library);
  const saveSpotify = () => writeJson(spotifyFile, spotify);
  const dailyFile = path.join(dataDir, 'daily.json');
  const rematchFile = path.join(dataDir, 'rematch.json');
  const daily = createDaily({
    library, clock, random,
    load: (empty) => readJson(dailyFile, empty, (d) => ['results', 'used', 'shown'].every((key) => Array.isArray(d?.[key]))),
    save: (state) => writeJson(dailyFile, state),
    loadRematch: (empty) => readJson(rematchFile, empty, (d) => ['used', 'shown'].every((key) => Array.isArray(d?.[key]))),
    saveRematch: (state) => writeJson(rematchFile, state),
  });

  const server = http.createServer(handle);
  const origin = () => `http://127.0.0.1:${server.address().port}`;
  const redirectUri = () => `${origin()}/callback`;

  // ---------- Songs ----------

  function addSong(fields) {
    const lyrics = fields.lyrics ?? '';
    const song = {
      id: crypto.randomUUID(), spotifyId: null, album: '', cover: null, durationMs: null,
      ...fields,
      lyrics,
      source: lyrics ? 'manual' : null,
      lookup: lyrics ? null : 'pending',
      addedAt: iso(), updatedAt: iso(), lastPlayedAt: null,
    };
    library.songs.push(song);
    return song;
  }

  function findSong(id) {
    const song = library.songs.find((s) => s.id === id);
    if (!song) throw fail(404, 'Diesen Song gibt es nicht mehr. Lade die Seite neu.');
    return song;
  }

  function readFields(body, required) {
    const fields = {};
    for (const [key, label] of [['title', 'Titel'], ['artist', 'Künstler'], ['album', 'Album'], ['lyrics', 'Lyrics']]) {
      const value = body[key];
      const mustFill = key === 'title' || key === 'artist';
      if (value === undefined && !(required && mustFill)) continue;
      if (value !== undefined && typeof value !== 'string') throw fail(400, `${label}: Hier geht nur Text. Prüfe die Eingabe.`);
      if (mustFill && !value?.trim()) throw fail(400, `${label} fehlt. Trage ihn ein.`);
      fields[key] = key === 'lyrics' ? (value.trim() ? unixLines(value) : '') : value.trim();
    }
    return fields;
  }

  function createSong(body) {
    const fields = readFields(body, true);
    if (body.durationMs != null) {
      if (!Number.isFinite(body.durationMs) || body.durationMs <= 0) {
        throw fail(400, 'Die Länge ist ungültig. Gib sie in Millisekunden an oder lass sie weg.');
      }
      fields.durationMs = body.durationMs;
    }
    const song = addSong(fields);
    saveLibrary();
    lookUpPending();
    return song;
  }

  function updateSong(song, body) {
    const fields = readFields(body, false);
    const lyricsChanged = fields.lyrics !== undefined && fields.lyrics !== song.lyrics;
    const renamed = ['title', 'artist'].some((key) => fields[key] !== undefined && fields[key] !== song[key]);
    Object.assign(song, fields, { updatedAt: iso() });
    if (lyricsChanged) Object.assign(song, { source: 'manual', lookup: null });
    else if (renamed && !song.lyrics && song.source !== 'manual') song.lookup = 'pending';
    saveLibrary();
    lookUpPending();
    return song;
  }

  // Plays from before a deletion that Spotify reports only afterwards must not revive the song.
  // shortcut: kept in memory only, store it in library.json if songs come back after a restart.
  const deletedAt = new Map();
  const trackKey = (id, title, artist) => id ?? `${norm(title)}|${norm(artist)}`;

  function deleteSong(song) {
    library.songs = library.songs.filter((s) => s !== song);
    library.history = library.history.filter((h) => h.songId !== song.id);
    deletedAt.set(trackKey(song.spotifyId, song.title, song.artist), Date.now());
    saveLibrary();
  }

  // ---------- LRCLIB ----------

  let lrclibQueue = Promise.resolve();
  let lrclibPausedUntil = 0;
  let lookingUp = false;
  let lookupTimer;
  const lookupRetryAt = new Map();

  function lrclib(endpoint, params) {
    const request = lrclibQueue.then(async () => {
      let res;
      try {
        res = await fetch(`https://lrclib.net/api/${endpoint}?${new URLSearchParams(params)}`, {
          headers: { 'User-Agent': 'Klartext/1.0' },
          signal: AbortSignal.timeout(20_000),
        });
        if (res.ok) return await res.json();
      } catch {
        lrclibPausedUntil = Date.now() + retryMs;
        throw fail(502, 'LRCLIB ist nicht erreichbar. Prüfe deine Internetverbindung und versuch es noch einmal.');
      }
      if (res.status === 400 || res.status === 404) return null;
      if (res.status === 429) lrclibPausedUntil = Date.now() + retryAfterMs(res);
      throw fail(502, 'LRCLIB antwortet gerade nicht richtig. Versuch es in ein paar Minuten noch einmal.');
    });
    lrclibQueue = request.catch(() => {}).then(() => sleep(400, undefined, { ref: false }));
    return request;
  }

  const recordLyrics = (record) => unixLines(record.syncedLyrics || record.plainLyrics || '');
  const isUseful = (record) => record && (record.instrumental || recordLyrics(record));

  async function findLyrics({ title, artist, album, durationMs }) {
    const params = { track_name: title, artist_name: artist };
    if (album) params.album_name = album;
    if (durationMs) params.duration = Math.round(durationMs / 1000);
    const exact = await lrclib('get', params);
    if (isUseful(exact)) return exact;
    const results = await lrclib('search', { track_name: coreTitle(title), artist_name: mainArtist(artist) }) ?? [];
    const matches = results.filter((r) => isUseful(r) &&
      sameLyrics({ title, artist }, r.trackName, r.artistName) &&
      (!durationMs || Math.abs(r.duration - durationMs / 1000) <= 3));
    return matches.find((r) => r.syncedLyrics) ?? matches[0] ?? null;
  }

  async function lookUpPending() {
    if (lookingUp) return;
    lookingUp = true;
    // Newest first, so the song that is playing does not wait behind a long import.
    const next = () => !server.listening || Date.now() < lrclibPausedUntil ? undefined :
      library.songs.findLast((s) => s.lookup === 'pending' && !(Date.now() < lookupRetryAt.get(s.id)));
    for (let song; (song = next());) {
      try {
        const asked = { ...song };
        const record = await findLyrics(asked);
        // Deleted, filled in by hand or renamed while LRCLIB was thinking: drop the answer.
        if (!library.songs.includes(song) || song.lookup !== 'pending' || song.lyrics) continue;
        if (song.title !== asked.title || song.artist !== asked.artist) continue;
        if (!record) song.lookup = 'missing';
        else if (record.instrumental) song.lookup = 'instrumental';
        else Object.assign(song, { lyrics: recordLyrics(record), source: 'lrclib', lookup: 'found' });
        song.updatedAt = iso();
        saveLibrary();
      } catch (err) {
        lookupRetryAt.set(song.id, Date.now() + retryMs);
        console.error('Textsuche verschoben:', err.message);
      }
    }
    lookingUp = false;
    clearTimeout(lookupTimer);
    if (library.songs.some((s) => s.lookup === 'pending')) lookupTimer = setTimeout(lookUpPending, retryMs).unref();
  }

  async function searchLyrics(q) {
    if (!q?.trim()) throw fail(400, 'Der Suchbegriff fehlt. Gib Titel oder Künstler ein.');
    const results = await lrclib('search', { q: q.trim() }) ?? [];
    return results.filter(recordLyrics).map((r) => ({
      title: r.trackName, artist: r.artistName, album: r.albumName ?? '',
      durationMs: r.duration ? Math.round(r.duration * 1000) : null,
      lyrics: recordLyrics(r), hasSync: hasSync(recordLyrics(r)),
    }));
  }

  // ---------- Spotify: login and tokens ----------

  let login = null;
  let refreshing = null;
  let spotifyBlockedUntil = 0;

  const spotifyInfo = () => ({
    clientId: spotify.clientId ?? null, connected: Boolean(spotify.tokens), redirectUri: redirectUri(),
  });

  function setClientId(value) {
    const clientId = typeof value === 'string' ? value.trim().toLowerCase() : '';
    if (!/^[0-9a-f]{32}$/.test(clientId)) {
      throw fail(400, 'Die Client-ID hat 32 Zeichen aus 0–9 und a–f. Kopiere sie aus dem Spotify-Dashboard.');
    }
    if (clientId === spotify.clientId) return;
    spotify.clientId = clientId;
    disconnect();
  }

  function disconnect() {
    spotify.tokens = null;
    login = null;
    playing = null;
    checkedAt = 0;
    saveSpotify();
  }

  function startLogin() {
    if (!spotify.clientId) return '/?spotify_error=no_client_id';
    login = { at: Date.now(), state: crypto.randomBytes(16).toString('hex'), verifier: crypto.randomBytes(48).toString('base64url') };
    return `https://accounts.spotify.com/authorize?${new URLSearchParams({
      client_id: spotify.clientId, response_type: 'code', redirect_uri: redirectUri(), scope: SCOPES,
      state: login.state, code_challenge_method: 'S256',
      code_challenge: crypto.createHash('sha256').update(login.verifier).digest('base64url'),
    })}`;
  }

  async function finishLogin(query) {
    if (!login || query.get('state') !== login.state) return '/?spotify_error=state';
    const { verifier } = login;
    login = null;
    if (query.has('error')) {
      return `/?spotify_error=${query.get('error') === 'access_denied' ? 'access_denied' : 'login_failed'}`;
    }
    const { clientId } = spotify;
    try {
      const { res, data } = await requestToken({
        grant_type: 'authorization_code', code: query.get('code') ?? '',
        redirect_uri: redirectUri(), code_verifier: verifier,
      });
      if (!res.ok || !data.access_token || clientId !== spotify.clientId) return '/?spotify_error=login_failed';
      storeTokens(data);
    } catch {
      return '/?spotify_error=unreachable';
    }
    checkedAt = 0;
    importRecent();
    return '/';
  }

  async function requestToken(params) {
    try {
      const res = await fetch('https://accounts.spotify.com/api/token', {
        method: 'POST',
        body: new URLSearchParams({ client_id: spotify.clientId, ...params }),
        signal: AbortSignal.timeout(10_000),
      });
      return { res, data: await res.json().catch(() => ({})) };
    } catch {
      throw new Error(UNREACHABLE);
    }
  }

  function storeTokens(data) {
    spotify.tokens = {
      accessToken: data.access_token,
      refreshToken: data.refresh_token ?? spotify.tokens?.refreshToken,
      expiresAt: Date.now() + data.expires_in * 1000,
    };
    saveSpotify();
  }

  function rateLimited(res) {
    if (res) spotifyBlockedUntil = Date.now() + retryAfterMs(res);
    return Object.assign(new Error('Spotify bremst gerade. Warte kurz, Klartext versucht es von selbst wieder.'), { limited: true });
  }

  async function refreshTokens() {
    const before = spotify.tokens;
    const { res, data } = await requestToken({ grant_type: 'refresh_token', refresh_token: before.refreshToken });
    // Disconnected or logged in again meanwhile: this answer belongs to the old connection.
    if (spotify.tokens !== before) return;
    if (res.status === 429) throw rateLimited(res);
    if (data.error === 'invalid_grant') return disconnect();
    if (!res.ok || !data.access_token) throw new Error(UNREACHABLE);
    storeTokens(data);
  }

  // Returns the JSON body, or null for 204 and when the connection is gone.
  async function spotifyGet(endpoint, isRetry = false) {
    if (Date.now() < spotifyBlockedUntil) throw rateLimited();
    if (spotify.tokens && Date.now() > spotify.tokens.expiresAt - 60_000) {
      await (refreshing ??= refreshTokens().finally(() => { refreshing = null; }));
    }
    const { tokens } = spotify;
    if (!tokens) return null;
    let res;
    try {
      res = await fetch(`https://api.spotify.com/v1/me/player/${endpoint}`, {
        headers: { Authorization: `Bearer ${tokens.accessToken}` },
        signal: AbortSignal.timeout(10_000),
      });
      if (res.status === 204) return null;
      if (res.ok) return await res.json();
    } catch {
      throw new Error(UNREACHABLE);
    }
    if (res.status === 429) throw rateLimited(res);
    if (res.status === 401 && !isRetry) {
      tokens.expiresAt = 0;
      return spotifyGet(endpoint, true);
    }
    if (res.status === 403) {
      throw new Error('Spotify verweigert den Zugriff. Trage dein Konto im Spotify-Dashboard unter „User Management“ ein.');
    }
    throw new Error(UNREACHABLE);
  }

  // ---------- Spotify: what is playing ----------

  let playing = null; // last known answer: { at, track|null, progressMs, isPlaying }
  let playingError = null;
  let checkedAt = 0;
  let checking = null;
  let startedSongId = null;
  let importedAt = 0;

  // Local files come with id null and sometimes without tags.
  const readTrack = (item) => ({
    spotifyId: item.id ?? null,
    title: item.name || 'Ohne Titel',
    artist: (item.artists ?? []).map((a) => a.name).filter(Boolean).join(', ') || 'Unbekannt',
    album: item.album?.name ?? '',
    cover: item.album?.images?.[0]?.url ?? null,
    durationMs: item.duration_ms || null,
  });

  // Finds or creates the song; the caller saves when `changed` is set.
  function songForTrack(track) {
    const { songs } = library;
    let song = track.spotifyId && songs.find((s) => s.spotifyId === track.spotifyId);
    if (song) return { song, changed: false };
    song = songs.find((s) => (!track.spotifyId || !s.spotifyId) && sameSong(track, s.title, s.artist));
    if (!song) return { song: addSong(track), changed: true };
    if (!track.spotifyId) return { song, changed: false };
    song.spotifyId = track.spotifyId;
    for (const key of ['album', 'cover', 'durationMs']) song[key] ||= track[key];
    return { song, changed: true };
  }

  async function checkPlaying() {
    try {
      const data = await spotifyGet('currently-playing');
      const isTrack = data?.currently_playing_type === 'track' && data.item;
      playing = {
        at: Date.now(),
        track: isTrack ? readTrack(data.item) : null,
        progressMs: data?.progress_ms ?? undefined,
        isPlaying: Boolean(data?.is_playing),
      };
      playingError = null;
    } catch (err) {
      playingError = err;
    }
    checkedAt = Date.now();
  }

  async function getNow() {
    if (spotify.tokens && Date.now() - checkedAt >= 2500) {
      await (checking ??= checkPlaying().finally(() => { checking = null; }));
    }
    if (!spotify.tokens) return { status: 'disconnected' };
    if (Date.now() - importedAt >= 60_000) importRecent();
    if (playingError && !(playingError.limited && playing)) return { status: 'error', message: playingError.message };
    if (!playing?.track) return { status: 'idle' };

    const { track, isPlaying, at } = playing;
    const { song, changed } = songForTrack(track);
    const started = isPlaying && startedSongId !== song.id;
    if (started) {
      startedSongId = song.id;
      song.lastPlayedAt = iso();
    }
    if (changed || started) saveLibrary();
    if (changed) lookUpPending();

    let { progressMs } = playing;
    if (isPlaying && progressMs !== undefined) {
      progressMs = Math.min(progressMs + Date.now() - at, track.durationMs ?? Infinity);
    }
    return { status: 'playing', songId: song.id, progressMs, durationMs: track.durationMs ?? undefined, isPlaying };
  }

  async function importRecent() {
    if (!spotify.tokens) return;
    importedAt = Date.now();
    try {
      const data = await spotifyGet('recently-played?limit=50');
      const since = Date.parse(library.lastPlayedAt) || 0;
      const plays = (data?.items ?? [])
        .map((item) => ({ track: item.track && readTrack(item.track), time: Date.parse(item.played_at) }))
        .filter((play) => play.track && play.time > since)
        .sort((a, b) => a.time - b.time);
      if (!plays.length) return;
      for (const { track, time } of plays) {
        if (time <= deletedAt.get(trackKey(track.spotifyId, track.title, track.artist))) continue;
        const { song } = songForTrack(track);
        const playedAt = iso(time);
        if (!(song.lastPlayedAt > playedAt)) song.lastPlayedAt = playedAt;
        library.history.unshift({ songId: song.id, playedAt });
      }
      library.history.length = Math.min(library.history.length, 200);
      library.lastPlayedAt = iso(plays.at(-1).time);
      saveLibrary();
      lookUpPending();
    } catch (err) {
      console.error('Verlauf nicht geladen:', err.message);
    }
  }

  // ---------- Daily game ----------

  let hintImage = null; // { url, type, bytes }
  async function sendHintCover(res, url) {
    if (hintImage?.url !== url) {
      try {
        const answer = await fetch(url, { signal: AbortSignal.timeout(10_000) });
        const type = answer.headers.get('content-type') ?? '';
        if (!answer.ok || !/^image\/(?:jpeg|png|webp)\b/.test(type)) throw new Error(`${answer.status} ${type}`);
        hintImage = { url, type, bytes: Buffer.from(await answer.arrayBuffer()) };
      } catch (err) {
        console.error('Cover nicht geladen:', err.message);
        throw fail(502, 'Das Cover ist gerade nicht erreichbar.');
      }
    }
    res.writeHead(200, { 'Content-Type': hintImage.type, 'Cache-Control': 'no-store' });
    res.end(hintImage.bytes);
  }

  // ---------- Program ----------

  // Open as long as a window shows the page. That is how the program notices when the last one is closed.
  const windows = new Set();
  function keepAlive(res) {
    res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-store' });
    res.write(':\n\n');
    const ping = setInterval(() => res.write(':\n\n'), 25_000);
    windows.add(res);
    watch.opened();
    res.on('close', () => {
      clearInterval(ping);
      windows.delete(res);
      watch.closed();
    });
  }

  function quit(res) {
    for (const window of windows) window.write('event: quit\ndata:\n\n');
    res.writeHead(204).end();
    setTimeout(onQuit, 300);
  }

  // The login page of Spotify replaces ours for a while.
  const isLoggingIn = () => login !== null && Date.now() - login.at < 15 * 60_000;

  // ---------- HTTP ----------

  async function readBody(req) {
    const tooLarge = () => fail(413, 'Der Text ist zu groß. Kürze ihn auf unter 1 MB.');
    if (Number(req.headers['content-length']) > MAX_BODY) throw tooLarge();
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > MAX_BODY) throw tooLarge();
      chunks.push(chunk);
    }
    try {
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      if (body && typeof body === 'object' && !Array.isArray(body)) return body;
    } catch {}
    throw fail(400, 'Die Anfrage war unvollständig. Lade die Seite neu und versuch es noch einmal.');
  }

  function checkRequest(req) {
    if (`http://${req.headers.host}` !== origin()) throw fail(403, `Öffne Klartext über ${origin()}.`);
    if (req.url.startsWith('/api/') && ['cross-site', 'same-site'].includes(req.headers['sec-fetch-site'])) {
      throw fail(403, `Zugriff geht nur aus Klartext selbst. Öffne ${origin()}.`);
    }
    if (req.method === 'GET') return;
    if (req.headers.origin !== undefined && req.headers.origin !== origin()) {
      throw fail(403, `Änderungen gehen nur aus Klartext selbst. Öffne ${origin()}.`);
    }
    if (!/^application\/json\s*(;|$)/i.test(req.headers['content-type'] ?? '')) {
      throw fail(415, 'Die Anfrage hat das falsche Format. Lade die Seite neu und versuch es noch einmal.');
    }
  }

  function sendJson(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
  }

  function redirect(res, location) {
    res.writeHead(302, { Location: location, 'Cache-Control': 'no-store' });
    res.end();
  }

  function sendStatic(res, pathname) {
    try {
      const name = path.relative(PUBLIC, path.join(PUBLIC, pathname === '/' ? 'index.html' : decodeURIComponent(pathname)));
      const type = MIME[path.extname(name)];
      if (type && !name.startsWith('..') && !path.isAbsolute(name)) {
        const content = readPublic(name);
        res.writeHead(200, { 'Content-Type': type, 'Cache-Control': 'no-cache' });
        return res.end(content);
      }
    } catch {}
    throw fail(404, 'Diese Seite gibt es nicht. Geh zurück zur Startseite.');
  }

  async function route(req, res) {
    checkRequest(req);
    const url = URL.parse(origin() + req.url);
    if (!url) throw fail(400, 'Diese Adresse ist ungültig. Geh zurück zur Startseite.');
    const songId = /^\/api\/songs\/([^/]+)$/.exec(url.pathname)?.[1];

    switch (`${req.method} ${songId ? '/api/songs/:id' : url.pathname}`) {
      case 'GET /api/songs':
        return sendJson(res, 200, library.songs.map(({ lyrics, ...song }) =>
          ({ ...song, hasLyrics: Boolean(lyrics), hasSync: hasSync(lyrics) })));
      case 'POST /api/songs': return sendJson(res, 201, createSong(await readBody(req)));
      case 'GET /api/songs/:id': return sendJson(res, 200, findSong(songId));
      case 'PUT /api/songs/:id': {
        const body = await readBody(req);
        return sendJson(res, 200, updateSong(findSong(songId), body));
      }
      case 'DELETE /api/songs/:id':
        deleteSong(findSong(songId));
        return res.writeHead(204).end();
      case 'GET /api/history': return sendJson(res, 200, library.history);
      case 'GET /api/lyrics/search': return sendJson(res, 200, await searchLyrics(url.searchParams.get('q')));
      case 'GET /api/now': return sendJson(res, 200, await getNow());
      case 'GET /api/app': return sendJson(res, 200, about);
      case 'GET /api/alive':
        if (!watch) break;
        return keepAlive(res);
      case 'POST /api/quit':
        if (!onQuit) break;
        return quit(res);
      case 'GET /api/daily': return sendJson(res, 200, daily.view());
      case 'POST /api/daily/guess': return sendJson(res, 200, daily.guess(await readBody(req)));
      case 'GET /api/daily/cover': return await sendHintCover(res, daily.hintCover());
      case 'GET /api/rematch': return sendJson(res, 200, daily.rematch());
      case 'POST /api/rematch': return sendJson(res, 200, daily.startRematch());
      case 'POST /api/rematch/guess': return sendJson(res, 200, daily.guessRematch(await readBody(req)));
      case 'GET /api/rematch/cover': return await sendHintCover(res, daily.rematchCover());
      case 'GET /api/spotify': return sendJson(res, 200, spotifyInfo());
      case 'PUT /api/spotify':
        setClientId((await readBody(req)).clientId);
        return sendJson(res, 200, spotifyInfo());
      case 'POST /api/spotify/disconnect':
        disconnect();
        return sendJson(res, 200, spotifyInfo());
      case 'GET /login': return redirect(res, startLogin());
      case 'GET /callback': return redirect(res, await finishLogin(url.searchParams));
    }
    if (req.method === 'GET' && !url.pathname.startsWith('/api/')) return sendStatic(res, url.pathname);
    throw fail(404, 'Diese Funktion gibt es nicht. Lade die Seite neu.');
  }

  async function handle(req, res) {
    res.setHeader('Content-Security-Policy', "default-src 'self'; img-src 'self' https: data:");
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      await route(req, res);
    } catch (err) {
      if (!err.status) console.error(err);
      sendJson(res, err.status ?? 500, {
        error: err.status ? err.message : 'In Klartext ist etwas schiefgegangen. Starte es neu.',
      });
    }
  }

  // Call once the server listens: resumes open lookups and fetches the latest plays.
  function start() {
    // Songs without a hit get one more try whenever the search has become better.
    if (library.lookupVersion !== LOOKUP_VERSION) {
      for (const song of library.songs) if (song.lookup === 'missing') song.lookup = 'pending';
      library.lookupVersion = LOOKUP_VERSION;
      saveLibrary();
    }
    lookUpPending();
    importRecent();
  }

  return { server, start, isLoggingIn };
}

// ---------- Start ----------

function openWindow(url) {
  const dirs = [process.env['ProgramFiles(x86)'], process.env.ProgramFiles, process.env.LOCALAPPDATA].filter(Boolean);
  // Both can show a page as its own window without tabs.
  const browser = ['Microsoft/Edge/Application/msedge.exe', 'Google/Chrome/Application/chrome.exe']
    .flatMap((exe) => dirs.map((dir) => path.join(dir, exe)))
    .find((file) => fs.existsSync(file));
  const [command, arg] = browser ? [browser, `--app=${url}`] : ['explorer.exe', url];
  spawn(command, [arg], { detached: true, stdio: 'ignore' })
    .on('error', () => {
      console.log(`Öffne ${url} im Browser.`);
      if (browser) spawn('explorer.exe', [url], { detached: true, stdio: 'ignore' }).on('error', () => {}).unref();
    })
    .unref();
}

async function isKlartext(url) {
  try {
    const res = await fetch(`${url}/api/spotify`, { signal: AbortSignal.timeout(3000) });
    return (await res.json()).redirectUri === `${url}/callback`;
  } catch {
    return false;
  }
}

function main() {
  const port = Number(process.env.PORT) || 8770;
  const url = `http://127.0.0.1:${port}`;
  const open = () => { if (process.argv.includes('--open')) openWindow(url); };
  const stop = (message) => {
    console.error(message);
    process.exitCode = 1;
  };

  let app;
  try {
    app = createApp(process.env.DATA_DIR || path.join(__dirname, 'data'));
  } catch (err) {
    return stop(err.message);
  }
  app.server.on('error', async (err) => {
    if (err.code !== 'EADDRINUSE') return stop(`Klartext konnte nicht starten: ${err.message}`);
    if (!await isKlartext(url)) {
      return stop(`Port ${port} ist von einem anderen Programm belegt. Beende es und starte Klartext neu.`);
    }
    console.log('Klartext läuft schon.');
    open();
  });
  app.server.listen(port, '127.0.0.1', () => {
    console.log(`Klartext läuft auf ${url}. Dieses Fenster offen lassen, Schließen beendet Klartext.`);
    app.start();
    open();
  });
}

if (require.main === module) main();

module.exports = { createApp, openWindow, isKlartext };

},
"daily.js"(module, exports, require, __dirname, fetch, setTimeout, clearTimeout, Buffer) {
'use strict';
// "Zeile des Tages": one or two lines a day, and the question which song they are from.
// The page never gets the answer before the round is over, see view().
const crypto = require('node:crypto');
const { parseLyrics, loose, songKey, songTitle, artistNames } = require('./public/lrc.js');

const TRIES = 5;
const NEEDED = 5; // fewer different songs would be no riddle

const fail = (status, message) => Object.assign(new Error(message), { status });

// ---------- Days ----------

const dayOf = (time) => {
  const d = new Date(time);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};
// Calendar days as numbers, so clock changes in spring and autumn do not matter.
const dayNumber = (day) => Date.parse(`${day}T00:00:00Z`) / 86_400_000;
const startOfNext = (day) => {
  const [y, m, d] = day.split('-').map(Number);
  return new Date(y, m - 1, d + 1).toISOString();
};

// ---------- Lines ----------

const CREDIT = /^(?:(?:(?:co-?|executive |additional |vocal )*(?:produ[cz]|written|composed|arranged|mixed|mastered|recorded|engineered|performed|directed)\p{L}*|lyrics?|music|words|text|musik|songtext|komponist|komposition|autor(?:en)?|songwriters?|composers?|lyricists?|arrange(?:r|ment)|vocals?|guitars?|gitarre|bass|drums|schlagzeug|piano|klavier|keyboards?|mix(?:ing)?|master(?:ing)?|label|publisher|verlag|copyright)\s*(?:[:：]|\bby\b|\bvon\b)|(?:作词|作詞|作曲|编曲|編曲|制作|製作|混音|词|詞|曲|작사|작곡|편곡)\s*[:：]|[©℗]|https?:|www\.)/iu;
const FILLER = new Set('la na da ta ba pa du doo do di dum de ra sha bop oh ooh oooh o uh uhh ah ahh aah eh hey ey ay ayy aye ya yah yeah yea yep mm mmm hm hmm hmmm huh ha haha whoa woah wo ho hoo ooo wow come on baby skrrt brr'.split(' '));
// Scripts that say a lot with few characters and mostly write without spaces
const DENSE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}\p{Script=Thai}]/gu;

const includesWords = (text, words) => words && (words.match(DENSE) ? text.includes(words) : ` ${text} `.includes(` ${words} `));

// Says enough to be recognised, and does not name the song or its artist.
function isTelling(text, song) {
  if (CREDIT.test(text) || text.length > 110 || /^[([].*[)\]]$/.test(text)) return false;
  const key = loose(text);
  const dense = (key.match(DENSE) ?? []).length;
  if (dense >= 4) {
    if (dense < 7 || new Set(key.replace(/\s/g, '')).size < 5) return false;
  } else {
    const words = new Set(key.split(' ').filter((word) => !FILLER.has(word) && !/^(\p{L})\1*$/u.test(word)));
    if (words.size < 4 || [...words].join('').length < 14) return false;
  }
  return ![songTitle(song.title), ...artistNames(song.artist)].some((name) => includesWords(key, loose(name)));
}

const lineKeys = (song) => new Set(parseLyrics(song.lyrics ?? '').lines.filter((l) => l.type === 'line').map((l) => loose(l.text)));

// Every place in the lyrics that can be the question: [first, last] row. `owners` knows which songs have a line.
function questions(song, owners) {
  const { lines } = parseLyrics(song.lyrics ?? '');
  const own = songKey(song);
  const good = lines.map((line) => line.type === 'line' && isTelling(line.text, song) &&
    [...owners.get(loose(line.text)) ?? []].every((key) => key === own));
  const found = [];
  lines.forEach((line, i) => {
    if (!good[i]) return;
    if (good[i + 1] && loose(line.text) !== loose(lines[i + 1].text)) found.push([i, i + 1]);
    else found.push([i, i]);
  });
  return { lines, found };
}

function lineOwners(songs) {
  const owners = new Map();
  for (const song of songs) {
    const key = songKey(song);
    for (const line of lineKeys(song)) {
      if (!owners.has(line)) owners.set(line, new Set());
      owners.get(line).add(key);
    }
  }
  return owners;
}

// ---------- Hints, one after each miss ----------

function hintsFor(song, lines, [first, last]) {
  const titleKey = loose(songTitle(song.title));
  const open = (line) => line?.type === 'line' && !includesWords(loose(line.text), titleKey) &&
    !artistNames(song.artist).some((name) => includesWords(loose(line.text), loose(name))) && !CREDIT.test(line.text);
  const shown = new Set(lines.slice(first, last + 1).map((line) => loose(line.text)));
  const fresh = (line) => open(line) && !shown.has(loose(line.text));
  const after = lines.slice(last + 1, last + 6).find(fresh);
  const before = lines.slice(Math.max(0, first - 5), first).findLast(fresh);
  const spare = [];
  if (song.durationMs) spare.push({ type: 'length', label: 'Länge', text: `${Math.floor(song.durationMs / 60000)}:${String(Math.floor(song.durationMs / 1000) % 60).padStart(2, '0')}` });
  const words = songTitle(song.title).split(/\s+/).length;
  spare.push({ type: 'words', label: 'Titel', text: words === 1 ? 'Ein Wort' : `${words} Wörter` });
  spare.push({ type: 'title', label: 'Titel beginnt mit', text: [...songTitle(song.title)][0].toUpperCase() });

  const hints = [];
  if (after) hints.push({ type: 'after', label: 'So geht es weiter', text: after.text });
  else if (before) hints.push({ type: 'before', label: 'Davor heißt es', text: before.text });
  // An album named after the song would be the answer.
  if (song.album && !includesWords(loose(song.album), titleKey)) hints.push({ type: 'album', label: 'Album', text: song.album });
  else if (song.durationMs) hints.push(spare.shift());
  hints.push({ type: 'artist', label: 'Künstler beginnt mit', text: [...song.artist][0].toUpperCase() });
  if (song.cover) hints.push({ type: 'cover', label: 'Das Cover', text: '' });
  while (hints.length < TRIES - 1 && spare.length) hints.push(spare.shift());
  return hints;
}

// ---------- Statistics ----------

function statistics(results, today) {
  const wins = results.filter((r) => r.won);
  const distribution = Array(TRIES).fill(0);
  for (const { tries } of wins) distribution[tries - 1]++;
  let run = 0;
  let best = 0;
  let last = null;
  for (const { date, won } of results) {
    run = !won ? 0 : last !== null && dayNumber(date) - last === 1 ? run + 1 : 1;
    last = dayNumber(date);
    best = Math.max(best, run);
  }
  // Today may still be open, so a run up to yesterday counts.
  const missed = last !== null && dayNumber(today) - last > 1;
  return {
    played: results.length, wins: wins.length, winRate: results.length ? Math.round(wins.length / results.length * 100) : 0,
    streak: missed ? 0 : run, best, distribution, missed: missed && run > 0,
  };
}

// ---------- Game ----------

// Two books that never mix: `state` is the riddle of the day with its results, `extra` the rematches, which count for nothing.
function createDaily({ library, load, save, loadRematch, saveRematch, clock = Date.now, random = crypto.randomInt }) {
  const state = load({ current: null, results: [], used: [], shown: [] });
  const extra = loadRematch({ current: null, used: [], shown: [] });
  const pick = (list) => list[random(list.length)];

  // One entry per song, whatever versions of it there are.
  function eligible(songs, owners) {
    const pool = new Map();
    for (const song of songs) {
      if (!song.lyrics) continue;
      const key = songKey(song);
      const known = pool.get(key);
      if (known && (known.song.cover || !song.cover)) continue;
      const { lines, found } = questions(song, owners);
      if (found.length) pool.set(key, { key, song, lines, found });
    }
    return pool;
  }

  // -> { pool, fromLibrary }, or { few } when there are not enough songs for a riddle.
  function findPool() {
    const owners = lineOwners(library.songs);
    const heard = new Set(library.history.map((play) => play.songId));
    let pool = eligible(library.songs.filter((song) => song.lastPlayedAt || heard.has(song.id)), owners);
    const fromLibrary = pool.size < NEEDED;
    if (fromLibrary) pool = eligible(library.songs, owners);
    return pool.size < NEEDED ? { few: pool.size } : { pool, fromLibrary };
  }

  // Draws a riddle and notes it in `book`. never: a song that must not come, rather: one that comes only if nothing else is left.
  function draw(book, { pool, fromLibrary }, { never, rather }, fields) {
    const all = [...pool.values()].filter(({ key }) => key !== never);
    let open = all.filter(({ key }) => !book.used.includes(key));
    if (!open.length) { // everything had its turn: a new round, only not with the same song again
      const last = book.used.at(-1);
      book.used = [];
      open = all.filter(({ key }) => key !== last);
    }
    const others = open.filter(({ key }) => key !== rather);
    const { key, song, lines, found } = pick(others.length ? others : open);
    const keysOf = ([first, last]) => lines.slice(first, last + 1).map((line) => loose(line.text));
    const without = (shown) => (place) => !keysOf(place).some((line) => shown.includes(line));
    const singles = found.map(([first]) => [first, first]);
    // Pairs first, then the single lines left between them. Lines the other game has shown come before lines this one has.
    const place = pick([[...state.shown, ...extra.shown], book.shown]
      .flatMap((shown) => [found.filter(without(shown)), singles.filter(without(shown))]).concat([found]).find((list) => list.length));
    const near = (rows) => rows.filter((line) => line.type === 'line').map((line) => line.text);
    book.used.push(key);
    book.shown = [...new Set([...book.shown, ...keysOf(place)])];
    book.current = {
      ...fields, key, songId: song.id, title: song.title, artist: song.artist, album: song.album ?? '', cover: song.cover ?? null,
      lines: lines.slice(place[0], place[1] + 1).map((line) => line.text),
      before: near(lines.slice(0, place[0])).slice(-2), after: near(lines.slice(place[1] + 1)).slice(0, 3),
      hints: hintsFor(song, lines, place), guesses: [], fromLibrary,
    };
    return book.current;
  }

  function choose(date, fields) {
    const found = findPool();
    if (!found.pool) return found;
    const rather = extra.current && outcome(extra.current) === 'playing' ? extra.current.key : null;
    draw(state, found, { rather }, { date, ...fields });
    save(state);
    return state.current;
  }

  const outcome = ({ guesses }) => guesses.some((g) => g.correct) ? 'won' : guesses.length >= TRIES ? 'lost' : 'playing';
  const isAnswer = (song, { key, songId, lines }) => {
    if (song.id === songId || songKey(song) === key) return true;
    const has = lineKeys(song); // added since the morning and with the same words: right as well
    return lines.every((line) => has.has(loose(line)));
  };

  function today() {
    const date = dayOf(clock());
    const { current } = state;
    if (current) {
      const ahead = dayNumber(current.date) - dayNumber(date);
      // Travelling west or a clock set back: the running riddle stays until its own day is over.
      if (ahead === 0 || ahead === 1) {
        if (outcome(current) !== 'playing' || isThere(current)) return current;
        return choose(current.date, { replaced: true }); // its song was deleted, nobody could solve it
      }
      if (ahead > 1) { // the clock was wrong before and is right now
        const done = outcome(current) !== 'playing' && state.results.at(-1)?.date === current.date ? state.results.at(-1) : null;
        state.results = state.results.filter((r) => dayNumber(r.date) < dayNumber(date));
        if (done) state.results.push({ ...done, date });
        current.date = date;
        save(state);
        return current;
      }
    }
    return choose(date);
  }

  const isThere = ({ songId, key }) => library.songs.some((song) => song.id === songId || songKey(song) === key);

  // What the page may know about a riddle.
  function show(current) {
    const status = outcome(current);
    const misses = current.guesses.filter((g) => !g.correct).length;
    const { lines, guesses, fromLibrary, replaced } = current;
    return {
      status, lines, tries: TRIES, fromLibrary, replaced: !!replaced,
      guesses: guesses.map(({ key, ...guess }) => guess),
      hints: current.hints.slice(0, misses),
      ...(status !== 'playing' && { solution: {
        songId: library.songs.find((song) => song.id === current.songId)?.id ?? library.songs.find((song) => songKey(song) === current.key)?.id ?? null,
        title: current.title, artist: current.artist, album: current.album, cover: current.cover, before: current.before, after: current.after,
      } }),
    };
  }

  function view(current = today()) {
    if (current.few !== undefined) return { status: 'few', have: current.few, need: NEEDED, stats: statistics(state.results, dayOf(clock())) };
    return { ...show(current), date: current.date, nextAt: startOfNext(current.date), stats: statistics(state.results, current.date) };
  }

  function addGuess(current, songId) {
    const song = library.songs.find((s) => s.id === songId);
    if (!song) throw fail(404, 'Diesen Song gibt es nicht mehr. Wähle einen anderen.');
    const key = songKey(song);
    if (current.guesses.some((g) => g.key === key)) throw fail(409, 'Den Song hattest du schon. Dieser Versuch zählt nicht.');
    current.guesses.push({ key, songId, title: song.title, artist: song.artist, cover: song.cover ?? null, correct: isAnswer(song, current) });
  }

  function guess({ date, songId }) {
    const current = today();
    if (current.few !== undefined) throw fail(409, 'Für die Zeile des Tages fehlen noch Songs mit Lyrics.');
    if (date !== current.date) throw fail(409, 'Es gibt schon eine neue Zeile des Tages. Hier ist sie.');
    if (outcome(current) !== 'playing') throw fail(409, 'Die Zeile von heute ist schon aufgelöst.');
    addGuess(current, songId);
    const status = outcome(current);
    if (status !== 'playing') state.results.push({ date: current.date, won: status === 'won', tries: current.guesses.length });
    save(state);
    return view(current);
  }

  // The address of the cover would name the album, so the server hands out the picture itself.
  function hintCover({ current }) {
    if (!current || !show(current).hints.some((hint) => hint.type === 'cover')) throw fail(404, 'Das Cover ist noch verdeckt.');
    return current.cover;
  }

  // ---------- Rematch ----------

  function newRematch(fields) {
    const found = findPool();
    if (!found.pool) return { status: 'few', have: found.few, need: NEEDED };
    draw(extra, found, { never: state.current?.key }, { id: crypto.randomUUID(), ...fields });
    saveRematch(extra);
    return { ...show(extra.current), id: extra.current.id };
  }

  function rematch() {
    const { current } = extra;
    if (!current) return { status: 'none' };
    if (outcome(current) === 'playing' && !isThere(current)) return newRematch({ replaced: true });
    return { ...show(current), id: current.id };
  }

  // A running rematch goes on, a new one needs the line of the day to be done.
  function startRematch() {
    const running = rematch();
    if (running.status === 'playing') return running;
    const current = today();
    if (current.few === undefined && outcome(current) === 'playing') throw fail(409, 'Zuerst ist die Zeile von heute dran, danach gibt es ein Rematch.');
    return newRematch();
  }

  function guessRematch({ id, songId }) {
    const running = rematch();
    if (running.status !== 'playing' || running.id !== id) throw fail(409, 'Dieses Rematch ist schon vorbei.');
    addGuess(extra.current, songId);
    saveRematch(extra);
    return rematch();
  }

  return { view: () => view(), guess, hintCover: () => hintCover(state), rematch, startRematch, guessRematch, rematchCover: () => hintCover(extra) };
}

module.exports = { createDaily, isTelling, questions, lineOwners, hintsFor, statistics, dayOf, TRIES, NEEDED };

},
"public/lrc.js"(module, exports, require, __dirname, fetch, setTimeout, clearTimeout, Buffer) {
"use strict";
// Lyrics parser and text clean-up. Loaded as a classic script in the page, with require() on the server and in the tests.

const STAMPS = /^((?:\[\d+:\d{1,2}(?:\.\d{1,3})?\]\s*)+)(.*)$/;
const METADATA = /^\[(?:ar|al|ti|au|by|id|la|lr|re|ve|tool|length|offset|#)\s*:.*\]$/i;
const WORD_STAMP = /<\d+:\d{1,2}(?:\.\d{1,3})?>/g;

// -> { synced, lines: [{ type: "line"|"section"|"gap", text, time: seconds|null }] }
function parseLyrics(source) {
  const rows = source.split(/\r?\n/).map((row) => row.trim());
  const offsetTag = rows.map((row) => /^\[offset\s*:\s*([+-]?\d+)\s*\]$/i.exec(row)).find(Boolean);
  const offset = offsetTag ? Number(offsetTag[1]) / 1000 : 0; // positive = lines appear earlier

  const entries = [];
  let untimed = [];
  for (const row of rows) {
    if (METADATA.test(row)) continue;
    const match = STAMPS.exec(row);
    if (!match) {
      untimed.push(entry(row, null));
      continue;
    }
    const times = [...match[1].matchAll(/\[(\d+):([\d.]+)\]/g)]
      .map(([, min, sec]) => Math.max(0, Number(min) * 60 + Number(sec) - offset));
    // Lines without a time (section markers, blanks) stay in front of the timed line they precede.
    for (const line of untimed) entries.push({ line, at: times[0] });
    untimed = [];
    for (const time of times) entries.push({ line: entry(match[2], time), at: time });
  }
  const synced = entries.length > 0;
  entries.sort((a, b) => a.at - b.at);

  const lines = [...entries.map((e) => e.line), ...untimed].filter((line, i, all) =>
    line.type !== "gap" || line.time !== null || (i > 0 && all[i - 1].type !== "gap"));
  while (lines.length && lines.at(-1).type === "gap" && lines.at(-1).time === null) lines.pop();
  return { synced, lines };
}

function entry(raw, time) {
  const text = raw.replace(WORD_STAMP, "").replace(/\s+/g, " ").trim();
  const type = !text ? "gap" : /^\[[^\]]+\]$/.test(text) ? "section" : "line";
  return { type, text, time };
}

// Index of the entry that is current at `seconds`, -1 before the first one.
function lineIndexAt(lines, seconds) {
  return lines.findLastIndex((line) => line.time !== null && line.time <= seconds);
}

// Removes what a copy from a lyrics page brings along. Section labels like [Chorus] stay.
const PAGE_TEXT = [
  /^You might also like$/i,
  /^\d+ Contributors?$/i,
  /^Translations$/,
  /^See .+ Live$/,
  /^(?:See .+ Live)?Get tickets as low as .+$/i,
  /^Read More$/,
  /^\[(?:Songtext|Lyrics|Text) (?:zu|von|for|to) .+\]$/i,
];

function cleanLyrics(source) {
  const text = source.replace(/\r\n?/g, "\n").replace(/[\u200B\u2060\uFEFF]/g, "").replace(/[\u00A0\u2005\u205F]/g, " ").trim();
  let rows = text
    .replace(/^(\d+ Contributors?.* Lyrics)(?=\[)/i, "$1\n") // both in one row when copied as plain text
    .replace(/(?:(?<![^\S\n])|(?=\d))\d*(?:\.\d+)?K?Embed$/, "") // "12Embed" sticks to the last line
    .split("\n").map((row) => row.trimEnd());
  // Contributors, languages and "<title> Lyrics" form one block at the top.
  const heading = rows.slice(0, 40).findIndex((row) => /.\sLyrics$/.test(row));
  if (heading === 0 || (heading > 0 && /^\d+ Contributors?/i.test(rows[0]))) rows = rows.slice(heading + 1);
  return rows.filter((row) => !PAGE_TEXT.some((pattern) => pattern.test(row.trim())))
    .join("\n").replace(/\n{3,}/g, "\n\n").trim();
}

// Title without additions that leave the lyrics alone. Live, Remix, Acoustic and the like stay: other recordings.
const ADDITION = new RegExp(`^(?:${[
  String.raw`(?:feat|ft|featuring)\b.+`,
  String.raw`with (?!me\b|you\b|u\b|my|your|us\b|a\b|the\b|no\b|out\b).+`,
  String.raw`(?:\d{4} )?(?:digital(?:ly)? )?remaster(?:ed)?(?: version)?(?: \d{4})?`,
  String.raw`(?:single|album|original|mono|stereo|explicit|clean|lp) (?:version|mix)(?: \d{4})?`,
  String.raw`radio edit|explicit|mono|stereo|bonus track|deluxe(?: edition| version)?`,
  String.raw`from ["“„'‘].+`,
].join("|")})$`, "i");

function coreTitle(title) {
  let core = title.replace(/\s*[([]([^()[\]]*)[)\]]/g, (group, inner) => ADDITION.test(inner.trim()) ? "" : group);
  for (let cut; (cut = /^(.+)\s+[-–—]\s+(.+)$/.exec(core)) && ADDITION.test(cut[2].trim());) core = cut[1];
  core = core.replace(/\s(?:feat|ft)\.?\s.+$/i, "").trim();
  return core || title;
}

// ---------- Comparing songs ----------

// Titles made only of symbols ("???") would normalize to nothing, so they keep their raw form.
const norm = (text) =>
  text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{M}\p{N}]+/gu, " ").trim() || text.trim();

// Spotify lists "A, B" where manual songs and LRCLIB often name only "A".
const mainArtist = (artist) => artist.split(", ")[0];
// Accents, apostrophes and "&"/"and" may differ.
const loose = (text) => norm(text.normalize("NFD").replace(/\p{M}|['’‘`´]/gu, ""));
const looseArtist = (artist) => {
  const lead = mainArtist(artist).replace(/\s*[([]?\b(?:feat|ft|featuring)\b.*$/i, "") || artist;
  return loose(lead.replace(/[&+]/g, " ").replace(/\b(?:and|und|the)\b/gi, " ").trim() || lead);
};

// The song itself, whatever the recording: also without "Live", "Remix", "2011 Version" and the like.
const RECORDING = /\b(?:live|acoustic|akustik|unplugged|remix|mix|version|edit|cut|take|sessions?|demo|instrumental|karaoke|sped up|slowed|reverb|nightcore|extended|remaster(?:ed)?|reprise|orchestral|stripped|a cappella|acapella|anniversary|bonus)\b/i;
function songTitle(title) {
  let core = coreTitle(title).replace(/\s*[([]([^()[\]]*)[)\]]/g, (group, inner) => RECORDING.test(inner) ? "" : group);
  for (let cut; (cut = /^(.+)\s+[-–—]\s+(.+)$/.exec(core)) && RECORDING.test(cut[2]);) core = cut[1];
  return core.trim() || title;
}
const songKey = ({ title, artist }) => `${loose(songTitle(title))}|${looseArtist(artist)}`;
const artistNames = (artist) => artist.split(/,\s+|\s+(?:&|x|feat\.?|ft\.?|und|and)\s+/i).filter((name) => loose(name).length > 1);

if (typeof module !== "undefined") {
  module.exports = { parseLyrics, lineIndexAt, cleanLyrics, coreTitle, norm, loose, mainArtist, looseArtist, songTitle, songKey, artistNames };
}

}, };
const HOME = new URL("./", location.href).href; // also the redirect URI at Spotify
const $ = (id) => document.getElementById(id);
// The app on the home screen, not a page in Safari
const inApp = navigator.standalone === true || matchMedia("(display-mode: standalone)").matches;
const webFetch = window.fetch.bind(window);

// ---------- Files ----------

const files = new Map();
let database;
let saved = Promise.resolve(); // settles when the newest write has reached the disk

const request = (query) => new Promise((resolve, reject) => {
  query.onsuccess = () => resolve(query.result);
  query.onerror = () => reject(query.error);
});

async function openFiles() {
  const opening = indexedDB.open("klartext", 1);
  opening.onupgradeneeded = () => opening.result.createObjectStore("files");
  database = await request(opening);
  const store = database.transaction("files").objectStore("files");
  const [names, texts] = await Promise.all([request(store.getAllKeys()), request(store.getAll())]);
  names.forEach((name, i) => files.set(name, texts[i]));
}

function store(name, text) {
  files.set(name, text);
  saved = new Promise((resolve, reject) => {
    const change = database.transaction("files", "readwrite");
    change.objectStore("files").put(text, name);
    change.oncomplete = resolve;
    change.onabort = () => reject(change.error);
  });
  saved.catch(() => notice("Das iPhone konnte nicht speichern. Prüfe den freien Speicherplatz."));
}

// ---------- The parts of Node that are used ----------

const fs = {
  mkdirSync() {},
  readFileSync(name) {
    if (!files.has(name)) throw Object.assign(new Error(name), { code: "ENOENT" });
    return files.get(name);
  },
  writeFileSync: (name, text) => files.set(name, text), // the temporary file, stays in memory
  renameSync(from, to) {
    store(to, files.get(from));
    files.delete(from);
  },
};
const node = {
  "node:fs": fs,
  "node:path": { join: (...parts) => parts.join("/") },
  "node:http": { createServer: (handle) => ({ handle, listening: true, address: () => ({ port: 1 }) }) },
  "node:crypto": { randomUUID: () => crypto.randomUUID(), randomInt: (max) => Math.floor(Math.random() * max) },
  "node:child_process": {},
  "node:timers/promises": { setTimeout: (ms) => new Promise((resolve) => setTimeout(resolve, ms)) },
};
const timer = (run, ms) => ({ id: setTimeout(run, ms), unref() { return this; } });
const clear = (running) => clearTimeout(running?.id);
const buffer = { concat: (chunks) => chunks.join(""), from: (bytes) => new Uint8Array(bytes) };

const visible = () => document.hidden ? new Promise((resolve) => document.addEventListener("visibilitychange", resolve, { once: true })).then(visible) : undefined;

// iOS freezes the app in the background and cuts its connections. So nothing is asked while it is hidden, and what was cut is asked again.
async function plainFetch(url, { headers: { "User-Agent": _, ...headers } = {}, signal, ...options } = {}) { // LRCLIB lets no web page set a User-Agent
  const go = () => webFetch(url, { ...options, headers, signal: AbortSignal.timeout(12000) });
  await visible();
  const cuts = hides;
  try {
    return await go();
  } catch (error) {
    // Only when the app was away meanwhile, or right after it came back. A login token must not be used twice.
    if (options.method === "POST" || (hides === cuts && Date.now() - shownAt > 3000)) throw error;
    await visible();
    await new Promise((resolve) => setTimeout(resolve, 600)); // the network needs a moment as well
    return go();
  }
}
let hides = 0; // how often the app went to the background
let shownAt = 0;
document.addEventListener("visibilitychange", () => { if (document.hidden) hides++; else shownAt = Date.now(); });

const loaded = {};
function load(name) {
  if (loaded[name]) return loaded[name].exports;
  const module = loaded[name] = { exports: {} };
  const own = (wanted) => node[wanted] ?? load(wanted.replace("./", ""));
  modules[name](module, module.exports, own, "", plainFetch, timer, clear, buffer);
  return module.exports;
}

// ---------- Answers for the page ----------

async function ask(handle, path, { method = "GET", body } = {}) {
  const headers = new Headers();
  let status = 200;
  let content = null;
  await handle({
    url: path, method, headers: { host: "127.0.0.1:1", "content-type": "application/json" },
    async *[Symbol.asyncIterator]() { if (body) yield body; },
  }, {
    setHeader() {},
    writeHead(code, more = {}) {
      status = code;
      for (const [name, value] of Object.entries(more)) headers.set(name, value);
      return this;
    },
    end(data) { content = data ?? null; },
  });
  if (path === "/api/spotify" || path === "/api/spotify/disconnect") {
    const info = JSON.parse(content);
    if (info.redirectUri) content = JSON.stringify({ ...info, redirectUri: HOME });
  }
  return new Response(content, { status, headers });
}

window.fetch = async (path, options) => {
  if (typeof path !== "string" || !path.startsWith("/api/")) return webFetch(path, options);
  let app;
  try {
    app = await ready;
  } catch (error) {
    console.error(error);
    showPage();
    return Response.json({ error: `Klartext konnte nicht starten: ${error.message}` }, { status: 500 });
  }
  if (path === "/api/history") setTimeout(showPage); // by then the songs are drawn
  return ask(app.server.handle, path, options);
};
const showPage = () => document.documentElement.classList.add("is-ready");

// ---------- Spotify login ----------

const base64url = (bytes) => btoa(String.fromCharCode(...new Uint8Array(bytes))).replace(/\+/g, "-").replace(/\//g, "_").replace(/=/g, "");
const LOGIN = "klartext-login"; // outlives the visit to Spotify's page

// -> address of Spotify's login page
window.klartextLogin = async () => {
  await saved;
  const { clientId } = JSON.parse(files.get("data/spotify.json"));
  const login = { clientId, state: base64url(crypto.getRandomValues(new Uint8Array(16))), verifier: base64url(crypto.getRandomValues(new Uint8Array(48))) };
  localStorage.setItem(LOGIN, JSON.stringify(login));
  return `https://accounts.spotify.com/authorize?${new URLSearchParams({
    client_id: clientId, response_type: "code", redirect_uri: HOME, scope: "user-read-recently-played user-read-currently-playing",
    state: login.state, code_challenge_method: "S256",
    code_challenge: base64url(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(login.verifier))),
  })}`;
};

// -> "" or the kind of error, see the end of app.js
async function finishLogin(query) {
  const login = JSON.parse(localStorage.getItem(LOGIN));
  if (!login || query.get("state") !== login.state) return "state";
  localStorage.removeItem(LOGIN);
  if (query.has("error")) return query.get("error") === "access_denied" ? "access_denied" : "login_failed";
  let answer, data;
  try {
    answer = await webFetch("https://accounts.spotify.com/api/token", {
      method: "POST", signal: AbortSignal.timeout(15000),
      body: new URLSearchParams({ client_id: login.clientId, grant_type: "authorization_code", code: query.get("code") ?? "", redirect_uri: HOME, code_verifier: login.verifier }),
    });
    data = await answer.json();
  } catch {
    return "unreachable";
  }
  if (!answer.ok || !data.access_token) return "login_failed";
  store("data/spotify.json", JSON.stringify({ clientId: login.clientId, tokens: {
    accessToken: data.access_token, refreshToken: data.refresh_token, expiresAt: Date.now() + data.expires_in * 1000,
  } }));
  await saved;
  return "";
}

const goHome = (error) => location.replace(error ? `${HOME}?spotify_error=${error}` : HOME);

// ---------- Start ----------

async function start() {
  await openFiles();
  const query = new URLSearchParams(location.search);
  if (query.has("state")) {
    // iOS may bring the answer to Safari, which knows nothing of the app: then it is carried over by hand.
    if (!inApp && query.has("code") && JSON.parse(localStorage.getItem(LOGIN))?.state !== query.get("state")) showCode();
    else {
      goHome(await finishLogin(query));
      return new Promise(() => {}); // the page is about to load anew
    }
  }
  const app = load("server.js").createApp("data");
  app.start();
  return app;
}
const ready = start();

function showCode() {
  showPage();
  $("carry").hidden = false;
  $("carry-copy").addEventListener("click", async () => {
    await navigator.clipboard.writeText(location.href);
    $("carry-copy").textContent = "Kopiert";
  });
}

document.addEventListener("DOMContentLoaded", () => {
  $("carry-form").addEventListener("submit", async (event) => {
    event.preventDefault();
    const pasted = URL.parse($("carry-link").value.trim());
    if (!pasted?.searchParams.has("state")) return showError("carry-error", "Das ist nicht der Link aus Safari. Kopiere ihn dort noch einmal.");
    goHome(await finishLogin(pasted.searchParams));
  });

  // Safari and the app on the home screen do not share their data, so the app has to be there before the setup.
  if (!inApp && /iPhone|iPad/.test(navigator.userAgent) && !new URLSearchParams(location.search).has("state")) $("install").hidden = false;
  $("install-skip").addEventListener("click", () => { $("install").hidden = true; });

  // The strip with clock and battery takes the colour of the page.
  const paintStrip = () => { document.querySelector("meta[name=theme-color]").content = document.body.classList.contains("is-stage") ? "#0b0c0d" : getComputedStyle(document.documentElement).backgroundColor; };
  const watch = new MutationObserver(paintStrip);
  watch.observe(document.documentElement, { attributes: true, attributeFilter: ["data-style"] });
  watch.observe(document.body, { attributes: true, attributeFilter: ["class"] });
  matchMedia("(prefers-color-scheme: dark)").addEventListener("change", paintStrip);
  paintStrip();

  // Fullscreen: a finger moves the lyrics like the wheel does on the PC.
  let finger = null;
  $("stage").addEventListener("touchstart", (event) => { finger = event.touches[0].clientY; }, { passive: true });
  $("stage").addEventListener("touchmove", (event) => {
    const y = event.touches[0].clientY;
    $("stage").dispatchEvent(new WheelEvent("wheel", { deltaY: finger - y, bubbles: true }));
    finger = y;
  }, { passive: true });

  // The screen stays on while a song is being read along. Fullscreen has a lock of its own.
  let lock = null;
  let asking = false;
  setInterval(async () => {
    const wanted = !document.hidden && openSongPlays();
    if (asking || wanted === !!lock) return;
    if (!wanted) {
      lock.release();
      lock = null;
      return;
    }
    asking = true;
    lock = await navigator.wakeLock?.request("screen").catch(() => null) ?? null;
    lock?.addEventListener("release", () => { lock = null; });
    asking = false;
  }, 3000);
});

// ---------- Tabs and mini player ----------

window.smallCover = (url) => url?.replace("/ab67616d0000b273", "/ab67616d00001e02"); // 640 and 300 pixels wide

const places = { listen: 0, songs: 0 }; // how far each tab is scrolled

function setTab(tab) {
  document.body.dataset.tab = tab;
  if (tab === "listen" && search.value) { // a forgotten search would hide what was heard last
    search.value = "";
    search.dispatchEvent(new Event("input"));
  }
}

function openTab(to) {
  const { tab } = document.body.dataset;
  if (to === "daily") {
    if (location.hash === "#/daily") scrollTo({ top: 0, behavior: "smooth" });
    else location.hash = "#/daily";
  } else if (viewId() !== null) {
    setTab(to);
    homeScroll = places[to];
    location.hash = "#/";
  } else if (to === tab) scrollTo({ top: 0, behavior: "smooth" });
  else {
    places[tab] = scrollY;
    setTab(to);
    scrollTo({ top: places[to], behavior: "instant" });
    if (!reducedMotion.matches) document.querySelector("main").animate([{ opacity: 0, translate: "0 8px" }, {}], { duration: 260, easing: "cubic-bezier(.2, .7, .2, 1)" });
    showPlace();
  }
}

function showPlace() {
  document.body.classList.toggle("is-rematch", isRematch());
  for (const button of $("tabs").children) {
    if (button.dataset.to === (isDaily() ? "daily" : document.body.dataset.tab)) button.setAttribute("aria-current", "page");
    else button.removeAttribute("aria-current");
  }
  showMini();
}

// Mirrors the card of the playing song wherever that card is not on screen.
function showMini() {
  const card = $("now");
  const id = viewId();
  const show = !card.hidden && !isDaily() && id !== now.songId && !(id === null && document.body.dataset.tab === "listen");
  $("mini").hidden = !show;
  document.body.classList.toggle("has-mini", show);
  if (!show) return;
  $("mini").href = card.getAttribute("href");
  setText($("mini-title"), part(card, "title").textContent);
  setText($("mini-line"), $("now-line").textContent || part(card, "artist").textContent);
  setCover($("mini").querySelector("img"), smallCover(part(card, "cover").getAttribute("src")));
  $("mini").style.setProperty("--progress", card.style.getPropertyValue("--progress"));
}

document.addEventListener("DOMContentLoaded", () => {
  $("tabs").addEventListener("click", (event) => { const button = event.target.closest("button"); if (button) openTab(button.dataset.to); });
  $("connect-skip").addEventListener("click", () => openTab("songs"));
  new MutationObserver(showMini).observe($("now"), { attributes: true, childList: true, characterData: true, subtree: true });
  showPlace();

  // A tap beside a dialog closes it, unless it could hold unsaved text.
  for (const id of ["look", "settings"]) $(id).addEventListener("click", (event) => {
    if (event.target === $(id) && event.clientY < $(id).getBoundingClientRect().top) $(id).close();
  });

  // Rings around the focused control help with a keyboard, after a touch they only look like a mistake.
  addEventListener("touchstart", () => document.documentElement.classList.add("is-touch"), { passive: true });
  addEventListener("keydown", (event) => { if (event.key === "Tab") document.documentElement.classList.remove("is-touch"); });
});

// Runs before the listener of app.js, which draws the new view.
addEventListener("hashchange", () => {
  if (shownId === null) places[document.body.dataset.tab] = scrollY;
  showPlace();
});

// Swiping back is an animation of iOS already, a second one on top would flicker.
addEventListener("popstate", (event) => {
  if (!event.hasUAVisualTransition) return;
  document.startViewTransition = undefined;
  setTimeout(() => { delete document.startViewTransition; }, 100);
});

// ---------- Updates ----------

navigator.storage?.persist?.();
if (navigator.serviceWorker) {
  const worker = navigator.serviceWorker;
  let stale = false; // a newer version is ready
  if (worker.controller) worker.addEventListener("controllerchange", () => { stale = true; });
  worker.register("sw.js").catch(console.warn);
  // iOS keeps the app open for days, so coming back is the moment to look for a new version and to change over.
  document.addEventListener("visibilitychange", async () => {
    if (document.hidden) return;
    if (stale && !stage.on && !drafts.size && !document.querySelector("dialog[open]")) return location.reload();
    (await worker.getRegistration())?.update().catch(() => {});
  });
}
})();
