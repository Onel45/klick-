'use strict';
/**
 * Cutting logic. Everything here works in "clip time" (seconds from the clip start).
 * A clip is a list of kept segments; cuts (deleted words) and silences are removed from it,
 * and captions are re-timed onto the shortened timeline.
 */
const { UserError } = require('./errors');

function mergeRanges(ranges, gap = 1e-6) {
  const r = ranges.filter((x) => x && x[1] > x[0]).map((x) => [x[0], x[1]]).sort((a, b) => a[0] - b[0]);
  const out = [];
  for (const x of r) {
    const last = out[out.length - 1];
    if (last && x[0] <= last[1] + gap) last[1] = Math.max(last[1], x[1]); else out.push(x);
  }
  return out;
}
function clampRanges(ranges, lo, hi) {
  return ranges.map(([a, b]) => [Math.max(lo, +a), Math.min(hi, +b)]).filter(([a, b]) => Number.isFinite(a) && Number.isFinite(b) && b > a);
}
function invert(ranges, lo, hi) {
  const out = []; let cur = lo;
  for (const [a, b] of mergeRanges(ranges)) { if (a > cur) out.push([cur, a]); cur = Math.max(cur, b); }
  if (cur < hi) out.push([cur, hi]);
  return out;
}

/**
 * @param {number} len clip length
 * @param {number[][]} cuts ranges to remove (clip time)
 * @param {number[][]} silences detected silences (clip time)
 * @returns {{a:number,b:number,off:number}[]} kept segments with their offset on the output timeline
 */
function keepSegments(len, cuts = [], silences = [], opt = {}) {
  const pad = opt.pad ?? 0.12, minKeep = opt.minKeep ?? 0.12, minCut = opt.minCut ?? 0.06;
  const sil = silences.map(([a, b]) => [a + pad, b - pad]).filter(([a, b]) => b - a >= minCut);
  const removed = mergeRanges([...clampRanges(cuts, 0, len), ...clampRanges(sil, 0, len)]);
  let keep = invert(removed, 0, len).filter(([a, b]) => b - a >= minKeep);
  if (!keep.length) throw new UserError('Nothing is left after removing the cuts and silences.');
  let off = 0;
  return keep.map(([a, b]) => { const s = { a, b, off }; off += b - a; return s; });
}
const totalLen = (segs) => segs.reduce((n, s) => n + (s.b - s.a), 0);
const isIdentity = (segs, len) => segs.length === 1 && segs[0].a <= 1e-3 && Math.abs(segs[0].b - len) <= 1e-3;

function findSeg(segs, t) { return segs.find((s) => t >= s.a - 1e-9 && t <= s.b + 1e-9); }
/** map a clip-time point onto the output timeline. bias picks which side of a cut gap a point falls on. */
function mapPoint(segs, t, bias) {
  const s = findSeg(segs, t);
  if (s) return s.off + (t - s.a);
  for (let i = 0; i < segs.length; i++) {
    if (t < segs[i].a) return bias === 'end' ? (i ? segs[i - 1].off + (segs[i - 1].b - segs[i - 1].a) : 0) : segs[i].off;
  }
  const l = segs[segs.length - 1]; return l.off + (l.b - l.a);
}

/**
 * Re-time cues onto the shortened timeline. Cues with words keep only the words that survive.
 * @param {{s:number,e:number,t:string,words?:{w:string,s:number,e:number}[]}[]} cues
 */
function remapCues(cues, segs) {
  const out = [];
  for (const c of cues) {
    if (Array.isArray(c.words) && c.words.length) {
      const kept = [];
      for (const w of c.words) {
        const seg = findSeg(segs, (w.s + w.e) / 2); if (!seg) continue;
        const s = seg.off + (Math.max(w.s, seg.a) - seg.a), e = seg.off + (Math.min(w.e, seg.b) - seg.a);
        kept.push({ w: w.w, s, e: Math.max(e, s + 0.04) });
      }
      if (!kept.length) continue;
      out.push({ s: kept[0].s, e: kept[kept.length - 1].e, t: kept.map((k) => k.w).join(' '), words: kept });
    } else {
      const s = mapPoint(segs, c.s, 'start'), e = mapPoint(segs, c.e, 'end');
      if (e - s >= 0.05) out.push({ s, e, t: c.t });
    }
  }
  return out;
}

/** parse ffmpeg silencedetect output (stderr) */
function parseSilence(stderr, len) {
  const out = []; let open = null;
  for (const line of String(stderr).split('\n')) {
    let m = line.match(/silence_start:\s*(-?[\d.]+)/); if (m) { open = Math.max(0, +m[1]); continue; }
    m = line.match(/silence_end:\s*(-?[\d.]+)/); if (m && open !== null) { out.push([open, +m[1]]); open = null; }
  }
  if (open !== null) out.push([open, len]);
  return out;
}

module.exports = { mergeRanges, clampRanges, invert, keepSegments, totalLen, isIdentity, mapPoint, remapCues, parseSilence };
