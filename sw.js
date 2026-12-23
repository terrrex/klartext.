"use strict";
// Keeps the program on the phone, so it opens at once and without a network. Every build has a name of its own.
const CACHE = "klartext-42bf39281d44";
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
addEventListener("fetch", (event) => {
  if (event.request.method !== "GET" || !event.request.url.startsWith(registration.scope)) return;
  event.respondWith(caches.open(CACHE).then((cache) => cache.match(event.request, { ignoreSearch: true })).then((hit) => hit ?? fetch(event.request)));
});
