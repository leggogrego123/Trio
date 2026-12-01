// TRIO game server: serves the game page and keeps live game data in memory.
// Anyone with the link can play. Games are cleared after 24 hours.
const express = require("express");
const http = require("http");
const path = require("path");
const { WebSocketServer } = require("ws");

const PORT = process.env.PORT || 3000;
const MAX_DOC_BYTES = 256 * 1024;
const MAX_DOCS = 50000;
const GAME_TTL_MS = 24 * 60 * 60 * 1000;
const SEG = /^[A-Za-z0-9_\-.~:@+]{1,200}$/;

const app = express();
const PAGE = path.join(__dirname, "index.html");
app.get(["/", "/index.html"], (_req, res) => res.sendFile(PAGE, { maxAge: "5m" }));
const APP_FILES = {
  "/manifest.webmanifest": "application/manifest+json",
  "/sw.js": "text/javascript",
  "/icon-192.png": "image/png",
  "/icon-512.png": "image/png",
  "/icon-maskable-512.png": "image/png",
  "/apple-touch-icon.png": "image/png",
  "/music1.m4a": "audio/mp4",
  "/music2.m4a": "audio/mp4",
  "/music3.m4a": "audio/mp4",
};
for (const [route, type] of Object.entries(APP_FILES)) {
  app.get(route, (_req, res) => {
    res.type(type);
    if (route === "/sw.js") res.set("Cache-Control", "no-cache");
    res.sendFile(path.join(__dirname, route.slice(1)), { maxAge: route === "/sw.js" ? 0 : "1d" });
  });
}
app.get("/healthz", (_req, res) => res.send("ok"));
app.get("/robots.txt", (_req, res) => res.type("text/plain").send("User-agent: *\nAllow: /\n"));
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: "/ws", maxPayload: 400 * 1024 });

const docs = new Map();      // doc path -> { data, version, at }
const subs = new Map();      // "d:path" | "c:path" -> Map(ws -> Set(sid))

function segs(p) { return typeof p === "string" ? p.split("/") : []; }
function validPath(p, kind) {
  const s = segs(p);
  if (s.length < 1 || s.length > 16 || !s.every(x => SEG.test(x))) return false;
  return kind === "doc" ? s.length % 2 === 0 : s.length % 2 === 1;
}
function parentOf(p) { return segs(p).slice(0, -1).join("/"); }
function idOf(p) { const s = segs(p); return s[s.length - 1]; }
function isPlainObject(v) { return v && typeof v === "object" && !Array.isArray(v); }
function merge(target, patch) {
  for (const k of Object.keys(patch)) {
    if (isPlainObject(patch[k]) && isPlainObject(target[k])) merge(target[k], patch[k]);
    else target[k] = patch[k];
  }
  return target;
}
function docSnap(p) {
  const d = docs.get(p);
  return { id: idOf(p), path: p, exists: !!d, data: d ? d.data : null, version: d ? d.version : 0 };
}
function collSnap(c) {
  const depth = segs(c).length + 1, out = [];
  for (const [p, d] of docs) {
    if (p.startsWith(c + "/") && segs(p).length === depth) out.push({ id: idOf(p), path: p, exists: true, data: d.data, version: d.version });
  }
  return out;
}
function send(ws, msg) { if (ws.readyState === 1) ws.send(JSON.stringify(msg)); }
function notify(p) {
  const d = subs.get("d:" + p);
  if (d) { const snap = docSnap(p); for (const [ws, sids] of d) for (const sid of sids) send(ws, { t: "snap", sid, doc: snap }); }
  const c = subs.get("c:" + parentOf(p));
  if (c) { const list = collSnap(parentOf(p)); for (const [ws, sids] of c) for (const sid of sids) send(ws, { t: "snap", sid, docs: list }); }
}
function addSub(key, ws, sid) {
  if (!subs.has(key)) subs.set(key, new Map());
  const m = subs.get(key); if (!m.has(ws)) m.set(ws, new Set()); m.get(ws).add(sid);
}
function dropSub(ws, sid) {
  for (const [key, m] of subs) {
    const set = m.get(ws); if (!set) continue;
    if (sid == null) m.delete(ws); else { set.delete(sid); if (!set.size) m.delete(ws); }
    if (!m.size) subs.delete(key);
  }
}
function write(p, data, mode) {
  const size = Buffer.byteLength(JSON.stringify(data || {}));
  if (size > MAX_DOC_BYTES) throw { code: "too_large", message: "That is too big to save." };
  const cur = docs.get(p);
  if (!cur && docs.size >= MAX_DOCS) throw { code: "quota_exceeded", message: "The server is full." };
  if (mode === "update") {
    if (!cur) throw { code: "not_found", message: "Nothing to update." };
    const next = merge(JSON.parse(JSON.stringify(cur.data)), data);
    if (Buffer.byteLength(JSON.stringify(next)) > MAX_DOC_BYTES) throw { code: "too_large", message: "That is too big to save." };
    docs.set(p, { data: next, version: cur.version + 1, at: Date.now() });
  } else {
    docs.set(p, { data, version: cur ? cur.version + 1 : 1, at: Date.now() });
  }
  notify(p);
  return docs.get(p).version;
}

