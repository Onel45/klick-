'use strict';
/**
 * B-roll: pick a few moments in a clip, find stock footage for each (Pexels) and hand back files to cut in.
 * Planning uses Claude when ANTHROPIC_API_KEY is set, otherwise keywords from the sentence.
 */
const fs = require('fs');
const path = require('path');
const { Readable } = require('stream');
const { pipeline } = require('stream/promises');

const KEY = () => process.env.PEXELS_API_KEY || '';
const BASE = () => (process.env.PEXELS_BASE_URL || 'https://api.pexels.com').replace(/\/$/, '');
const PIX = () => process.env.PIXABAY_API_KEY || '';
const PIXBASE = () => (process.env.PIXABAY_BASE_URL || 'https://pixabay.com').replace(/\/$/, '');
const enabled = () => !!(KEY() || PIX());

const STOP = new Set('about above after again against also because before being below between could doing down during each even from further going have having here into just kind know like many more most much need other over really same should some something someone still such than that their them then there these they thing things think this those through under until very want were what when where which while will with would your yeah okay actually everything anything people because gonna dont cant wont youre theyre thats instead wrong keep always never every first make made take takes come comes says said work works stuff lots maybe sure better best good great little long today around those'.split(' '));

/** group cues into spoken sentences: [{s,e,text}] */
function sentences(cues) {
  const out = []; let cur = null;
  for (const c of cues) {
    if (cur && (c.s - cur.e > 0.8)) { out.push(cur); cur = null; }
    if (!cur) cur = { s: c.s, e: c.e, text: '' };
    cur.text += (cur.text ? ' ' : '') + c.t; cur.e = c.e;
    if (/[.?!…]["')\]]?$/.test(c.t.trim())) { out.push(cur); cur = null; }
  }
  if (cur) out.push(cur);
  return out;
}

function keywords(text, n = 2) {
  const seen = new Set(), ws = [];
  for (const w of text.toLowerCase().match(/[\p{L}']+/gu) || []) { const t = w.replace(/'/g, ''); if (t.length >= 4 && !STOP.has(t) && !seen.has(t)) { seen.add(t); ws.push(t); } }
  const top = new Set([...ws].filter((w) => !/ly$/.test(w)).sort((a, b) => b.length - a.length).slice(0, n));
  return ws.filter((w) => top.has(w));
}

/** moments for B-roll without any AI: the start of sentences that carry a concrete-looking keyword */
function heuristicPlan(cues, outLen, { minDur = 2.5, maxDur = 4, gap = 4, maxSlots } = {}) {
  const cap = maxSlots ?? Math.max(1, Math.floor(outLen / 7)), slots = [];
  for (const s of sentences(cues)) {
    if (slots.length >= cap) break;
    const s0 = Math.max(s.s + 0.2, 1.8), kw = keywords(s.text);
    if (!kw.length) continue;
    const dur = Math.min(maxDur, Math.max(minDur, s.e - s0));
    if (s0 + dur > outLen - 1) continue;
    const last = slots[slots.length - 1];
    if (last && s0 < last.e + gap) continue;
    slots.push({ s: +s0.toFixed(2), e: +(s0 + dur).toFixed(2), query: kw.join(' ') });
  }
  return slots;
}

function validate(slots, outLen, cap) {
  const out = [];
  for (const x of (Array.isArray(slots) ? slots : []).sort((a, b) => a.s - b.s)) {
    const s = Math.max(1.5, +x.s), e = Math.min(outLen - 0.8, +x.e), q = String(x.query || '').replace(/[^\p{L}\p{N} ]+/gu, ' ').replace(/\s+/g, ' ').trim().slice(0, 60);
    if (!(e - s >= 1.5) || !q) continue;
    if (out.length && s < out[out.length - 1].e + 1.5) continue;
    out.push({ s: +s.toFixed(2), e: +Math.min(e, s + 5).toFixed(2), query: q });
    if (out.length >= cap) break;
  }
  return out;
}

async function llmPlan(cues, outLen, { fetchImpl = fetch, apiKey = process.env.ANTHROPIC_API_KEY, base = process.env.ANTHROPIC_BASE_URL || 'https://api.anthropic.com', model = process.env.KLICK_LLM_MODEL || 'claude-sonnet-5-5' } = {}) {
  if (!apiKey) return null;
  const cap = Math.max(1, Math.floor(outLen / 6));
  const list = sentences(cues).map((s) => `[${s.s.toFixed(1)}-${s.e.toFixed(1)}] ${s.text}`).join('\n');
  const prompt = `You add B-roll (stock footage) to a ${Math.round(outLen)} second short-form video. Below is the spoken transcript with times in seconds.\n\nChoose up to ${cap} moments where a cutaway would make the video more engaging, spaced at least 3 seconds apart. Each lasts 2 to 4 seconds, starts at or after 1.5 s, and ends before ${(outLen - 1).toFixed(1)} s. For each, give a stock-footage search query of 2 to 4 words that describes something concrete and filmable that matches what is being said. Avoid queries about people talking, faces, text, logos, screens or brands.\n\nReply with JSON only: {"broll":[{"start":0,"end":0,"query":"..."}]}\n\nTRANSCRIPT\n${list}`;
  try {
    const r = await fetchImpl(base.replace(/\/$/, '') + '/v1/messages', { method: 'POST', headers: { 'x-api-key': apiKey, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' }, body: JSON.stringify({ model, max_tokens: 800, messages: [{ role: 'user', content: prompt }] }), signal: AbortSignal.timeout(45000) });
    if (!r.ok) return null;
    const txt = ((await r.json()).content || []).map((p) => p.text || '').join('');
    const m = txt.match(/\{[\s\S]*\}/); if (!m) return null;
    const v = validate(JSON.parse(m[0]).broll.map((x) => ({ s: x.start, e: x.end, query: x.query })), outLen, cap);
    return v.length ? v : null;
  } catch { return null; }
}

async function plan(cues, outLen, opts = {}) {
  return (await llmPlan(cues, outLen, opts.llm || {})) || heuristicPlan(cues, outLen, opts);
}

const ORIENT = { '9:16': 'portrait', '4:5': 'portrait', '1:1': 'square', original: 'landscape' };

async function download(link, file, base, fetchImpl) {
  if (link.protocol !== 'https:' && !/^http:/.test(base)) throw new Error('refusing a non-https download');
  if (fs.existsSync(file)) return;
  const d = await fetchImpl(link.href, { signal: AbortSignal.timeout(90000) });
  if (!d.ok || !d.body) throw new Error('stock download failed (' + d.status + ')');
  if ((+d.headers.get('content-length') || 0) > 80 * 1048576) throw new Error('stock file too large');
  const tmp = file + '.part';
  await pipeline(Readable.fromWeb(d.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, file);
}

async function fetchPixabay(query, need, { dir, used, fetchImpl }) {
  const r = await fetchImpl(`${PIXBASE()}/api/videos/?key=${encodeURIComponent(PIX())}&q=${encodeURIComponent(query.slice(0, 100))}&video_type=film&safesearch=true&per_page=10`, { signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('stock search failed (' + r.status + ')');
  const hits = ((await r.json()).hits || []).filter((v) => !used.has('px' + v.id));
  const pick = hits.find((v) => v.duration >= need) || hits[0];
  if (!pick) return null;
  const files = Object.values(pick.videos || {}).filter((f) => f && f.url && f.width && f.height);
  if (!files.length) return null;
  const f = files.sort((a, b) => Math.abs(Math.min(a.width, a.height) - 720) - Math.abs(Math.min(b.width, b.height) - 720))[0];
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `pixabay-${pick.id}.mp4`);
  await download(new URL(f.url), file, PIXBASE(), fetchImpl);
  used.add('px' + pick.id);
  return { file, id: 'px' + pick.id, credit: { user: String(pick.user || 'Pixabay').slice(0, 60), url: /^https:\/\/pixabay\.com\//.test(pick.pageURL || '') ? pick.pageURL : 'https://pixabay.com', src: 'Pixabay' } };
}

/** search stock footage (Pexels, else Pixabay) and download one suitable file. `used` holds video ids already taken by this clip. */
async function fetchFootage(query, ratio, need, { dir, used = new Set(), fetchImpl = fetch } = {}) {
  if (!KEY() && PIX()) return fetchPixabay(query, need, { dir, used, fetchImpl });
  const orientation = ORIENT[ratio] || 'landscape';
  const url = `${BASE()}/videos/search?query=${encodeURIComponent(query)}&orientation=${orientation}&size=medium&per_page=10`;
  const r = await fetchImpl(url, { headers: { Authorization: KEY() }, signal: AbortSignal.timeout(20000) });
  if (!r.ok) throw new Error('stock search failed (' + r.status + ')');
  const vids = ((await r.json()).videos || []).filter((v) => !used.has(v.id));
  const pick = vids.find((v) => v.duration >= need) || vids[0];
  if (!pick) return null;
  const files = (pick.video_files || []).filter((f) => /mp4/.test(f.file_type || '') && f.link && f.width && f.height);
  if (!files.length) return null;
  const goal = orientation === 'landscape' ? 1280 : 720; // the short side we want, roughly
  const f = files.sort((a, b) => Math.abs(Math.min(a.width, a.height) - goal) - Math.abs(Math.min(b.width, b.height) - goal))[0];
  const link = new URL(f.link);
  if (link.protocol !== 'https:' && !/^http:/.test(BASE())) throw new Error('refusing a non-https download');
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `pexels-${pick.id}.mp4`);
  if (!fs.existsSync(file)) {
    const d = await fetchImpl(link.href, { signal: AbortSignal.timeout(90000) });
    if (!d.ok || !d.body) throw new Error('stock download failed (' + d.status + ')');
    const len = +d.headers.get('content-length') || 0;
    if (len > 80 * 1048576) throw new Error('stock file too large');
    const tmp = file + '.part';
    await pipeline(Readable.fromWeb(d.body), fs.createWriteStream(tmp));
    fs.renameSync(tmp, file);
  }
  used.add(pick.id);
  return { file, id: pick.id, credit: { src: 'Pexels', user: String((pick.user && pick.user.name) || 'Pexels').slice(0, 60), url: /^https:\/\/(www\.)?pexels\.com\//.test(pick.url || '') ? pick.url : 'https://www.pexels.com' } };
}

module.exports = { enabled, sentences, keywords, heuristicPlan, validate, llmPlan, plan, fetchFootage };
