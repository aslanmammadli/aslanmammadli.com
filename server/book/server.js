// Booking server for aslanmammadli.com/book. No npm packages, Node 22+.
// Guest picks a slot -> Google Calendar event with a Meet link, both sides invited ->
// our own bot (./bot, separate container) joins at start time -> Claude writes the notes -> notes show in /book/dashboard.
// Config comes from /etc/book.env (see setup.sh). State lives in $DATA_DIR/data.json.
import http from "node:http";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { buildSlots, cleanSettings, forLink, DEFAULTS, EMAIL } from "./lib.js";

const E = process.env;
const BASE = E.BASE_URL || "https://aslanmammadli.com";
const PORT = Number(E.PORT || 5190);
const OWNER = (E.ALLOWED_EMAIL || "azemammadli@gmail.com").toLowerCase();
const DATA = path.join(E.DATA_DIR || "/data", "data.json");
const REDIRECT = BASE + "/book/api/google/callback";
const G_AUTH = E.G_AUTH || "https://accounts.google.com/o/oauth2/v2/auth";
const G_TOKEN = E.G_TOKEN || "https://oauth2.googleapis.com/token";
const G_USER = E.G_USER || "https://www.googleapis.com/oauth2/v3/userinfo";
const G_CAL = E.G_CAL || "https://www.googleapis.com/calendar/v3";
const CAL_SCOPE = "https://www.googleapis.com/auth/calendar.events https://www.googleapis.com/auth/calendar.freebusy";
for (const k of ["GOOGLE_CLIENT_ID", "GOOGLE_CLIENT_SECRET", "SESSION_SECRET", "BOT_SECRET"]) if (!E[k]) { console.error("Missing " + k); process.exit(1); }

/* ---------- state ---------- */
let db = { settings: DEFAULTS, google: null, bookings: [] };
if (fs.existsSync(DATA)) db = { ...db, ...JSON.parse(fs.readFileSync(DATA, "utf8")) }; // a corrupt file stops the server instead of being overwritten
db.settings = { ...DEFAULTS, ...db.settings };
function save() {
  const tmp = DATA + ".tmp";
  fs.writeFileSync(tmp, JSON.stringify(db), { mode: 0o600 });
  fs.renameSync(tmp, DATA);
}
let chain = Promise.resolve();
const lock = fn => { const p = chain.then(fn, fn); chain = p.catch(() => {}); return p; };

/* ---------- helpers ---------- */
const fail = (status, msg) => Object.assign(new Error(msg), { status });
const hmac = s => crypto.createHmac("sha256", E.SESSION_SECRET).update(s).digest("base64url");
const seal = o => { const b = Buffer.from(JSON.stringify(o)).toString("base64url"); return b + "." + hmac(b); };
function unseal(t) {
  const [b, sig] = String(t || "").split(".");
  if (!b || !sig) return null;
  const want = Buffer.from(hmac(b)), got = Buffer.from(sig);
  if (want.length !== got.length || !crypto.timingSafeEqual(want, got)) return null;
  const o = JSON.parse(Buffer.from(b, "base64url"));
  return o.exp > Date.now() ? o : null;
}
const cookies = req => Object.fromEntries(String(req.headers.cookie || "").split(";").map(c => c.trim().split("=")).filter(c => c.length === 2));
const cookie = (n, v, age) => `${n}=${v}; Path=/book; Max-Age=${age}; HttpOnly; SameSite=Lax${BASE.startsWith("https") ? "; Secure" : ""}`;
const isOwner = req => unseal(cookies(req).book_s)?.email === OWNER;
const send = (res, code, obj, headers = {}) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store", ...headers }); res.end(JSON.stringify(obj)); };
const go = (res, url, set = []) => { res.writeHead(302, { Location: url, "Cache-Control": "no-store", "Set-Cookie": set }); res.end(); };
async function readBody(req, max = 40000) {
  let b = "";
  for await (const c of req) { b += c; if (b.length > max) throw fail(413, "Too large"); }
  try { return JSON.parse(b || "{}"); } catch { throw fail(400, "Bad request"); }
}
async function http_(url, opt = {}) {
  const r = await fetch(url, { signal: AbortSignal.timeout(opt.timeout || 20000), ...opt });
  const text = await r.text();
  let j = null; try { j = text ? JSON.parse(text) : null; } catch {}
  if (!r.ok) throw Object.assign(new Error(`${new URL(url).host} ${r.status}: ${(j?.error?.message || j?.error_description || j?.detail || text || "").toString().slice(0, 300)}`), { upstream: r.status, body: j });
  return j;
}