wss.on("connection", ws => {
  ws.isAlive = true;
  ws.on("pong", () => { ws.isAlive = true; });
  ws.on("message", raw => {
    let m; try { m = JSON.parse(raw); } catch { return; }
    const reply = (ok, extra) => send(ws, Object.assign({ t: "res", rid: m.rid, ok }, extra));
    try {
      switch (m.op) {
        case "get":
          if (!validPath(m.path, "doc")) throw { code: "invalid_argument", message: "Bad path." };
          return reply(true, { doc: docSnap(m.path) });
        case "set": case "update":
          if (!validPath(m.path, "doc") || !isPlainObject(m.data)) throw { code: "invalid_argument", message: "Bad write." };
          return reply(true, { version: write(m.path, m.data, m.op) });
        case "delete":
          if (!validPath(m.path, "doc")) throw { code: "invalid_argument", message: "Bad path." };
          docs.delete(m.path); notify(m.path); return reply(true, {});
        case "add": {
          if (!validPath(m.path, "collection") || !isPlainObject(m.data)) throw { code: "invalid_argument", message: "Bad write." };
          const id = Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
          const p = m.path + "/" + id; write(p, m.data, "set"); return reply(true, { id });
        }
        case "sub": {
          const kind = m.kind === "collection" ? "collection" : "doc";
          if (!validPath(m.path, kind)) throw { code: "invalid_argument", message: "Bad path." };
          addSub((kind === "doc" ? "d:" : "c:") + m.path, ws, m.sid);
          return send(ws, kind === "doc" ? { t: "snap", sid: m.sid, doc: docSnap(m.path) } : { t: "snap", sid: m.sid, docs: collSnap(m.path) });
        }
        case "unsub": return dropSub(ws, m.sid);
        default: throw { code: "invalid_argument", message: "Unknown request." };
      }
    } catch (e) {
      reply(false, { error: { code: e.code || "internal", message: e.message || "Something went wrong." } });
    }
  });
  ws.on("close", () => dropSub(ws, null));
});

// Keep connections healthy and clear out old games.
setInterval(() => {
  for (const ws of wss.clients) { if (!ws.isAlive) { ws.terminate(); continue; } ws.isAlive = false; ws.ping(); }
}, 30000);
setInterval(() => {
  const cutoff = Date.now() - GAME_TTL_MS, stale = new Set();
  for (const [p, d] of docs) { const s = segs(p); if (s.length === 2 && s[0] === "games" && d.at < cutoff) stale.add(p); }
  for (const g of stale) for (const p of [...docs.keys()]) if (p === g || p.startsWith(g + "/")) docs.delete(p);
}, 10 * 60 * 1000);

server.listen(PORT, () => console.log(`TRIO is running on port ${PORT}`));
