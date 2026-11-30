/**
 * Elite SACCO Mbarara — service worker
 *
 * Strategy
 *  - App shell ("/")            network-first (3s timeout) → cached copy. Updates arrive when online,
 *                               the app still opens offline.
 *  - CDN libs / Google Fonts    precached at install (best effort), then cache-first.
 *  - Icons / manifest           precached, cache-first.
 *  - GET  /api/state            network-first → last cached copy when offline.
 *  - PUT/POST /api/state        (also the sendBeacon on page close) goes to the server. If the server cannot
 *                               be reached the newest state is queued in IndexedDB, mirrored into the
 *                               cache (so a reload offline shows it) and answered 202 so the app does not
 *                               show its "server storage unavailable" banner. The queue is replayed on
 *                               Background Sync, when the page reports it is online, and before the next
 *                               GET /api/state. The state is one document, so only the latest is kept
 *                               (last write wins).
 *  - GET  /api/data             network-first → cached copy.
 *  - POST /api/save, /healthz   network only (clean JSON 503 when offline).
 *
 * Messages (from the page):
 *   {type:'SKIP_WAITING'}  activate a waiting update
 *   {type:'FLUSH'}         try to send queued changes now (call from window 'online')
 *   {type:'STATUS'}        replies on the sent MessageChannel port with {pending, version}
 *   {type:'CLEAR'}         wipe caches + queue (call on logout on shared devices)
 *
 * SECURITY: the app state contains user passwords and member data. This worker stores that state
 * on the device (Cache Storage + IndexedDB) so the app works offline. Use it on trusted devices and
 * send {type:'CLEAR'} on logout if devices are shared.
 */
'use strict';

const VERSION = 'v1.0.0';                       // bump to force clients to refresh the shell
const SHELL_CACHE = 'esacco-shell-' + VERSION;
const RUNTIME_CACHE = 'esacco-runtime-' + VERSION;
const API_CACHE = 'esacco-api';                 // NOT versioned: holds the last known state across updates
const KEEP = [SHELL_CACHE, RUNTIME_CACHE, API_CACHE];

const STATE_URL = '/api/state';
const NAV_TIMEOUT_MS = 3000;
const API_TIMEOUT_MS = 8000;
const SYNC_TAG = 'esacco-sync-state';

// Same-origin files that must exist for the app to open offline.
const SHELL_REQUIRED = ['/'];
// Nice to have; a missing one must not break installation.
const SHELL_OPTIONAL = [
  '/manifest.webmanifest',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-maskable-512.png',
  '/icons/apple-touch-icon.png',
];
// Cross-origin libraries index.html loads (fetched with CORS so pdf.js' own fetch() can reuse them).
const CDN_OPTIONAL = [
  'https://cdnjs.cloudflare.com/ajax/libs/xlsx/0.18.5/xlsx.full.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf/2.5.1/jspdf.umd.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/jspdf-autotable/3.8.2/jspdf.plugin.autotable.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.min.js',
  'https://cdnjs.cloudflare.com/ajax/libs/pdf.js/3.11.174/pdf.worker.min.js',
  'https://fonts.googleapis.com/css2?family=Manrope:wght@400;500;600;700;800&display=swap',
];
const RUNTIME_HOSTS = ['cdnjs.cloudflare.com', 'fonts.googleapis.com', 'fonts.gstatic.com'];

/* ---------------- tiny IndexedDB helper (queue of unsent state) ---------------- */
const DB_NAME = 'esacco-sw';
const STORE = 'queue';
const idb = () =>
  new Promise((resolve, reject) => {
    const r = indexedDB.open(DB_NAME, 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE);
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
const idbDo = async (mode, fn) => {
  const db = await idb();
  try {
    return await new Promise((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const req = fn(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(req && req.result);
      tx.onerror = tx.onabort = () => reject(tx.error);
    });
  } finally {
    db.close();
  }
};
const getPending = () => idbDo('readonly', (s) => s.get('pending')).catch(() => undefined);
const setPending = (v) => idbDo('readwrite', (s) => s.put(v, 'pending'));
const clearPending = () => idbDo('readwrite', (s) => s.delete('pending'));

/* ---------------- helpers ---------------- */
const jsonResponse = (obj, status) =>
  new Response(JSON.stringify(obj), {
    status,
    headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
  });

const withTimeout = (promise, ms) =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms);
    promise.then(
      (v) => { clearTimeout(t); resolve(v); },
      (e) => { clearTimeout(t); reject(e); }
    );
  });

const putQuiet = async (cacheName, req, res) => {
  try {
    const c = await caches.open(cacheName);
    await c.put(req, res);
  } catch (e) { /* quota or opaque-response problems must never break a request */ }
};

const notifyClients = async (msg) => {
  const all = await self.clients.matchAll({ includeUncontrolled: true, type: 'window' });
  all.forEach((c) => c.postMessage(msg));
};

