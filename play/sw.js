/* The helper for this folder. Everything here is stored scrambled. The key (from the link, kept on this device by
   index.html) opens each file for the page as the page asks for it. Nothing is sent anywhere.
   - No key or no stored copy yet: every request goes to the network, so the unlock page (index.html) shows.
   - Files the copy lists are answered from this device (fetched once if missing), so it works without internet.
   - When a page opens, it looks for a newer copy (at most once a minute), stores all of it, and uses it from the
     next page opened. */
"use strict";
var HERE = new URL("./", self.location.href);
var STORE = "lock " + HERE.pathname;
var KEEP = new URL("__lock/key", HERE).href;
var enc = new TextEncoder(), dec = new TextDecoder();
var state = null;      /* promise of { K, mname, M } or null */
var next = null;       /* a newer copy, fully stored, for the next page opened */
var checked = 0;

self.addEventListener("install", function () { self.skipWaiting(); });
self.addEventListener("activate", function (e) { e.waitUntil(self.clients.claim()); });

function hex(u) { var s = ""; for (var i = 0; i < u.length; i++) s += (u[i] < 16 ? "0" : "") + u[i].toString(16); return s; }
function blob(name) { return new URL("d/" + name + ".bin", HERE).href; }
function same(a, b) { if (a.length !== b.length) return false; for (var i = 0; i < a.length; i++) if (a[i] !== b[i]) return false; return true; }
async function sha(s) { return new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s))); }
async function keys(code) {
  return {
    aes: await crypto.subtle.importKey("raw", await sha("enc|" + code), { name: "AES-CBC" }, false, ["decrypt"]),
    mac: await crypto.subtle.importKey("raw", await sha("mac|" + code), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"])
  };
}
async function nameOf(K, s) { return hex(new Uint8Array(await crypto.subtle.sign("HMAC", K.mac, enc.encode("name|" + s))).subarray(0, 10)); }
async function unlock(K, u) {
  var n = u.length;
  if (n < 64 || !(await crypto.subtle.verify("HMAC", K.mac, u.subarray(n - 32), u.subarray(0, n - 32)))) throw new Error("bad");
  return crypto.subtle.decrypt({ name: "AES-CBC", iv: u.subarray(0, 16) }, K.aes, u.subarray(16, n - 32));
}

async function load() {
  var cache = await caches.open(STORE);
  var k = await cache.match(KEEP);
  if (!k) return null;
  var K = await keys((await k.text()).trim()), mname = await nameOf(K, "manifest");
  var m = await cache.match(blob(mname));
  if (!m) return null;
  return { K: K, mname: mname, M: JSON.parse(dec.decode(await unlock(K, new Uint8Array(await m.arrayBuffer())))) };
}
function current() {
  if (!state) {
    var p = state = load().catch(function () { return null; });
    p.then(function (s) { if (!s && state === p) state = null; });     /* try again next time */
  }
  return state;
}

async function open(s, f) {
  var cache = await caches.open(STORE), url = blob(f.b);
  var r = await cache.match(url);
  if (!r) {
    r = await fetch(url, { cache: "no-store" });
    if (!r.ok) throw new Error("net " + r.status);
    await cache.put(url, r.clone());
  }
  return unlock(s.K, new Uint8Array(await r.arrayBuffer()));
}

async function serve(req, rel, nav) {
  var s = await current(), f = s && s.M.files[rel];
  if (!f) return fetch(req);           /* no key yet (the unlock page), or a file this copy does not have */
  if (req.method === "HEAD") return new Response(null, { headers: { "Content-Type": f.t } });   /* "is it there?" */
  try {
    return new Response(await open(s, f), { headers: { "Content-Type": f.t } });
  } catch (e) {
    if (nav) return fetch(req);
    return new Response("", { status: 504, statusText: "Could not open" });
  }
}

async function update() {
  var s = await current();
  if (!s || Date.now() - checked < 60000) return;
  checked = Date.now();
  var r = await fetch(blob(s.mname) + "?t=" + Date.now(), { cache: "no-store" });
  if (!r.ok) return;
  var u = new Uint8Array(await r.arrayBuffer());
  var cache = await caches.open(STORE), old = await cache.match(blob(s.mname));
  if (old && same(u, new Uint8Array(await old.arrayBuffer()))) return;
  var M = JSON.parse(dec.decode(await unlock(s.K, u)));
  var have = {}, urls = [];
  (await cache.keys()).forEach(function (q) { have[q.url] = 1; });
  Object.keys(M.files).forEach(function (p) { var url = blob(M.files[p].b); if (!have[url] && urls.indexOf(url) < 0) urls.push(url); });
  for (var i = 0; i < urls.length; i++) {
    var x = await fetch(urls[i], { cache: "no-store" });
    if (!x.ok) return;
    await cache.put(urls[i], x);
  }
  await cache.put(blob(s.mname), new Response(u, { headers: { "Content-Type": "application/octet-stream" } }));
  next = { K: s.K, mname: s.mname, M: M };
}

async function tidy(s) {               /* after switching to a newer copy: drop the files it no longer uses */
  var cache = await caches.open(STORE), keep = {};
  keep[KEEP] = 1; keep[blob(s.mname)] = 1;
  Object.keys(s.M.files).forEach(function (p) { keep[blob(s.M.files[p].b)] = 1; });
  var all = await cache.keys();
  for (var i = 0; i < all.length; i++) if (!keep[all[i].url]) await cache.delete(all[i]);
}

self.addEventListener("fetch", function (e) {
  var req = e.request;
  if (req.method !== "GET" && req.method !== "HEAD") return;
  var url = new URL(req.url);
  if (url.origin !== HERE.origin || url.pathname.indexOf(HERE.pathname) !== 0) return;
  var rel;
  try { rel = decodeURIComponent(url.pathname.slice(HERE.pathname.length)); } catch (err) { return; }
  if (rel === "sw.js" || rel.indexOf("d/") === 0 || rel.indexOf("__lock/") === 0) return;
  if (rel === "") rel = "index.html";
  var nav = req.mode === "navigate";
  if (nav && next) { var n = next; next = null; state = Promise.resolve(n); e.waitUntil(tidy(n).catch(function () {})); }
  e.respondWith(serve(req, rel, nav));
  if (nav) e.waitUntil(update().catch(function () {}));
});