/* ---------- Google ---------- */
let access = null;
async function googleToken() {
  if (!db.google) throw fail(503, "Calendar is not connected.");
  if (access && access.exp > Date.now() + 6e4) return access.token;
  try {
    const j = await http_(G_TOKEN, { method: "POST", body: new URLSearchParams({
      client_id: E.GOOGLE_CLIENT_ID, client_secret: E.GOOGLE_CLIENT_SECRET, refresh_token: db.google.refresh, grant_type: "refresh_token" }) });
    access = { token: j.access_token, exp: Date.now() + j.expires_in * 1000 };
    if (db.google.broken) { db.google.broken = false; save(); }
    return access.token;
  } catch (e) {
    if (e.body?.error === "invalid_grant") { db.google.broken = true; save(); }
    throw e;
  }
}
async function cal(method, p, body) {
  return http_(G_CAL + p, { method, headers: { Authorization: "Bearer " + await googleToken(), "Content-Type": "application/json" }, body: body ? JSON.stringify(body) : undefined });
}
const active = () => db.bookings.filter(b => b.status === "booked");
let fbCache = null;
async function busyTimes(fresh) {
  const own = active().map(b => ({ start: b.start, end: b.end }));
  if (!db.settings.checkCalendar) return own;
  if (fresh || !fbCache || fbCache.exp < Date.now()) {
    const ranges = [], now = Date.now(), end = now + (db.settings.daysAhead + 2) * 864e5;
    for (let s = now; s < end; s += 50 * 864e5) { // free/busy queries have a limited range
      const j = await cal("POST", "/freeBusy", { timeMin: new Date(s).toISOString(), timeMax: new Date(Math.min(end, s + 50 * 864e5)).toISOString(), items: [{ id: "primary" }] });
      const c = Object.values(j.calendars)[0];
      if (!c || c.errors?.length) throw new Error("Free/busy lookup failed");
      ranges.push(...c.busy.map(b => ({ start: Date.parse(b.start), end: Date.parse(b.end) })));
    }
    fbCache = { ranges, exp: Date.now() + 6e4 };
  }
  return own.concat(fbCache.ranges);
}
const ready = () => db.settings.open && db.google && !db.google.broken;

async function createEvent(b) {
  const s = db.settings, cancel = `${BASE}/book/?cancel=${b.id}.${b.token}`;
  const attendees = [{ email: b.email, displayName: b.name }];
  if (s.alsoEmail && s.alsoEmail !== b.email && s.alsoEmail !== db.google.email) attendees.push({ email: s.alsoEmail });
  const lines = [`Need to change the time? Cancel here and book again: ${cancel}`];
  if (b.notetaker) lines.push("An AI notetaker will join this call, save the captions as a transcript and write notes from it. Reply to this invite if you would rather it did not.");
  let ev = await cal("POST", "/calendars/primary/events?conferenceDataVersion=1&sendUpdates=all", {
    summary: `${b.title} (${b.name})`, description: lines.join("\n\n"),
    start: { dateTime: new Date(b.start).toISOString() }, end: { dateTime: new Date(b.end).toISOString() },
    attendees, guestsCanInviteOthers: false,
    conferenceData: { createRequest: { requestId: b.id, conferenceSolutionKey: { type: "hangoutsMeet" } } },
    extendedProperties: { private: { bookingId: b.id } }
  });
  for (let i = 0; i < 5 && !ev.hangoutLink; i++) { // Meet links are sometimes made a moment later
    await new Promise(r => setTimeout(r, 1000));
    ev = await cal("GET", `/calendars/primary/events/${ev.id}`).catch(() => ev);
  }
  return ev;
}

