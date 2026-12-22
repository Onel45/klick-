'use strict';
/**
 * Turns word timings into caption lines, and clip-relative cue lists for the renderer.
 * public/app.js has a browser copy of genCues; keep the two in step.
 */
function genCues(words, a, b, { perCue = 4, maxChars = 26 } = {}) {
  const ws = words.filter((w) => { const m = (w.s + w.e) / 2; return !w.del && m >= a && m <= b; });
  const out = []; let cur = [];
  const flush = () => {
    if (!cur.length) return;
    out.push({ start: cur[0].s, end: cur[cur.length - 1].e, text: cur.map((w) => w.w).join(' '), words: cur.map((w) => ({ w: w.w, s: w.s, e: w.e })) });
    cur = [];
  };
  for (const w of ws) {
    if (cur.length) {
      const prev = cur[cur.length - 1], chars = cur.reduce((n, x) => n + x.w.length + 1, 0) + w.w.length;
      if (cur.length >= perCue || w.s - prev.e > 0.6 || chars > maxChars || /[.?!…]["')\]]?$/.test(prev.w)) flush();
    }
    cur.push(w);
  }
  flush();
  out.forEach((c, i) => { const nx = out[i + 1]; c.end = Math.min(c.end + 0.15, nx ? nx.start - 0.01 : b); if (c.end <= c.start) c.end = c.start + 0.1; });
  return out;
}

/** absolute cues {start,end,text,words} -> cues relative to a clip [a,b] as the render endpoint expects */
function relCues(cues, a, b) {
  const out = [];
  for (const c of cues) {
    if (!String(c.text).trim() || c.end <= a || c.start >= b) continue;
    const o = { s: Math.max(c.start, a) - a, e: Math.min(c.end, b) - a, t: String(c.text).trim() };
    if (c.words && c.words.length) {
      const ws = c.words.filter((w) => { const m = (w.s + w.e) / 2; return m >= a && m <= b; });
      if (!ws.length) continue;
      o.words = ws.map((w) => ({ w: w.w, s: w.s - a, e: w.e - a }));
      o.t = ws.map((w) => w.w).join(' ');
      o.s = Math.max(0, o.words[0].s - 0.05); o.e = Math.min(b - a, o.words[o.words.length - 1].e + 0.15);
    }
    out.push(o);
  }
  return out;
}

module.exports = { genCues, relCues };
