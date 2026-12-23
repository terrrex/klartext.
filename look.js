"use strict";
// Look: style, accent, cover colours and font. Runs before the first paint, so a saved style never flashes in late.

const STYLES = [["system", "System"], ["light", "Hell"], ["dark", "Dunkel"], ["paper", "Papier"], ["midnight", "Mitternacht"], ["forest", "Wald"]];
const ACCENTS = [["#ffd600", "Gelb"], ["#ff8a3d", "Orange"], ["#ff6f91", "Rosa"], ["#a78bfa", "Violett"], ["#5aa9ff", "Blau"], ["#2ec4b6", "Türkis"], ["#6cc551", "Grün"]];
// All of them come with Windows, so they work offline. The style sheet has the families.
const FONTS = [["standard", "Standard"], ["clear", "Klar"], ["book", "Buch"], ["type", "Schreibmaschine"], ["soft", "Weich"], ["poster", "Plakat"]];

// Saved values may be missing, old or broken. accent: "auto" or a hex colour.
function readLook(text) {
  let saved = null;
  try { saved = JSON.parse(text); } catch { /* defaults below */ }
  return {
    style: STYLES.some(([id]) => id === saved?.style) ? saved.style : "system",
    accent: /^#[0-9a-f]{6}$/i.test(saved?.accent) ? saved.accent : "auto",
    cover: saved?.cover === true,
    font: FONTS.some(([id]) => id === saved?.font) ? saved.font : "standard",
  };
}

// The three most prominent colours in RGBA pixels, the strongest first. Colourful areas count more than grey ones.
function coverPalette(data) {
  const buckets = new Map();
  for (let i = 0; i < data.length; i += 4) {
    const [r, g, b] = [data[i], data[i + 1], data[i + 2]];
    const key = (r >> 5) << 6 | (g >> 5) << 3 | b >> 5;
    const bucket = buckets.get(key) ?? { count: 0, sum: [0, 0, 0] };
    bucket.count++;
    [r, g, b].forEach((value, channel) => { bucket.sum[channel] += value; });
    buckets.set(key, bucket);
  }
  const colours = [...buckets.values()].map(({ count, sum }) => {
    const rgb = sum.map((value) => Math.round(value / count));
    return { rgb, score: count * ((Math.max(...rgb) - Math.min(...rgb)) / 255 + .04) };
  }).sort((a, b) => b.score - a.score);
  const picks = [];
  for (const { rgb } of colours) {
    if (picks.length < 3 && picks.every((pick) => Math.hypot(...pick.map((value, i) => value - rgb[i])) > 60)) picks.push(rgb);
  }
  while (picks.length && picks.length < 3) picks.push(picks[0]);
  return picks;
}

if (typeof module !== "undefined") module.exports = { readLook, coverPalette, FONTS };
else {
  const { style, font } = readLook(localStorage.getItem("textblatt-look"));
  Object.assign(document.documentElement.dataset, { style, font });
}