/* ---------- notetaker ---------- */
// The bot container asks for work here over the private Docker network. Traefik only routes /book/api,
// and these paths sit outside it; BOT_SECRET guards them as well.
const BEAT = 2 * 6e4;
let botSeen = 0;
const botWants = () => db.bookings.filter(b => b.notetaker);
function nextWork() {
  const now = Date.now();
  for (const b of botWants()) {
    if (b.status !== "booked" || !b.meet || now < b.start - 6e4 || now > b.end) continue;
    const lost = b.notesStatus === "joining" && now - b.beat > BEAT; // bot restarted mid call
    if (b.notesStatus && !lost) continue;
    if (lost) b.prior = b.transcript || [];
    b.notesStatus = "joining"; b.beat = now; save();
    return { type: "join", id: b.id, meet: b.meet, end: b.end };
  }
  for (const b of botWants()) {
    if (b.status === "booked" && !b.notesStatus && now > b.end) finish(b, [], b.meet ? "The notetaker was not running." : "This meeting has no Meet link.");
    if (b.notesStatus === "joining" && now > b.end && now - b.beat > BEAT) finish(b, b.transcript, "The notetaker stopped during the call.");
    if (b.notesStatus !== "transcribed" || (b.tries || 0) >= 5 || now < (b.retryAt || 0)) continue;
    b.tries = (b.tries || 0) + 1; b.retryAt = now + b.tries * 10 * 6e4; save();
    return { type: "notes", id: b.id, name: b.name, note: b.note, transcript: b.transcript };
  }
  return {};
}
function finish(b, transcript, error) {
  if (transcript) b.transcript = transcript;
  delete b.prior;
  const said = (b.transcript || []).map(t => t.text).join("").length;
  b.notesStatus = said > 40 ? "transcribed" : "error";
  b.notesError = said > 40 ? "" : error || "Nothing was captured on this call.";
  save();
}
const cleanLines = a => (Array.isArray(a) ? a : []).slice(0, 20000).map(t => ({ who: String(t.who || "Unknown").slice(0, 80), text: String(t.text || "").slice(0, 20000), at: Number(t.at) || 0 }));
const internal = {
  "POST /internal/next": () => { botSeen = Date.now(); return nextWork(); },
  "POST /internal/update": x => {
    const b = db.bookings.find(b => b.id === x.id);
    if (!b || b.status !== "booked") return { stop: true };
    botSeen = b.beat = Date.now(); b.live = !!x.live;
    b.transcript = [...(b.prior || []), ...cleanLines(x.transcript)]; save();
    return { stop: false, end: b.end };
  },
  "POST /internal/finish": x => {
    const b = db.bookings.find(b => b.id === x.id);
    if (b) finish(b, [...(b.prior || []), ...cleanLines(x.transcript)], String(x.error || "").slice(0, 300));
    return {};
  },
  "POST /internal/notes": x => {
    const b = db.bookings.find(b => b.id === x.id);
    if (!b) return {};
    if (x.notes) { b.notes = String(x.notes).slice(0, 60000); b.notesStatus = "ready"; b.notesError = ""; }
    else b.notesError = String(x.error || "Claude could not write the notes.").slice(0, 300);
    save(); return {};
  }
};

/* ---------- cancel, sync, jobs ---------- */
async function cancelBooking(b) {
  try { await cal("DELETE", `/calendars/primary/events/${b.eventId}?sendUpdates=all`); }
  catch (e) { if (e.upstream !== 404 && e.upstream !== 410) throw e; }
  b.status = "cancelled"; fbCache = null; save(); // the bot leaves on its next update
}
// Changes made straight in Google Calendar (moved or deleted) are followed here.
async function syncEvent(b) {
  let ev;
  try { ev = await cal("GET", `/calendars/primary/events/${b.eventId}`); }
  catch (e) { if (e.upstream === 404 || e.upstream === 410) ev = { status: "cancelled" }; else throw e; }
  if (ev.status === "cancelled") { b.status = "cancelled"; return save(); }
  if (!b.meet && ev.hangoutLink) { b.meet = ev.hangoutLink; save(); }
  const s = Date.parse(ev.start?.dateTime), e = Date.parse(ev.end?.dateTime);
  if (s && e && (s !== b.start || e !== b.end)) { b.start = s; b.end = e; save(); }
}
let running = false;
async function jobs() {
  if (running || !db.google || db.google.broken) return; running = true;
  for (const b of active()) if (b.start > Date.now()) await lock(() => syncEvent(b)).catch(e => console.error("sync", b.id, e.message));
  running = false;
}

/* ---------- limits ---------- */
const hits = new Map();
function limit(key, max, ms) {
  const now = Date.now(), a = (hits.get(key) || []).filter(t => t > now - ms);
  if (a.length >= max) throw fail(429, "Too many tries. Please try again later.");
  a.push(now); hits.set(key, a);
  if (hits.size > 5000) for (const [k, v] of hits) if (v.at(-1) < now - 864e5) hits.delete(k);
}
// Traefik appends the real client address last.
const ip = req => String(req.headers["x-forwarded-for"] || req.socket.remoteAddress).split(",").at(-1).trim();

function byToken(t) {
  const [id, token] = String(t || "").split(".");
  const b = db.bookings.find(x => x.id === id);
  if (!b || !token || token.length !== b.token.length || !crypto.timingSafeEqual(Buffer.from(token), Buffer.from(b.token))) throw fail(404, "This booking link is not valid.");
  return b;
}

