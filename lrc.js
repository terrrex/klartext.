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
