// Cribbage PWA Service Worker — Offline-First App Shell Cache
// Caches all local app assets on install so Solo, Pass & Play, and Partners work 100% offline.

const CACHE_NAME = 'cribbage-pwa-v4';
const APP_ASSETS = [
  './',
  './index.html',
  './styles.css',
  './vendor/qrcode.js',
  './vendor/jsQR.js',
  './qr.js',
  './aeroplane.js',
  './engine.js',
  './ai.js',
  './banter.js',
  './sound.js',
  './board.js',
  './net.js',
  './ui.js',
  './manifest.webmanifest',
  './icons/icon.svg',
  './icons/icon-192.png',
  './icons/icon-512.png'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(APP_ASSETS)).then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) =>
      Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
    ).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;

  const url = new URL(req.url);
  // Let external requests (PeerJS CDN / broker) hit the network directly
  if (url.origin !== self.location.origin) {
    return;
  }

  // Strip query string (?room=XXXX) for navigation requests so cached index.html serves offline
  if (req.mode === 'navigate') {
    event.respondWith(
      caches.match('./index.html').then((cached) => cached || fetch(req))
    );
    return;
  }

  event.respondWith(
    caches.match(req).then((cached) => {
      if (cached) return cached;
      return fetch(req).then((resp) => {
        if (resp && resp.status === 200 && resp.type === 'basic') {
          const clone = resp.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(req, clone));
        }
        return resp;
      });
    })
  );
});