/* ---------- routes ---------- */
const routes = {
  "GET /health": (q, r) => send(r, 200, { ok: true }),
  "GET /info": (q, r, url) => {
    limit("info" + ip(q), 120, 6e4);
    const c = forLink(db.settings, url.searchParams.get("link"));
    if (!c) throw fail(404, "This booking link does not exist.");
    send(r, 200, { open: !!ready(), title: c.title, durations: c.durations, notetaker: c.notetaker });
  },
  "GET /slots": async (q, r, url) => {
    limit("slots" + ip(q), 120, 6e4);
    const d = Number(url.searchParams.get("duration")), c = forLink(db.settings, url.searchParams.get("link"));
    if (!ready() || !c?.durations.includes(d)) return send(r, 200, { slots: [] });
    send(r, 200, { slots: buildSlots(c, d, await busyTimes()) });
  },
  "POST /book": async (q, r) => {
    const x = await readBody(q);
    if (x.website) return send(r, 200, { ok: true }); // hidden field, only bots fill it
    const name = String(x.name || "").replace(/\s+/g, " ").trim(), email = String(x.email || "").trim().toLowerCase();
    if (!name || name.length > 60 || /https?:|www\.|[<>\/]/i.test(name)) throw fail(400, "Please enter your name.");
    if (!EMAIL.test(email) || email.length > 200) throw fail(400, "Please enter a valid email.");
    const start = Number(x.start), duration = Number(x.duration);
    limit("book" + ip(q), 6, 36e5);
    const b = await lock(async () => {
      if (!ready()) throw fail(503, "Booking is closed right now.");
      const c = forLink(db.settings, x.link ? String(x.link) : "");
      if (!c) throw fail(404, "This booking link does not exist.");
      if (active().filter(b => b.email === email && b.start > Date.now()).length >= 3) throw fail(429, "You already have 3 upcoming meetings.");
      if (!c.durations.includes(duration) || !buildSlots(c, duration, await busyTimes(true)).includes(start)) throw fail(409, "That time was just taken. Please pick another.");
      limit("all", 40, 864e5);
      const b = { id: crypto.randomBytes(9).toString("hex"), token: crypto.randomBytes(18).toString("hex"), name, email, note: String(x.note || "").trim().slice(0, 1000),
        start, end: start + duration * 6e4, status: "booked", created: Date.now(), notetaker: c.notetaker, title: c.title, link: x.link ? String(x.link) : "" };
      const ev = await createEvent(b);
      b.eventId = ev.id; b.meet = ev.hangoutLink || "";
      db.bookings.push(b); fbCache = null; save();
      return b;
    });
    send(r, 200, { ok: true, start: b.start, end: b.end, meet: b.meet, cancel: `/book/?cancel=${b.id}.${b.token}` });
  },
  "GET /booking": (q, r, url) => { limit("tok" + ip(q), 30, 6e4); const b = byToken(url.searchParams.get("t")); send(r, 200, { start: b.start, end: b.end, status: b.status, past: b.start < Date.now() }); },
  "POST /cancel": async (q, r) => {
    limit("tok" + ip(q), 30, 6e4);
    const b = byToken((await readBody(q)).t);
    await lock(async () => { if (b.status !== "booked") return; if (b.start < Date.now()) throw fail(400, "This meeting has already started."); await cancelBooking(b); });
    send(r, 200, { ok: true });
  },

  "GET /google/login": (q, r) => oauth(r, "login", "openid email"),
  "GET /google/connect": (q, r) => isOwner(q) ? oauth(r, "connect", "openid email " + CAL_SCOPE) : go(r, "/book/dashboard/"),
  "GET /google/callback": async (q, r, url) => {
    const st = unseal(url.searchParams.get("state"));
    if (!st || st.n !== cookies(q).book_o || !url.searchParams.get("code")) return go(r, "/book/dashboard/?e=signin");
    const clear = cookie("book_o", "", 0);
    const t = await http_(G_TOKEN, { method: "POST", body: new URLSearchParams({ client_id: E.GOOGLE_CLIENT_ID, client_secret: E.GOOGLE_CLIENT_SECRET, code: url.searchParams.get("code"), redirect_uri: REDIRECT, grant_type: "authorization_code" }) });
    const u = await http_(G_USER, { headers: { Authorization: "Bearer " + t.access_token } });
    const email = u.email_verified ? String(u.email).toLowerCase() : "";
    if (st.mode === "login") {
      if (email !== OWNER) return go(r, "/book/dashboard/?e=owner", [clear]);
      return go(r, "/book/dashboard/", [clear, cookie("book_s", seal({ email, exp: Date.now() + 30 * 864e5 }), 30 * 86400)]);
    }
    if (!isOwner(q)) return go(r, "/book/dashboard/?e=signin", [clear]);
    const ok = CAL_SCOPE.split(" ").every(s => String(t.scope).split(" ").includes(s));
    if (!t.refresh_token || !ok) return go(r, "/book/dashboard/?e=scope", [clear]);
    db.google = { email, refresh: t.refresh_token }; access = null; fbCache = null; save();
    go(r, "/book/dashboard/", [clear]);
  },

  "GET /admin/state": (q, r) => send(r, 200, state()),
  "PUT /admin/settings": async (q, r) => { db.settings = cleanSettings(await readBody(q)); fbCache = null; save(); send(r, 200, state()); },
  "POST /admin/cancel": async (q, r) => {
    const b = db.bookings.find(x => x.id === String(q.json?.id)) ;
    if (!b) throw fail(404, "Booking not found.");
    await lock(async () => { if (b.status === "booked") await cancelBooking(b); });
    send(r, 200, state());
  },
  "POST /admin/logout": (q, r) => send(r, 200, { ok: true }, { "Set-Cookie": cookie("book_s", "", 0) })
};
function oauth(res, mode, scope) {
  const n = crypto.randomBytes(16).toString("hex");
  const p = new URLSearchParams({ client_id: E.GOOGLE_CLIENT_ID, redirect_uri: REDIRECT, response_type: "code", scope, state: seal({ mode, n, exp: Date.now() + 6e5 }) });
  if (mode === "login") p.set("login_hint", OWNER); else { p.set("access_type", "offline"); p.set("prompt", "consent select_account"); }
  go(res, G_AUTH + "?" + p, [cookie("book_o", n, 600)]);
}
function state() {
  return { settings: db.settings, calendar: db.google && { email: db.google.email, broken: !!db.google.broken },
    bot: Date.now() - botSeen < 3 * 6e4,
    bookings: db.bookings.map(({ token, eventId, tries, retryAt, beat, prior, ...b }) => b).sort((a, b) => a.start - b.start) };
}

