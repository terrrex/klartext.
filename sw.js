"use strict";
// Keeps the program on the phone, so it opens at once and without a network. Every build has a name of its own.
const CACHE = "klartext-e884601ef997";
const FILES = ["./", "style.css", "look.js", "lrc.js", "stage.js", "daily.js", "app.js", "icon.svg", "iphone.js", "manifest.webmanifest", "icon-180.png", "icon-512.png"];

addEventListener("install", (event) => {
  skipWaiting();
  event.waitUntil(caches.open(CACHE).then((cache) => cache.addAll(FILES.map((file) => new Request(file, { cache: "reload" })))));
});
addEventListener("activate", (event) => {
  event.waitUntil((async () => {
    // The address may be shared with other pages of the same account: only Klartext's own caches go.
    for (const name of await caches.keys()) if (name.startsWith("klartext-") && name !== CACHE) await caches.delete(name);
    await clients.claim();
  })());
});
// Covers stay on the phone too: lists stand at once, also without a network.
const COVERS = "covers-of-klartext";
async function cover(url) {
  const cache = await caches.open(COVERS);
  const hit = await cache.match(url, { ignoreVary: true });
  if (hit) return hit;
  const answer = await fetch(url, { mode: "cors", credentials: "omit" });
  if (answer.ok) {
    const copy = answer.clone();
    cache.put(url, copy).then(async () => {
      const kept = await cache.keys();
      if (kept.length > 600) await Promise.all(kept.slice(0, 100).map((old) => cache.delete(old)));
    }).catch(() => {}); // a full disk must not cost the picture
  }
  return answer;
}

addEventListener("fetch", (event) => {
  if (event.request.url.startsWith("https://i.scdn.co/image/")) return event.respondWith(cover(event.request.url));
  if (event.request.method !== "GET" || !event.request.url.startsWith(registration.scope)) return;
  event.respondWith(caches.open(CACHE).then((cache) => cache.match(event.request, { ignoreSearch: true })).then((hit) => hit ?? fetch(event.request)));
});
