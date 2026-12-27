// Runs inside the Meet page. Google does not document this markup, so when notes come back
// empty after a Meet redesign, this file and the selectors in bot.js are what to fix.
export function captureCaptions() {
  if (window.__cap) return;
  const lines = [], seen = new WeakMap();
  window.__cap = lines;
  // Meet rewrites a caption while the person talks and may trim its start. Join old and new text.
  // Punctuation and capitals change as it goes, so the start is compared on letters and digits only.
  const bare = t => t.toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
  const merge = (old, now) => {
    if (bare(now).startsWith(bare(old).slice(0, 14))) return now;
    const k = old.indexOf(now.slice(0, 25));
    return now.length >= 25 && k > 0 ? old.slice(0, k) + now : null;
  };
  const read = () => {
    const box = document.querySelector('[role="region"][aria-label*="aption" i]');
    if (!box) return;
    // One block per speaker turn: the outermost element that holds exactly one avatar.
    for (const img of box.querySelectorAll("img")) {
      let el = img;
      while (el.parentElement && el.parentElement !== box && el.parentElement.querySelectorAll("img").length === 1) el = el.parentElement;
      const t = el.innerText.split("\n").map(x => x.trim()).filter(Boolean);
      if (t.length < 2) continue;
      const who = t[0], text = t.slice(1).join(" ");
      const line = seen.get(img);
      const joined = line && line.who === who ? merge(line.text, text) : null;
      if (joined !== null) line.text = joined;
      else { const n = { who, text, at: Date.now() }; lines.push(n); seen.set(img, n); }
    }
  };
  new MutationObserver(read).observe(document.body, { subtree: true, childList: true, characterData: true });
  read();
}