http.createServer(async (req, res) => {
  try {
    if (req.url.startsWith("/internal/")) {
      const got = Buffer.from(hmac(String(req.headers["x-bot-secret"] || ""))), want = Buffer.from(hmac(E.BOT_SECRET));
      const f = Object.hasOwn(internal, `${req.method} ${req.url}`) && internal[`${req.method} ${req.url}`];
      if (!f || !crypto.timingSafeEqual(got, want)) return send(res, 404, { error: "Not found" });
      return send(res, 200, f(await readBody(req, 8e6)));
    }
    const pg = req.method === "GET" && req.url.split("?")[0].match(/^\/book\/([a-z0-9-]*)\/?$/);
    if (pg && pg[1] !== "api") { // the booking page: /book/ and /book/<link>
      const html = fs.readFileSync(path.join(E.PAGE_DIR || "/page", "index.html"));
      res.writeHead(forLink(db.settings, pg[1]) ? 200 : 404, { "Content-Type": "text/html; charset=utf-8", "Cache-Control": "no-cache", ...(pg[1] ? { "X-Robots-Tag": "noindex" } : {}) });
      return res.end(html);
    }
    const url = new URL(req.url, BASE), p = url.pathname.replace(/^\/book\/api/, "");
    const h = Object.hasOwn(routes, `${req.method} ${p}`) && routes[`${req.method} ${p}`];
    if (!h) return send(res, 404, { error: "Not found" });
    if (req.method !== "GET" && req.headers.origin && req.headers.origin !== BASE) throw fail(403, "Wrong origin");
    if (p.startsWith("/admin/")) {
      if (!isOwner(req)) throw fail(401, "Please sign in.");
      if (p === "/admin/cancel") req.json = await readBody(req);
    }
    await h(req, res, url);
  } catch (e) {
    if (!e.status) console.error(req.method, req.url.split("?")[0], e.message);
    if (!res.headersSent) send(res, e.status || 502, { error: e.status ? e.message : "Something went wrong. Please try again." });
  }
}).listen(PORT, E.HOST || "127.0.0.1", () => console.log("booking server on port " + PORT));
setInterval(jobs, Number(E.JOB_MS || 180000));
