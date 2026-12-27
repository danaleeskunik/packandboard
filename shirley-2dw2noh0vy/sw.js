// Pack & Board service worker: installable, works WITHOUT a connection (offline stage, 2026-11-08), plus push (appended below by add_offline.py).
//
// What is kept on the phone, per trip folder (the scope of this worker):
//   - the app page itself: network first (a fix of ours reaches people), the saved copy when there is no connection or the network is slower than 4 s
//   - fonts and /assets/ images: stale-while-revalidate
//   - the trip's data from Supabase (GET only): the saved checklist state, the document list, documents the traveller already opened (up to 8 MB each), messages
// Never cached: anything that is written (POST/PATCH/DELETE), maps, weather, exchange rates, translation (those need a connection; the app says so).
// Update: bump VERSION to drop every old copy; a changed sw.js installs itself and takes over at once.
var VERSION = 'v2';   // v2 (19.12): nested apps (/t/v2/, /t/es-en/) are left to their own worker
var SCOPE = self.registration.scope;                                     // https://packandboard.com/<folder>/
var NESTED = /^(v2|es-en)\//;                                            // sub-apps under it with their own sw.js (qa 19.12)
var PREFIX = 'pab-off:' + new URL(SCOPE).pathname + ':';                 // one set of caches per trip folder, so one folder never deletes another's
var PAGES = PREFIX + VERSION + ':pages', STATIC = PREFIX + VERSION + ':static', DATA = PREFIX + VERSION + ':data';
var DB_HOST = 'ampynsmwdhouzfyyktfc.supabase.co';
var MAX_DOC = 15 * 1024 * 1024;   // the trip-docs bucket limit (Dana 17.12: documents up to 15 MB)

self.addEventListener('install', function (e) {
  e.waitUntil(
    caches.open(PAGES).then(function (c) { return c.add(new Request(SCOPE, { cache: 'reload' })).catch(function () {}); })
      .then(function () { return self.skipWaiting(); }));
});
self.addEventListener('activate', function (e) {
  e.waitUntil(
    caches.keys().then(function (keys) {
      return Promise.all(keys.filter(function (k) { return k.indexOf(PREFIX) === 0 && k.indexOf(PREFIX + VERSION + ':') !== 0; }).map(function (k) { return caches.delete(k); }));
    }).then(dropUnkeyed).then(function () { return self.clients.claim(); }));
});

/* an answer that depends on who asks (the guide's token, a traveller's key, x-pab-asker) is saved PER ASKER (2026-12-15, e2e same_phone):
   it was saved by address only, so on a phone shared by the guide and a traveller, the traveller's link got the guide's data and
   private chats from the saved copy when offline or slow. The key now carries a short hash of the asking headers. */
function whoKey(req) {
  var s = '', h = req.headers;
  try { h.forEach(function (v, k) { if (k === 'authorization' || k.indexOf('x-pab-') === 0) s += k + '=' + v + ';'; }); } catch (e) {}
  if (!s) return req.url;
  var x = 2166136261; for (var i = 0; i < s.length; i++) { x ^= s.charCodeAt(i); x = Math.imul(x, 16777619) >>> 0; }
  return req.url + (req.url.indexOf('?') > -1 ? '&' : '?') + '__who=' + x.toString(36);
}
/* saved before whoKey: answers kept by address only. Dropped once, so no old shared copy can still be served */
function dropUnkeyed() {
  return caches.open(DATA).then(function (c) { return c.keys().then(function (rs) { return Promise.all(rs.filter(function (r) {
    if (/\/v1\/public\/trips\/[^/]+\/tickets?(\/|$)/.test(new URL(r.url).pathname)) return false;   /* the page's own saved tickets (one entry per ticket, ?k=): kept */
    return r.url.indexOf('__who=') < 0 && (r.url.indexOf('/v1/public/trips/') > -1 || (r.url.indexOf(DB_HOST) > -1 && r.url.indexOf('/rest/') > -1));
  }).map(function (r) { return c.delete(r); })); }); }).catch(function () {});
}