/* ---------------- queued-write replay ---------------- */
let flushing = null;
const flushPending = () => {
  if (flushing) return flushing;
  flushing = (async () => {
    const p = await getPending();
    if (!p) return { sent: false, pending: false };
    let res;
    try {
      res = await withTimeout(
        fetch(STATE_URL, {
          method: 'PUT',
          headers: { 'Content-Type': 'application/json' },
          body: p.body,
          cache: 'no-store',
        }),
        API_TIMEOUT_MS * 2
      );
    } catch (e) {
      return { sent: false, pending: true };           // still offline
    }
    if (res.ok || res.status === 400 || res.status === 413) {
      // 400/413 can never succeed on retry, so drop instead of looping forever.
      // Only delete if no newer write replaced it while we were sending.
      const now = await getPending();
      if (now && now.id === p.id) await clearPending();
      const stillPending = !!(await getPending());
      if (res.ok) notifyClients({ type: 'SYNCED', pending: stillPending });
      else notifyClients({ type: 'SYNC_REJECTED', status: res.status });
      return { sent: res.ok, pending: stillPending };
    }
    return { sent: false, pending: true };             // 5xx: try again later
  })().finally(() => { flushing = null; });
  return flushing;
};

const registerSync = async () => {
  try {
    if (self.registration.sync) await self.registration.sync.register(SYNC_TAG);
  } catch (e) { /* unsupported (Safari/Firefox): window 'online' + next request will flush */ }
};

/* ---------------- install / activate ---------------- */
self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const shell = await caches.open(SHELL_CACHE);
      // required: fail the install if the app itself cannot be cached
      await shell.addAll(SHELL_REQUIRED.map((u) => new Request(u, { cache: 'reload' })));
      // optional: never block install on these
      await Promise.all([
        ...SHELL_OPTIONAL.map((u) => shell.add(new Request(u, { cache: 'reload' })).catch(() => {})),
        ...CDN_OPTIONAL.map((u) =>
          caches.open(RUNTIME_CACHE).then((c) => c.add(new Request(u, { mode: 'cors', credentials: 'omit' }))).catch(() => {})
        ),
      ]);
    })()
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      if (self.registration.navigationPreload) {
        try { await self.registration.navigationPreload.enable(); } catch (e) {}
      }
      const names = await caches.keys();
      await Promise.all(names.filter((n) => n.startsWith('esacco-') && !KEEP.includes(n)).map((n) => caches.delete(n)));
      await self.clients.claim();
      flushPending().catch(() => {});
    })()
  );
});

self.addEventListener('sync', (event) => {
  if (event.tag === SYNC_TAG) {
    event.waitUntil(
      flushPending().then((r) => {
        if (r.pending) throw new Error('retry');       // tells the browser to retry the sync later
      })
    );
  }
});

self.addEventListener('message', (event) => {
  const d = event.data || {};
  if (d.type === 'SKIP_WAITING') self.skipWaiting();
  else if (d.type === 'FLUSH') event.waitUntil(flushPending());
  else if (d.type === 'STATUS') {
    event.waitUntil(
      getPending().then((p) => event.ports[0] && event.ports[0].postMessage({ pending: !!p, version: VERSION }))
    );
  } else if (d.type === 'CLEAR') {
    event.waitUntil(
      Promise.all([caches.keys().then((ns) => Promise.all(ns.filter((n) => n.startsWith('esacco-')).map((n) => caches.delete(n)))), clearPending().catch(() => {})])
    );
  }
});

/* ---------------- fetch routing ---------------- */
self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);

  // ---- same origin ----
  if (url.origin === self.location.origin) {
    if (url.pathname === STATE_URL) {
      if (req.method === 'GET') return event.respondWith(getState(req, event));
      if (req.method === 'PUT' || req.method === 'POST') return event.respondWith(writeState(req, event));
      return; // anything else (405 from the server) passes through
    }
    if (url.pathname === '/api/data' && req.method === 'GET') return event.respondWith(networkFirstApi(req));
    if (url.pathname === '/api/save' || url.pathname === '/healthz') {
      return event.respondWith(
        fetch(req).catch(() => jsonResponse({ error: 'Offline: this action needs the server' }, 503))
      );
    }
    if (req.method !== 'GET') return;

    if (req.mode === 'navigate') return event.respondWith(navigate(req, event));
    if (url.pathname === '/sw.js') return; // always let the browser check for updates itself
    if (url.pathname === '/index.html') return event.respondWith(navigate(req, event));
    return event.respondWith(cacheFirst(req, SHELL_CACHE));
  }

  // ---- cross-origin libraries and fonts ----
  if (req.method === 'GET' && RUNTIME_HOSTS.includes(url.hostname)) {
    return event.respondWith(url.hostname === 'fonts.googleapis.com' ? staleWhileRevalidate(req) : cacheFirst(req, RUNTIME_CACHE));
  }
});

