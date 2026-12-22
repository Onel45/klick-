'use strict';
/**
 * Finds the strongest short clips inside a long video from its transcript (and loudness).
 * Candidates always start and end on sentence boundaries, are scored by transparent heuristics,
 * and can optionally be re-ranked and titled by Claude when ANTHROPIC_API_KEY is set.
 */
const HOOK_START = /^(what|why|how|who|when|never|stop|don'?t|do you|did you|have you|imagine|here'?s|here is|the (secret|truth|biggest|best|worst|real|one|first)|if you|nobody|no one|everyone|most people|this is|let me|you (need|should|won'?t|can'?t|have to|don'?t)|i (was|had|never|used)|listen|look|so |but )/i;
const EMOTION = /\b(love|hate|amazing|crazy|incredible|insane|mistake|free|money|secret|biggest|best|worst|important|truth|never|always|shocking|powerful|dangerous|easy|hard|fail|win|won|lost|fear|afraid|proud|angry|beautiful|terrible|huge|million|billion|perfect|unbelievable|changed)\b/gi;
const clamp = (v, a = 0, b = 1) => Math.min(b, Math.max(a, v));

function buildSentences(words) {
  const out = []; let cur = [];
  const flush = () => { if (cur.length) { out.push({ words: cur, s: cur[0].s, e: cur[cur.length - 1].e, text: cur.map((w) => w.w).join(' ') }); cur = []; } };
  words.forEach((w, i) => {
    cur.push(w);
    const next = words[i + 1];
    const end = /[.?!…]["')\]]?$/.test(w.w) || (next && next.s - w.e > 0.8) || cur.length >= 45;
    if (end) flush();
  });
  flush();
  return out;
}

function windowFeatures(sents, i, j, energy, opts) {
  const s = sents[i].s, e = sents[j].e, dur = e - s;
  const ws = []; for (let k = i; k <= j; k++) ws.push(...sents[k].words);
  const text = ws.map((w) => w.w).join(' ');
  let gaps = 0; for (let k = 1; k < ws.length; k++) { const g = ws[k].s - ws[k - 1].e; if (g > 1) gaps += g; }
  const spoken = Math.max(1, dur - gaps), dens = ws.length / spoken;
  const first = sents[i].text;
  let hook = 0;
  if (/\?/.test(first)) hook += 0.55;
  if (HOOK_START.test(first)) hook += 0.5;
  if (/\d/.test(first)) hook += 0.2;
  const emo = (text.match(EMOTION) || []).length, bang = (text.match(/[!?]/g) || []).length;
  const emphasis = clamp((emo * 2 + bang) / Math.max(8, ws.length / 6));
  let en = 0.5, enVar = 0;
  if (energy && energy.length) {
    const seg = energy.slice(Math.floor(s), Math.ceil(e)).filter((x) => x > -80);
    if (seg.length > 2) {
      const mean = seg.reduce((a, b) => a + b, 0) / seg.length;
      enVar = Math.sqrt(seg.reduce((a, b) => a + (b - mean) ** 2, 0) / seg.length);
      en = clamp((mean + 45) / 30) * 0.7 + clamp(enVar / 8) * 0.3;
    }
  }
  const ideal = (opts.minLen + opts.maxLen) / 2;
  const f = {
    density: clamp(1 - Math.abs(dens - 2.8) / 2.6), hook: clamp(hook), emphasis, energy: en,
    complete: /[.?!…]["')\]]?$/.test(ws[ws.length - 1].w) ? 1 : 0.6,
    length: clamp(1 - Math.abs(dur - ideal) / ideal),
    pauses: clamp(1 - gaps / Math.max(1, dur) * 3),
  };
  let raw = 0.22 * f.density + 0.24 * f.hook + 0.18 * f.emphasis + 0.16 * f.energy + 0.08 * f.complete + 0.06 * f.length + 0.06 * f.pauses;
  const why = [];
  if (opts.topicTokens && opts.topicTokens.length) {
    const low = text.toLowerCase(), hits = opts.topicTokens.filter((t) => low.includes(t)).length, boost = hits / opts.topicTokens.length;
    raw = 0.5 * raw + 0.5 * boost; if (boost > 0) why.push('Matches your topic');
  }
  if (f.hook >= 0.5) why.push(/\?/.test(first) ? 'Opens with a question' : 'Strong opening line');
  if (f.density >= 0.7) why.push('Fast, dense delivery');
  if (f.emphasis >= 0.4) why.push('Emotional or high-stakes wording');
  if (f.energy >= 0.65) why.push('Lively audio');
  if (f.pauses >= 0.9 && f.complete === 1) why.push('Clean start and finish');
  return { s, e, dur, text, raw, f, why: why.length ? why : ['Self-contained passage'] };
}

const STOP = new Set('about above after again against because before being below between could doing down during each from further have having here himself herself into itself just more most myself once only other ourselves over same should some such than that their theirs them themselves then there these they this those through under until very were what when where which while whom will with would your yours yourself yourselves really going thing things think know like also even much many well still want need dont cant wont gonna kind okay yeah right actually something anything everything people'.split(' '));
function describe(text) {
  const sents = text.split(/(?<=[.?!])\s+/).filter(Boolean);
  let d = sents.slice(0, 2).join(' ');
  if (d.length > 220) d = d.slice(0, 220).replace(/\s+\S*$/, '') + '…';
  return d;
}
function hashtagsOf(text, n = 4) {
  const freq = new Map();
  for (const w of text.toLowerCase().match(/[\p{L}\p{N}']+/gu) || []) { const t = w.replace(/'/g, ''); if (t.length >= 5 && !STOP.has(t)) freq.set(t, (freq.get(t) || 0) + 1); }
  return [...freq.entries()].sort((a, b) => b[1] - a[1] || b[0].length - a[0].length).slice(0, n).map(([t]) => t);
}

function titleOf(text) {
  let t = text.replace(/\s+/g, ' ').trim().replace(/[.,;:!?…"'\s]+$/g, '');
  if (t.length > 64) { t = t.slice(0, 64); t = t.slice(0, t.lastIndexOf(' ') > 30 ? t.lastIndexOf(' ') : 64).replace(/[.,;:\s]+$/g, '') + '…'; }
  return t.charAt(0).toUpperCase() + t.slice(1);
}

/** top non-overlapping candidates by heuristic score */
function heuristicClips(words, { energy = null, minLen = 30, maxLen = 60, count = 5, topic = '' } = {}) {
  if (!words.length) return [];
  const topicTokens = String(topic || '').toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((t) => t.length >= 3);
  const sents = buildSentences(words), cands = [];
  for (let i = 0; i < sents.length; i++) {
    for (let j = i; j < sents.length; j++) {
      const dur = sents[j].e - sents[i].s;
      if (dur > maxLen) break;
      if (dur >= minLen) cands.push(windowFeatures(sents, i, j, energy, { minLen, maxLen, topicTokens }));
    }
  }
  // a video shorter than the minimum still gets its best passages
  if (!cands.length) for (let i = 0; i < sents.length; i++) { let j = i; while (j + 1 < sents.length && sents[j + 1].e - sents[i].s <= maxLen) j++; if (sents[j].e - sents[i].s >= 3) cands.push(windowFeatures(sents, i, j, energy, { minLen, maxLen, topicTokens })); }
  cands.sort((a, b) => b.raw - a.raw);
  const picked = [];
  for (const c of cands) {
    if (picked.length >= count) break;
    if (picked.some((p) => c.s < p.e && c.e > p.s)) continue;
    picked.push(c);
  }
  return picked.map((c) => ({
    start: +c.s.toFixed(2), end: +c.e.toFixed(2), score: Math.round(clamp(c.raw * 1.25 + 0.05) * 100),
    scores: { hook: Math.round(c.f.hook * 100), pace: Math.round((0.6 * c.f.density + 0.4 * c.f.pauses) * 100), emotion: Math.round(c.f.emphasis * 100), energy: Math.round(c.f.energy * 100) },
    title: titleOf(c.text.split(/(?<=[.?!])\s/)[0] || c.text), description: describe(c.text), hashtags: hashtagsOf(c.text), reason: c.why.join(' · '), text: c.text,
  }));
}

/** ask Claude to score and title the heuristic candidates; returns null on any problem so callers fall back */
async function llmRank(cands, count, { topic = '', fetchImpl = fetch, apiKey = process.env.ANTHROPIC_API_KEY, base = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com', model = process.env.KLICK_LLM_MODEL || 'claude-sonnet-5-5' } = {}) {
  if (!apiKey || !cands.length) return null;
  const list = cands.map((c, i) => `#${i} (${Math.round(c.end - c.start)}s)\n${c.text.slice(0, 1800)}`).join('\n\n');
  const prompt = `You pick the best short-form video clips (TikTok, Reels, Shorts) from candidate passages of a longer video.\n\nFor each candidate, judge: does it open with a hook, is it self-contained, does it carry emotion, surprise, a story or a useful takeaway, and would a stranger keep watching?\n\n${topic ? `The creator wants clips about: ${topic}. Strongly prefer candidates that are relevant to this.\n\n` : ''}Choose the best ${count} candidates. Reply with JSON only, no prose, in this exact shape:\n{"clips":[{"id":0,"score":0-100,"title":"max 60 chars, no quotes","reason":"one short sentence","description":"1-2 sentence social post caption","hashtags":["three","to","five"]}]}\nBest first. Use the candidate numbers as id.\n\nCANDIDATES\n\n${list}`;
  try {
    const r = await fetchImpl(base.replace(/\/$/, '') + '/v1/messages', {
      method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model, max_tokens: 1500, messages: [{ role: 'user', content: prompt }] }), signal: AbortSignal.timeout(60000),
    });
    if (!r.ok) return null;
    const j = await r.json();
    const txt = (j.content || []).map((p) => p.text || '').join('');
    const m = txt.match(/\{[\s\S]*\}/); if (!m) return null;
    const arr = JSON.parse(m[0]).clips; if (!Array.isArray(arr)) return null;
    const seen = new Set(), out = [];
    for (const x of arr) {
      const c = cands[+x.id]; if (!c || seen.has(+x.id)) continue; seen.add(+x.id);
      const tags = Array.isArray(x.hashtags) ? x.hashtags.map((h) => String(h).replace(/[^\p{L}\p{N}]/gu, '')).filter(Boolean).slice(0, 6) : [];
      out.push({ ...c, score: Math.round(clamp(+x.score / 100) * 100) || c.score, title: String(x.title || c.title).replace(/["\n]/g, '').slice(0, 70), reason: String(x.reason || c.reason).slice(0, 200), description: String(x.description || c.description).slice(0, 300), hashtags: tags.length ? tags : c.hashtags });
    }
    return out.length ? out.slice(0, count) : null;
  } catch { return null; }
}

async function findClips(words, opts = {}) {
  const count = Math.min(10, Math.max(1, opts.count || 5));
  const wantLLM = !!(opts.apiKey ?? process.env.ANTHROPIC_API_KEY);
  const pool = heuristicClips(words, { ...opts, count: wantLLM ? Math.min(14, count * 2 + 2) : count });
  if (wantLLM) {
    const ranked = await llmRank(pool, count, { topic: opts.topic, ...(opts.llm || {}) });
    if (ranked) return { engine: 'claude', clips: ranked };
  }
  return { engine: 'heuristic', clips: pool.slice(0, count) };
}

module.exports = { buildSentences, heuristicClips, llmRank, findClips, titleOf };
