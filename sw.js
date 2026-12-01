/**
 * Elite SACCO Mbarara — service worker
 *
 * Purpose: make the app installable and let the app SHELL (page, scripts, fonts, icons) load fast and
 * open without a connection.
 *
 * What it deliberately does NOT do:
 *   - It never touches /api/* requests: member, loan, savings and user data are never cached and never
 *     queued on the device. Signing in needs the server, so the app needs a connection to work with data.
 *   - It stores no passwords or personal data of any kind.
 *
 * Old versions of this worker cached the full application state (including data that used to contain
 * passwords) in Cache Storage and IndexedDB. The activate step below deletes all of it.
 */
'use strict';

const VERSION = 'v2.0.0'; // bump to force clients to refresh the shell
const SHELL_CACHE = 'esacco-shell-' + VERSION;

const SHELL_REQUIRED = ['/'];
const SHELL_OPTIONAL = [
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
  '/vendor/fonts.css',
  '/vendor/fonts/manrope-latin-400-normal.woff2',
  '/vendor/fonts/manrope-latin-500-normal.woff2',
  '/vendor/fonts/manrope-latin-600-normal.woff2',
  '/vendor/fonts/manrope-latin-700-normal.woff2',
  '/vendor/fonts/manrope-latin-800-normal.woff2',
  '/vendor/xlsx.full.min.js',
  '/vendor/jspdf.umd.min.js',
  '/vendor/jspdf.plugin.autotable.min.js',
  '/vendor/pdf.min.js',
  '/vendor/pdf.worker.min.js',
];
const NAV_TIMEOUT_MS = 3000;

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      await shell.addAll(SHELL_REQUIRED.map((u) => new Request(u, { cache: 'reload' })));
      await Promise.all(SHELL_OPTIONAL.map((u) => shell.add(new Request(u, { cache: 'reload' })).catch(() => {})));
      await self.skipWaiting(); // take over quickly so that data cached by older versions is purged
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      // delete every cache from older versions, including the old data cache "esacco-api"
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n !== SHELL_CACHE).map((n) => caches.delete(n)));
      // delete the old offline write queue
      await new Promise((resolve) => {
        try {
          const r = indexedDB.deleteDatabase('esacco-sw');
          r.onsuccess = r.onerror = r.onblocked = () => resolve();
        } catch (e) { resolve(); }
      });
      await self.clients.claim();
    })()
  );
});

self.addEventListener('message', (event) => {
  const d = event.data || {};
  if (d.type === 'SKIP_WAITING') self.skipWaiting();
});

const withTimeout = (promise, ms) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then((v) => { clearTimeout(t); resolve(v); }, (e) => { clearTimeout(t); reject(e); });
  });

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return; // other sites are never handled here
  if (url.pathname.startsWith('/api/') || url.pathname === '/healthz' || url.pathname === '/sw.js') return; // data always goes straight to the server

  if (req.mode === 'navigate' || url.pathname === '/' || url.pathname === '/index.html') {
    return event.respondWith(navigate(req));
  }
  if (url.pathname.startsWith('/vendor/') || url.pathname.startsWith('/icons/') || url.pathname === '/manifest.webmanifest') {
    return event.respondWith(cacheFirst(req));
  }
});

async function navigate(req) {
  const shell = await caches.open(SHELL_CACHE);
  try {
    const res = await withTimeout(fetch(req), NAV_TIMEOUT_MS);
    if (res && res.ok) {
      shell.put('/', res.clone()).catch(() => {});
      return res;
    }
    throw new Error('bad status');
  } catch (e) {
    const cached = await shell.match('/');
    if (cached) return cached;
    return new Response(
      '<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Offline</title><body style="font:16px system-ui;padding:2rem"><h1>You are offline</h1><p>Connect to the internet and reload to open Elite SACCO.</p>',
      { status: 503, headers: { 'Content-Type': 'text/html; charset=utf-8' } }
    );
  }
}

async function cacheFirst(req) {
  const cache = await caches.open(SHELL_CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && res.ok) cache.put(req, res.clone()).catch(() => {});
    return res;
  } catch (e) {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}