function timeout(ms) { return new Promise(function (_, rej) { setTimeout(function () { rej(new Error('timeout')); }, ms); }); }
function sizeOk(res, max) { var n = +res.headers.get('content-length') || 0; return !max || n <= max; }

/** network first; falls back to the saved copy when offline or slower than `ms`; the network answer keeps refreshing the saved copy */
function networkFirst(req, cacheName, key, ms, max, ignoreSearch) {
  var net = fetch(req).then(function (res) {
    if (res && res.ok && sizeOk(res, max)) { var copy = res.clone(); caches.open(cacheName).then(function (c) { return c.put(key, copy); }).catch(function () {}); }
    return res;
  });
  var saved = caches.open(cacheName).then(function (c) { return c.match(key, { ignoreSearch: !!ignoreSearch }); });
  return Promise.race([net, timeout(ms)]).catch(function () { return saved.then(function (hit) { return hit || net; }); });
}
function staleWhileRevalidate(req) {
  return caches.open(STATIC).then(function (c) {
    return c.match(req).then(function (hit) {
      var net = fetch(req).then(function (res) { if (res && (res.ok || res.type === 'opaque')) c.put(req, res.clone()).catch(function () {}); return res; })
        .catch(function () { return hit || Response.error(); });
      return hit || net;
    });
  });
}

/** cache first: the saved copy when there is one, else the network (and keep it) */
function cacheFirst(req, cacheName) {
  return caches.open(cacheName).then(function (c) {
    return c.match(req, { ignoreSearch: true }).then(function (hit) {
      return hit || fetch(req).then(function (res) { if (res && res.ok) c.put(req, res.clone()).catch(function () {}); return res; });
    });
  });
}

/** "Save for the trip" asks for a fresh copy of the page */
self.addEventListener('message', function (e) {
  if (e.data && e.data.type === 'save-page') e.waitUntil(caches.open(PAGES).then(function (c) { return c.add(new Request(SCOPE, { cache: 'reload' })); }).catch(function () {}));
});

self.addEventListener('fetch', function (e) {
  var req = e.request;
  if (req.method !== 'GET') return;
  var url = new URL(req.url);
  // a folder under this one with its own app and worker (/t/ holds /t/v2/ and /t/es-en/, /t/v2/ holds /t/v2/es-en/): never ours (qa 19.12)
  if (url.origin === location.origin && url.href.indexOf(SCOPE) === 0 && NESTED.test(url.pathname.slice(new URL(SCOPE).pathname.length))) return;
  if (req.mode === 'navigate' && url.origin === location.origin && url.href.indexOf(SCOPE) === 0) { e.respondWith(networkFirst(req, PAGES, SCOPE, 4000, 0, true)); return; }
  // a walking tour's recordings (scripts/add_tour_audio.py): the list is network first; a recording, once played, stays on the phone (cache first).
  // Only <folder>/audio.json and <folder>/audio/ match, so no other trip is touched. The files are encrypted; the page decrypts them.
  if (url.origin === location.origin && url.href.indexOf(SCOPE) === 0) {
    var rest = url.pathname.slice(new URL(SCOPE).pathname.length);
    if (rest === 'audio.json') { e.respondWith(networkFirst(req, DATA, SCOPE + 'audio.json', 4000, 0, true)); return; }
    if (rest.indexOf('audio/') === 0) { e.respondWith(cacheFirst(req, DATA)); return; }
  }
  // personal tickets (2026-12-11) are never cached here: the answer depends on headers (the guide's token, the ticket's secret), not only on
  // the URL. The trip page keeps a saved ticket itself, one cache entry per ticket.
  if (/^\/v1\/public\/trips\/[^/]+\/tickets?(\/|$)/.test(url.pathname)) return;
  if (url.pathname.indexOf('/v1/public/trips/') === 0) { e.respondWith(networkFirst(req, DATA, whoKey(req), 4000, MAX_DOC)); return; }   // a trip made through the API: the last copy opens without a connection
  if (url.hostname === DB_HOST) { e.respondWith(networkFirst(req, DATA, url.pathname.indexOf('/rest/') === 0 ? whoKey(req) : req.url, 4000, MAX_DOC)); return; }   // documents in storage stay by address: the page checks them with caches.match(url)
  if (url.hostname === 'fonts.googleapis.com' || url.hostname === 'fonts.gstatic.com' || (url.origin === location.origin && url.pathname.indexOf('/assets/') === 0)) { e.respondWith(staleWhileRevalidate(req)); return; }
});

