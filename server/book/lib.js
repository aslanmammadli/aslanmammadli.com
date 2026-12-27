// Pure helpers: time zones and slot building. No network, no state.
const fmtCache = new Map();
function fmt(tz) {
  if (!fmtCache.has(tz)) fmtCache.set(tz, new Intl.DateTimeFormat("en-US", {
    timeZone: tz, hourCycle: "h23", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", second: "2-digit" }));
  return fmtCache.get(tz);
}
export function validTz(tz) { try { new Intl.DateTimeFormat("en-US", { timeZone: tz }); return true; } catch { return false; } }

function parts(ms, tz) {
  const p = Object.fromEntries(fmt(tz).formatToParts(new Date(ms)).map(x => [x.type, +x.value]));
  return p;
}
export function dateIn(ms, tz) {
  const p = parts(ms, tz);
  return `${p.year}-${String(p.month).padStart(2, "0")}-${String(p.day).padStart(2, "0")}`;
}
// Wall clock time in a zone to UTC ms. Returns null for times skipped by a DST change.
export function toUtc(date, minutes, tz) {
  const [y, m, d] = date.split("-").map(Number);
  const want = Date.UTC(y, m - 1, d, 0, minutes);
  let guess = want;
  for (let i = 0; i < 3; i++) {
    const p = parts(guess, tz);
    const diff = want - Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
    if (!diff) return guess;
    guess += diff;
  }
  return null;
}
export const mins = s => { const [h, m] = s.split(":").map(Number); return h * 60 + m; };
export const addDays = (date, n) => new Date(Date.parse(date + "T00:00:00Z") + n * 864e5).toISOString().slice(0, 10);

// busy: [{start,end}] in ms. Returns sorted UTC ms start times.
export function buildSlots(cfg, duration, busy, now = Date.now()) {
  const len = duration * 6e4, buf = cfg.buffer * 6e4;
  const earliest = now + cfg.noticeHours * 36e5;
  const step = Math.min(30, duration);
  const today = dateIn(now, cfg.timezone);
  const out = new Set();
  for (let i = 0; i <= cfg.daysAhead; i++) {
    const date = addDays(today, i);
    if (cfg.blocked.includes(date)) continue;
    const dow = new Date(date + "T00:00:00Z").getUTCDay();
    for (const r of cfg.weekly[dow] || []) {
      for (let m = mins(r.start); m + duration <= mins(r.end); m += step) {
        const s = toUtc(date, m, cfg.timezone);
        if (s === null || s < earliest) continue;
        if (busy.some(b => s - buf < b.end && s + len + buf > b.start)) continue;
        out.add(s);
      }
    }
  }
  return [...out].sort((a, b) => a - b);
}

export const DEFAULTS = {
  open: true, title: "Meeting with Aslan Mammadli", durations: [30], timezone: "America/Los_Angeles",
  buffer: 0, noticeHours: 12, daysAhead: 30, blocked: [], checkCalendar: true, notetaker: true, alsoEmail: "", links: [],
  weekly: { 0: [], 1: [{ start: "10:00", end: "17:00" }], 2: [{ start: "10:00", end: "17:00" }], 3: [{ start: "10:00", end: "17:00" }], 4: [{ start: "10:00", end: "17:00" }], 5: [{ start: "10:00", end: "17:00" }], 6: [] }
};
export const EMAIL = /^[^\s@<>",;:]+@[^\s@<>",;:]+\.[^\s@<>",;:]{2,}$/;

const bad = m => { throw Object.assign(new Error(m), { status: 400 }); };
const cleanDurations = a => {
  const l = [...new Set((Array.isArray(a) ? a : []).map(Number))].filter(d => [15, 20, 30, 45, 60, 90].includes(d)).sort((a, b) => a - b);
  return l.length ? l : bad("Pick at least one meeting length.");
};
function cleanWeek(w) {
  const o = {};
  for (let d = 0; d < 7; d++) {
    const rs = (w?.[d] || []).slice(0, 6).map(r => ({ start: String(r.start), end: String(r.end) }));
    for (const r of rs) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(r.start) || !/^(([01]\d|2[0-3]):[0-5]\d|24:00)$/.test(r.end)) bad("Times must look like 09:00.");
      if (mins(r.end) <= mins(r.start)) bad("Each end time must be after its start time.");
    }
    rs.sort((a, b) => mins(a.start) - mins(b.start));
    for (let i = 1; i < rs.length; i++) if (mins(rs[i].start) < mins(rs[i - 1].end)) bad("Two time ranges on the same day overlap.");
    o[d] = rs;
  }
  return o;
}
export const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
// Extra booking links. weekly: null means the link follows the main weekly hours.
function cleanLinks(a) {
  const seen = new Set(["api", "dashboard"]);
  return (Array.isArray(a) ? a : []).slice(0, 30).map(x => {
    const slug = String(x.slug || "").trim().toLowerCase(), title = String(x.title || "").trim().slice(0, 100);
    if (!title) bad("Each link needs a title.");
    if (!SLUG.test(slug) || slug.length > 40) bad(`The address for "${title}" can only use letters, numbers and single dashes.`);
    if (seen.has(slug)) bad(`The address "${slug}" is already used.`);
    seen.add(slug);
    return { slug, title, durations: cleanDurations(x.durations), weekly: x.weekly ? cleanWeek(x.weekly) : null, notetaker: !!x.notetaker };
  });
}
// The settings one link runs on, or null when there is no such link. No slug means the main link.
export function forLink(cfg, slug) {
  if (!slug) return cfg;
  const l = cfg.links.find(l => l.slug === slug);
  return l ? { ...cfg, title: l.title, durations: l.durations, notetaker: l.notetaker, weekly: l.weekly || cfg.weekly } : null;
}

// Returns a clean settings object or throws with a readable message.
export function cleanSettings(x) {
  const int = (v, lo, hi, name) => { v = Number(v); if (!Number.isInteger(v) || v < lo || v > hi) bad(`${name} must be between ${lo} and ${hi}.`); return v; };
  const o = {};
  o.open = !!x.open; o.checkCalendar = !!x.checkCalendar; o.notetaker = !!x.notetaker;
  o.title = String(x.title || "").trim().slice(0, 100) || DEFAULTS.title;
  o.timezone = String(x.timezone || ""); if (!validTz(o.timezone)) bad("Unknown time zone.");
  o.durations = cleanDurations(x.durations);
  o.buffer = int(x.buffer, 0, 120, "Break between meetings");
  o.noticeHours = int(x.noticeHours, 0, 336, "Minimum notice");
  o.daysAhead = int(x.daysAhead, 1, 180, "Days ahead");
  o.blocked = [...new Set((x.blocked || []).map(String))].filter(d => /^\d{4}-\d\d-\d\d$/.test(d)).sort().slice(0, 400);
  o.alsoEmail = String(x.alsoEmail || "").trim().toLowerCase();
  if (o.alsoEmail && !EMAIL.test(o.alsoEmail)) bad("The extra email address is not valid.");
  o.weekly = cleanWeek(x.weekly);
  o.links = cleanLinks(x.links);
  return o;
}
