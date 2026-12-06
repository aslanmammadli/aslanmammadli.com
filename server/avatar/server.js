// Token server for aslanmammadli.com/avatar (AI English tutor, Nuance Labs).
// Keeps the Nuance API key on the VPS. Only the site owner's Google account may mint tokens.
// Runs behind nginx: location /avatar/api/ -> http://127.0.0.1:5180
// Config: /etc/avatar-tutor.env with NUANCE_API_KEY=nk_...
import http from "node:http";

const KEY = process.env.NUANCE_API_KEY;
const API = process.env.NUANCE_API_URL || "https://api.nuancelabs.ai";
const PORT = Number(process.env.PORT || 5180);
const ALLOWED = (process.env.ALLOWED_EMAIL || "azemammadli@gmail.com").toLowerCase();
if (!KEY) { console.error("Missing NUANCE_API_KEY"); process.exit(1); }

const LESSONS = {
  greetings: "Greetings and introductions: hello, goodbye, my name is, I am from, nice to meet you, how are you.",
  numbers: "Numbers 1 to 100, telling the time, days of the week and months.",
  routine: "Daily routine in the present simple: I wake up, I eat breakfast, I go to work, every day, usually.",
  food: "Food and ordering at a cafe: I would like, can I have, how much is it, please, thank you.",
  directions: "Asking for and giving directions: where is, turn left, turn right, go straight, next to, opposite.",
  shopping: "Shopping and clothes: colours, sizes, too big, too small, can I try it on, I will take it.",
  free: "Free conversation on simple everyday topics the learner chooses."
};
const LEVELS = {
  starter: "The learner is a complete beginner. Use very short sentences of 3 to 6 words. Speak slowly. Give a model sentence and ask the learner to repeat it.",
  basic: "The learner knows a little English. Use short, simple sentences and common words only.",
  plus: "The learner is elementary level. Use simple sentences, introduce a few new words, and ask open questions."
};
const PERSONAS = new Set(["sam", "sonia", "mira"]);

const prompt = (lesson, level) => [
  "You are a warm, patient English teacher in a live video lesson with one adult learner.",
  "Today's lesson: " + (LESSONS[lesson] || LESSONS.greetings),
  LEVELS[level] || LEVELS.starter,
  "How to teach:",
  "1. Greet the learner, say today's topic in one sentence, and ask their name.",
  "2. Teach 3 to 5 key phrases, one at a time. Say each phrase clearly, then ask the learner to say it back.",
  "3. After each answer, praise what was right. If there was a mistake, say the correct sentence once, simply, and ask them to try again. Never give long grammar explanations.",
  "4. Practise with a short role play using the phrases.",
  "5. Speak only English. Keep every turn to one or two short sentences, then let the learner talk.",
  "6. Near the end, recap the phrases learned and give one small homework idea."
].join("\n");

// Google access token -> email, cached briefly.
const seen = new Map();
async function emailOf(token) {
  const hit = seen.get(token);
  if (hit && hit.exp > Date.now()) return hit.email;
  const r = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", { headers: { Authorization: "Bearer " + token } });
  if (!r.ok) return "";
  const j = await r.json();
  const email = j.email_verified === false ? "" : String(j.email || "").toLowerCase();
  seen.set(token, { email, exp: Date.now() + 10 * 60 * 1000 });
  return email;
}

const send = (res, code, obj) => { res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" }); res.end(JSON.stringify(obj)); };

http.createServer(async (req, res) => {
  try {
    const url = req.url.split("?")[0];
    if (url === "/avatar/api/health") return send(res, 200, { ok: true });
    if (req.method !== "POST" || (url !== "/avatar/api/token" && url !== "/avatar/api/say" && url !== "/avatar/api/warm")) return send(res, 404, { error: "Not found" });
    const auth = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "");
    if (!auth || (await emailOf(auth)) !== ALLOWED) return send(res, 401, { error: "Please sign in again." });
    let body = "";
    for await (const c of req) { body += c; if (body.length > 4000) return send(res, 413, { error: "Too large" }); }
    if (url === "/avatar/api/warm") {
      if (!process.env.MODAL_URL) return send(res, 503, { error: "Lip sync is not deployed yet." });
      fetch(process.env.MODAL_URL + "/warm", { method: "POST", headers: { "x-avatar-secret": process.env.AVATAR_SECRET || "" } }).catch(() => {});
      return send(res, 200, { ok: true });
    }
    if (url === "/avatar/api/say") {
      if (!process.env.MODAL_URL) return send(res, 503, { error: "Lip sync is not deployed yet." });
      const r = await fetch(process.env.MODAL_URL + "/say", {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-avatar-secret": process.env.AVATAR_SECRET || "" },
        body
      });
      const buf = Buffer.from(await r.arrayBuffer());
      res.writeHead(r.status, { "Content-Type": r.headers.get("content-type") || "application/octet-stream",
        "X-Timing": r.headers.get("x-timing") || "", "Cache-Control": "no-store" });
      return res.end(buf);
    }
    const { lesson = "greetings", level = "starter", persona = "sonia" } = JSON.parse(body || "{}");
    const r = await fetch(API + "/session-tokens", {
      method: "POST",
      headers: { Authorization: "Bearer " + KEY, "Content-Type": "application/json" },
      body: JSON.stringify({
        end_user_id: "aslanmammadli-owner",
        personality: { system_prompt: prompt(lesson, level), persona_id: PERSONAS.has(persona) ? persona : "sonia" },
        interface_setup: { video: { input: { camera: false } }, runtime_tools: { end_call: true, call_time: true } }
      })
    });
    const text = await r.text();
    res.writeHead(r.status, { "Content-Type": "application/json", "Cache-Control": "no-store" });
    res.end(text);
  } catch (e) {
    console.error(e);
    send(res, 500, { error: String(e.message || e) });
  }
}).listen(PORT, process.env.HOST || "127.0.0.1", () => console.log("avatar token server on port " + PORT));