/* ---------------- strategies ---------------- */
async function navigate(req, event) {
  const shell = await caches.open(SHELL_CACHE);
  try {
    const preload = event.preloadResponse ? await event.preloadResponse : undefined;
    const res = preload || (await withTimeout(fetch(req), NAV_TIMEOUT_MS));
    if (res && res.ok) {
      event.waitUntil(shell.put('/', res.clone()));
      return res;
    }
    throw new Error('bad status');
  } catch (e) {
    const cached = await shell.match('/');
    if (cached) return cached;
    return new Response('<!doctype html><meta charset=utf-8><meta name=viewport content="width=device-width,initial-scale=1"><title>Offline</title><body style="font:16px system-ui;padding:2rem"><h1>You are offline</h1><p>Elite SACCO has not been opened on this device yet, so there is nothing saved to show. Connect once and reload.</p>', {
      status: 503,
      headers: { 'Content-Type': 'text/html; charset=utf-8' },
    });
  }
}

async function cacheFirst(req, cacheName) {
  const cache = await caches.open(cacheName);
  const hit = await cache.match(req);
  if (hit) return hit;
  try {
    const res = await fetch(req);
    if (res && (res.ok || res.type === 'opaque')) putQuiet(cacheName, req, res.clone());
    return res;
  } catch (e) {
    return new Response('', { status: 504, statusText: 'Offline' });
  }
}

async function staleWhileRevalidate(req) {
  const cache = await caches.open(RUNTIME_CACHE);
  const hit = await cache.match(req);
  const refresh = fetch(req)
    .then((res) => { if (res && res.ok) putQuiet(RUNTIME_CACHE, req, res.clone()); return res; })
    .catch(() => null);
  if (hit) { refresh.catch(() => {}); return hit; }
  return (await refresh) || new Response('', { status: 504, statusText: 'Offline' });
}

async function networkFirstApi(req) {
  try {
    const res = await withTimeout(fetch(req), API_TIMEOUT_MS);
    if (res.ok) putQuiet(API_CACHE, req, res.clone());
    return res;
  } catch (e) {
    const cached = await (await caches.open(API_CACHE)).match(req);
    if (cached) {
      const h = new Headers(cached.headers);
      h.set('X-From-Cache', '1');
      return new Response(cached.body, { status: cached.status, headers: h });
    }
    return jsonResponse({ error: 'Offline and no saved copy of this data' }, 503);
  }
}

// GET /api/state — push any queued offline edits first so the server copy is current, then read.
async function getState(req, event) {
  await flushPending().catch(() => {});
  const cache = await caches.open(API_CACHE);
  try {
    const res = await withTimeout(fetch(req), API_TIMEOUT_MS);
    if (res.status === 200) {
      // If an edit is still queued (flush failed), the local copy is newer than the server's: serve that.
      if (await getPending()) {
        const local = await cache.match(STATE_URL);
        if (local) return local;
      }
      event.waitUntil(cache.put(STATE_URL, res.clone()));
    } else if (res.status === 204) {
      const local = await cache.match(STATE_URL); // server empty but we hold a copy only if queued
      if (local && (await getPending())) return local;
    }
    return res;
  } catch (e) {
    const local = await cache.match(STATE_URL);
    if (local) return local;
    return new Response('Offline and no saved data on this device yet', { status: 503, headers: { 'Content-Type': 'text/plain' } });
  }
}

// PUT/POST /api/state — try the server, otherwise queue.
async function writeState(req, event) {
  let body;
  try {
    body = await req.clone().text();
  } catch (e) {
    return fetch(req);
  }

  const queue = async () => {
    const id = Date.now() + '-' + Math.random().toString(36).slice(2);
    await setPending({ id, body, at: new Date().toISOString() });
    // mirror into the cache so an offline reload shows this edit
    await putQuiet(
      API_CACHE,
      STATE_URL,
      new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } })
    );
    await registerSync();
    notifyClients({ type: 'QUEUED' });
    return new Response(null, { status: 202, statusText: 'Queued offline', headers: { 'X-SW-Queued': '1' } });
  };

  // A newer write supersedes anything already queued; if something is queued, keep ordering by queueing too.
  const existing = await getPending();
  if (existing) {
    const q = await queue();
    event.waitUntil(flushPending());
    return q;
  }

  try {
    const res = await withTimeout(fetch(req), API_TIMEOUT_MS);
    if (res.ok) {
      event.waitUntil(
        putQuiet(API_CACHE, STATE_URL, new Response(body, { status: 200, headers: { 'Content-Type': 'application/json; charset=utf-8' } }))
      );
      return res;
    }
    if (res.status >= 500) return queue();   // server trouble: keep the edit, retry later
    return res;                              // 4xx: genuine rejection, let the app see it
  } catch (e) {
    return queue();                          // offline / timeout
  }
}