// pab-push
var PUSH_API = 'https://pab-push.dana-lees.workers.dev';
/* API trips (/t/, 2026-12-12): the message says its own direction and language (m.dir, m.lang), carries ?open=<screen>&tid=<trip id>,
   and the phone shows a number on the app icon (setAppBadge). The page keeps its own address (with the key after #) in the cache
   'pab-t-link' under /__pab_t/<tid>, so a tap opens the trip itself; the key never travels in the notification. Regular trips: as before. */
self.addEventListener('push', function(e){
  e.waitUntil((async function(){
    var title = 'עדכון על הטיול', body = 'נפתח עדכון חדש באפליקציה.', url = './', dir = 'rtl', lang = 'he';
    try{
      var sub = await self.registration.pushManager.getSubscription();
      if(sub){
        var r = await fetch(PUSH_API + '/msg', {method:'POST', headers:{'content-type':'application/json'}, body: JSON.stringify({endpoint: sub.endpoint})});
        if(r.ok){ var m = await r.json(); title = m.title || title; body = m.body || body; if(m.url) url = m.url; if(m.dir === 'ltr') dir = 'ltr'; if(m.lang) lang = m.lang; }
      }
    }catch(err){}
    if(/[?&]tid=/.test(url)){ try{ var n = (await self.registration.getNotifications()).length + 1; if(self.navigator.setAppBadge) await self.navigator.setAppBadge(n); }catch(err){} }
    await self.registration.showNotification(title, {body: body, icon: '/assets/icon-192.png', badge: '/assets/icon-192.png', dir: dir, lang: lang, data: {url: url}});
  })());
});
self.addEventListener('notificationclick', function(e){
  e.notification.close();
  var raw = (e.notification.data && e.notification.data.url) || './';
  e.waitUntil((async function(){
    var target = new URL(raw, self.registration.scope), tid = target.searchParams.get('tid'), open = target.searchParams.get('open');
    if(tid){
      var list = await self.clients.matchAll({type:'window', includeUncontrolled:true});
      for(var i=0;i<list.length;i++){ if(list[i].url.indexOf(self.registration.scope)===0 && (list[i].url.indexOf(tid)>-1 || !/\/t\/(es-en\/)?$/.test(self.registration.scope)) && 'focus' in list[i]){ list[i].postMessage({pabOpen: open, c: target.searchParams.get('c') || ''}); return list[i].focus(); } }
      try{ var c = await caches.open('pab-t-link'), r = await c.match('/__pab_t/' + tid); if(r){ var saved = new URL(await r.text(), self.registration.scope);
        saved.searchParams.set('open', open || 'home'); if(target.searchParams.get('c')) saved.searchParams.set('c', target.searchParams.get('c')); return self.clients.openWindow(saved.href); } }catch(err){}
      return self.clients.openWindow(self.registration.scope);
    }
    var all = await self.clients.matchAll({type:'window', includeUncontrolled:true});
    for(var j=0;j<all.length;j++){ if(all[j].url.indexOf(self.registration.scope)===0 && 'focus' in all[j]) return all[j].focus(); }
    return self.clients.openWindow(target.href);
  })());
});
