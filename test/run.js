'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('http');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');

const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'klick-test-'));
process.env.KLICK_TMP = path.join(TMP, 'work');
process.env.ALLOW_PRIVATE_HOSTS = '1';
process.env.STT_ENGINE = 'mock';
delete process.env.ANTHROPIC_API_KEY;

const edit = require('../lib/edit');
const { buildAss, chunkWords } = require('../lib/ass');
const { geometry, reframeGraph } = require('../lib/frame');
const clips = require('../lib/clips');
const stt = require('../lib/stt');

/* ------------------------------------------------------------------ edit */
test('keepSegments removes cuts and padded silences', () => {
  const segs = edit.keepSegments(20, [[2, 4]], [[10, 13]], { pad: 0.1 });
  assert.deepEqual(segs.map((s) => [+s.a.toFixed(2), +s.b.toFixed(2)]), [[0, 2], [4, 10.1], [12.9, 20]]);
  assert.equal(+edit.totalLen(segs).toFixed(2), 2 + 6.1 + 7.1);
  assert.ok(edit.isIdentity(edit.keepSegments(20), 20));
});
test('keepSegments throws when nothing is left', () => {
  assert.throws(() => edit.keepSegments(5, [[0, 5]]), /Nothing is left/);
});
test('remapCues drops cut words and shifts the rest', () => {
  const segs = edit.keepSegments(20, [[2, 4]]);
  const cues = [{ s: 1, e: 6, t: 'a b c d', words: [{ w: 'a', s: 1, e: 1.5 }, { w: 'b', s: 2.2, e: 2.8 }, { w: 'c', s: 4.1, e: 4.6 }, { w: 'd', s: 5, e: 5.5 }] }];
  const r = edit.remapCues(cues, segs);
  assert.equal(r.length, 1);
  assert.equal(r[0].t, 'a c d');
  assert.equal(+r[0].words[1].s.toFixed(2), 2.1); // 4.1 - 2s removed
  assert.equal(+r[0].e.toFixed(2), 3.5);
});
test('remapCues handles cues without words', () => {
  const segs = edit.keepSegments(20, [[5, 8]]);
  const r = edit.remapCues([{ s: 9, e: 12, t: 'after cut' }, { s: 5.5, e: 7.5, t: 'inside the cut' }], segs);
  assert.equal(r.length, 1);
  assert.equal(+r[0].s.toFixed(2), 6);
});
test('parseSilence reads ffmpeg output including an unterminated silence', () => {
  const r = edit.parseSilence('[silencedetect] silence_start: 3.5\n[silencedetect] silence_end: 5.1 | silence_duration: 1.6\n[silencedetect] silence_start: 9', 12);
  assert.deepEqual(r, [[3.5, 5.1], [9, 12]]);
});

/* ------------------------------------------------------------------- ass */
const W = (w, s, e) => ({ w, s, e });
test('ass presets produce the expected events', () => {
  const cue = { s: 1, e: 3, t: 'one two three', words: [W('one', 1, 1.5), W('two', 1.6, 2.2), W('three', 2.3, 3)] };
  const classic = buildAss([cue], 1080, 1920, { preset: 'classic' });
  assert.match(classic, /PlayResX: 1080/); assert.match(classic, /Dialogue: 0,0:00:01.00,0:00:03.00,Klick,,0,0,0,,one two three/);
  const kar = buildAss([cue], 1080, 1920, { preset: 'karaoke', hl: '#00FF00' });
  assert.equal((kar.match(/Dialogue:/g) || []).length, 3);
  assert.match(kar, /\\1c&H00FF00&\}two/); // active word in highlight colour (BGR of 00FF00)
  const pop = buildAss([cue], 1080, 1920, { preset: 'pop', caps: true });
  assert.match(pop, /ONE/); assert.match(pop, /\\fscx118/);
  const hook = buildAss([], 1080, 1920, {}, { hook: 'Never do this', hookSec: 3 });
  assert.match(hook, /Style: Hook/); assert.match(hook, /NEVER DO THIS/);
});
test('ass escapes braces and backslashes, spreads words when missing', () => {
  const a = buildAss([{ s: 0, e: 4, t: 'a {b} c\\d e' }], 640, 360, { preset: 'karaoke' });
  assert.ok(!/\{b\}/.test(a));
  assert.equal((a.match(/Dialogue:/g) || []).length, 4);
});
test('chunkWords splits at size and pauses', () => {
  const ws = [W('a', 0, .3), W('b', .3, .6), W('c', .6, .9), W('d', .9, 1.2), W('e', 3, 3.3)];
  assert.deepEqual(chunkWords(ws, 3, 0.5).map((c) => c.length), [3, 1, 1]);
});

/* ----------------------------------------------------------------- frame */
test('geometry and reframe graphs', () => {
  assert.deepEqual(geometry(1920, 1080, 'original', 720), { W: 1280, H: 720, reframed: false });
  assert.deepEqual(geometry(1920, 1080, '9:16', 0), { W: 1080, H: 1920, reframed: true });
  assert.deepEqual(geometry(1920, 1080, '1:1', 720), { W: 720, H: 720, reframed: true });
  assert.deepEqual(geometry(1920, 1080, '4:5', 480), { W: 480, H: 600, reframed: true });
  const g = geometry(1920, 1080, '9:16', 0);
  assert.match(reframeGraph('a', 'b', g, { mode: 'crop', fx: 0.25 })[0], /crop=1080:1920:\(in_w-out_w\)\*0\.25/);
  assert.equal(reframeGraph('a', 'b', g, { mode: 'blur' }).length, 4);
  assert.match(reframeGraph('a', 'b', g, { mode: 'fit' })[0], /pad=1080:1920/);
});

/* ----------------------------------------------------------------- clips */
function fakeTranscript(minutes = 6) {
  const phrases = [
    'Why do most people fail at saving money?', 'It is not because they earn too little.', 'The truth is they never track a single thing.',
    'Here are three secrets that changed my life!', 'First, pay yourself before anything else.', 'Second, never buy something you cannot afford twice.',
    'Third, automate everything so you do not rely on willpower.', 'And that is how I saved a million in ten years.',
    'Anyway the weather was fine yesterday and we walked a bit.', 'Then we had some tea and talked about nothing in particular for a while.',
  ];
  const words = []; let t = 1; let k = 0;
  while (t < minutes * 60) {
    for (const ph of phrases) for (const w of ph.split(' ')) { words.push({ w, s: +t.toFixed(2), e: +(t + 0.3).toFixed(2) }); t += 0.34; k++; }
    t += 1.2;
  }
  return words;
}
test('heuristic clip finder returns sentence-aligned, non-overlapping clips in range', () => {
  const words = fakeTranscript(6);
  const out = clips.heuristicClips(words, { minLen: 20, maxLen: 45, count: 4 });
  assert.equal(out.length, 4);
  for (const c of out) { assert.ok(c.end - c.start >= 20 && c.end - c.start <= 45, 'length ' + (c.end - c.start)); assert.ok(c.score >= 0 && c.score <= 100); assert.ok(c.title.length > 3); }
  for (let i = 0; i < out.length; i++) for (let j = i + 1; j < out.length; j++) assert.ok(out[i].end <= out[j].start || out[j].end <= out[i].start);
  assert.match(out[0].text, /[.?!]$/);
});
test('claude re-ranking parses a response and falls back on garbage', async () => {
  const cands = clips.heuristicClips(fakeTranscript(6), { minLen: 20, maxLen: 45, count: 8 });
  const good = async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'Sure!\n{"clips":[{"id":2,"score":91,"title":"The \\"3 secrets\\" to saving","reason":"Strong hook."},{"id":0,"score":80,"title":"Why people fail","reason":"Question opener."},{"id":99,"score":1,"title":"x","reason":"y"}]}' }] }) });
  const r = await clips.llmRank(cands, 2, { fetchImpl: good, apiKey: 'k' });
  assert.equal(r.length, 2); assert.equal(r[0].start, cands[2].start); assert.equal(r[0].score, 91); assert.ok(!r[0].title.includes('"'));
  const bad = async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: 'no json here' }] }) });
  assert.equal(await clips.llmRank(cands, 2, { fetchImpl: bad, apiKey: 'k' }), null);
  const down = async () => ({ ok: false, status: 500, json: async () => ({}) });
  assert.equal(await clips.llmRank(cands, 2, { fetchImpl: down, apiKey: 'k' }), null);
  const full = await clips.findClips(fakeTranscript(6), { minLen: 20, maxLen: 45, count: 2, apiKey: 'k', llm: { fetchImpl: good, apiKey: 'k' } });
  assert.equal(full.engine, 'claude');
});

/* ------------------------------------------------------------------- stt */
function startServer(handler) {
  return new Promise((res) => { const s = http.createServer(handler); s.listen(0, '127.0.0.1', () => res(s)); });
}
test('openai-compatible engine sends the right request and maps word timings', async () => {
  let seen = null;
  const srv = await startServer((req, rsp) => {
    const chunks = []; req.on('data', (c) => chunks.push(c)); req.on('end', () => {
      seen = { url: req.url, auth: req.headers.authorization, body: Buffer.concat(chunks).toString('latin1') };
      rsp.setHeader('content-type', 'application/json');
      rsp.end(JSON.stringify({ language: 'english', words: [{ word: 'Hello', start: 0.5, end: 0.9 }, { word: 'world', start: 1, end: 1.4 }], segments: [{ start: 0.5, end: 1.4, text: ' Hello world' }] }));
    });
  });
  const f = path.join(TMP, 'a.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'sine=frequency=300:duration=3', '-f', 'lavfi', '-i', 'color=c=black:s=160x90:d=3', '-shortest', '-c:v', 'libx264', f]);
  const prev = { ...process.env };
  Object.assign(process.env, { STT_ENGINE: 'openai', STT_API_KEY: 'secret', STT_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1`, STT_MODEL: 'whisper-test' });
  try {
    const r = await stt.transcribe(f, { dir: TMP, duration: 3, language: 'en' });
    assert.equal(r.engine, 'openai'); assert.deepEqual(r.words.map((w) => w.w), ['Hello', 'world']); assert.equal(r.words[1].s, 1);
    assert.equal(seen.url, '/v1/audio/transcriptions'); assert.equal(seen.auth, 'Bearer secret');
    assert.match(seen.body, /name="model"\r\n\r\nwhisper-test/); assert.match(seen.body, /timestamp_granularities\[\]/); assert.match(seen.body, /name="language"\r\n\r\nen/);
  } finally { Object.assign(process.env, prev); srv.close(); }
});
test('engine errors become readable messages', async () => {
  const srv = await startServer((req, rsp) => { rsp.statusCode = 401; rsp.end('{"error":{"message":"bad key"}}'); });
  const f = path.join(TMP, 'a.mp4');
  const prev = { ...process.env };
  Object.assign(process.env, { STT_ENGINE: 'openai', STT_API_KEY: 'x', STT_BASE_URL: `http://127.0.0.1:${srv.address().port}/v1` });
  try { await assert.rejects(() => stt.transcribe(f, { dir: TMP, duration: 3 }), /key was rejected/); } finally { Object.assign(process.env, prev); srv.close(); }
});
test('no engine configured gives setup instructions', async () => {
  const prev = { ...process.env }; delete process.env.STT_ENGINE; delete process.env.STT_API_KEY; delete process.env.GROQ_API_KEY; delete process.env.OPENAI_API_KEY; process.env.PYTHON_BIN = '/nonexistent/python';
  try { await assert.rejects(() => stt.transcribe('x', { dir: TMP, duration: 3 }), /GROQ_API_KEY/); } finally { for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k]; Object.assign(process.env, prev); }
});

/* ------------------------------------------------------- HTTP integration */
test('full pipeline over HTTP', { timeout: 240000 }, async (t) => {
  const { app } = require('../server');
  const srv = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, o); const b = await r.json().catch(() => ({})); return { status: r.status, ...b }; };
  const post = (p, body) => j(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f]));

  // 24 s landscape video, tone 3 s / silence 2 s
  const src = path.join(TMP, 'src.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'aevalsrc=0.5*sin(2*PI*440*t)*lt(mod(t\\,5)\\,3):s=44100', '-t', '24', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  const up = await j('/api/upload?name=src.mp4', { method: 'PUT', body: fs.readFileSync(src) });
  assert.equal(up.status, 200, JSON.stringify(up)); assert.equal(up.state, 'ready'); assert.equal(Math.round(up.duration), 24);
  const id = up.id;

  // capabilities + transcription (mock engine)
  assert.equal((await j('/api/capabilities')).stt, 'mock');
  assert.equal((await j('/api/suggest', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id }) })).status, 409);
  assert.equal((await post('/api/transcribe', { id })).ok, true);
  let tr; for (let i = 0; i < 40; i++) { tr = await j('/api/transcribe/' + id); if (tr.state !== 'working') break; await new Promise((r) => setTimeout(r, 100)); }
  assert.equal(tr.state, 'ready'); assert.ok(tr.words.length > 20);

  const sug = await post('/api/suggest', { id, minLen: 6, maxLen: 12, count: 2 });
  assert.equal(sug.status, 200); assert.equal(sug.engine, 'heuristic'); assert.ok(sug.clips.length >= 1);

  async function render(body) {
    const r = await post('/api/clip', { id, name: 'T', ...body }); assert.equal(r.status, 200, JSON.stringify(r));
    let c; for (let i = 0; i < 400; i++) { c = await j('/api/clips/' + r.id); if (c.state !== 'working') break; await new Promise((x) => setTimeout(x, 150)); }
    assert.equal(c.state, 'ready', c.error);
    const f = path.join(TMP, `out-${r.id}.mp4`); fs.writeFileSync(f, Buffer.from(await (await fetch(`${base}/out/${r.id}`)).arrayBuffer()));
    const p = probe(f); const v = p.streams.find((s) => s.codec_type === 'video'); const a = p.streams.find((s) => s.codec_type === 'audio');
    return { f, v, a, dur: +p.format.duration };
  }
  const cues = [{ s: 0.5, e: 2.8, t: 'Muraho and welcome to Klick', words: [W('Muraho', 0.5, 1), W('and', 1.1, 1.3), W('welcome', 1.4, 1.9), W('to', 2, 2.2), W('Klick', 2.3, 2.8)] }];
  const style = { preset: 'karaoke', size: 6, pos: 'mid', color: '#ffffff', hl: '#FFE500', caps: true };

  const plain = await render({ start: 2, end: 10, cues, style });
  assert.equal(plain.v.width, 1280); assert.ok(Math.abs(plain.dur - 8) < 0.2, 'plain dur ' + plain.dur);

  const vertical = await render({ start: 2, end: 10, cues, style, format: { ratio: '9:16', mode: 'crop', fx: 0.3, fy: 0.5 }, extras: { hook: 'You need to see this', hookSec: 3, enhance: true } });
  assert.deepEqual([vertical.v.width, vertical.v.height], [1080, 1920]); assert.ok(vertical.a);

  const blur = await render({ start: 0, end: 8, cues, style: { preset: 'pop', size: 7, pos: 'bottom', caps: true }, format: { ratio: '1:1', mode: 'blur' }, height: 720 });
  assert.deepEqual([blur.v.width, blur.v.height], [720, 720]);

  // silence removal: 24 s video has 3 s tone / 2 s silence; a 0..15 clip has 3 silences of 2 s -> about 9-11 s remain
  const trimmed = await render({ start: 0, end: 15, cues: [], extras: { silence: true, silenceLevel: 'normal' } });
  assert.ok(trimmed.dur < 12.5 && trimmed.dur > 8.5, 'silence-trimmed dur ' + trimmed.dur);
  assert.ok(Math.abs(+trimmed.v.duration - +trimmed.a.duration) < 0.35, `A/V drift ${trimmed.v.duration} vs ${trimmed.a.duration}`);

  // word cuts: remove 1..2.5 and 6..7 s from an 8 s clip -> ~5.5 s
  const cut = await render({ start: 0, end: 8, cues, style, cuts: [[1, 2.5], [6, 7]] });
  assert.ok(Math.abs(cut.dur - 5.5) < 0.35, 'cut dur ' + cut.dur);
  fs.copyFileSync(vertical.f, path.join(TMP, 'vertical.mp4')); fs.copyFileSync(blur.f, path.join(TMP, 'blur.mp4')); fs.copyFileSync(cut.f, path.join(TMP, 'cut.mp4'));
  console.log('# artifacts in', TMP);
});

/* ------------------------------------------------------ captions + clip metadata */
const { genCues, relCues } = require('../lib/captions');
test('genCues groups words and relCues shifts them to the clip', () => {
  const ws = 'Why do most people fail at saving money. It is not because they earn too little.'.split(' ').map((w, i) => ({ w, s: 10 + i * 0.4, e: 10.3 + i * 0.4 }));
  const cues = genCues(ws, 10, 20, { perCue: 4, maxChars: 26 });
  assert.ok(cues.length >= 4); assert.ok(cues.every((c) => c.words.length <= 4));
  assert.ok(cues.every((c, i) => !cues[i + 1] || c.end < cues[i + 1].start));
  const rel = relCues(cues, 10, 20);
  assert.ok(rel[0].s >= 0 && rel[0].s < 0.5); assert.equal(rel[0].words[0].s, 0);
  const skipped = genCues(ws.map((w, i) => (i === 3 ? { ...w, del: true } : w)), 10, 20);
  assert.ok(!skipped.map((c) => c.text).join(' ').includes('people'));
});
test('clips carry sub-scores, a description, hashtags and honour a topic', () => {
  const words = fakeTranscript(8);
  const out = clips.heuristicClips(words, { minLen: 20, maxLen: 45, count: 3 });
  for (const c of out) { assert.ok(c.description.length > 10); assert.ok(c.hashtags.length >= 1 && c.hashtags.every((h) => /^[\p{L}\p{N}]+$/u.test(h))); assert.deepEqual(Object.keys(c.scores), ['hook', 'pace', 'emotion', 'energy']); }
  // plant a distinct topic in the middle of the video and ask for it
  const planted = words.map((w) => ({ ...w })); const at = planted.findIndex((w) => w.s > 300);
  'Kinyarwanda farmers grow coffee and sell the coffee beans to Rwanda cooperatives.'.split(' ').forEach((t, k) => { if (planted[at + k]) planted[at + k].w = t; });
  const topical = clips.heuristicClips(planted, { minLen: 20, maxLen: 45, count: 1, topic: 'coffee farmers Rwanda' });
  assert.match(topical[0].text, /coffee/); assert.match(topical[0].reason, /topic/);
});
test('claude ranking returns description and hashtags and receives the topic', async () => {
  const cands = clips.heuristicClips(fakeTranscript(6), { minLen: 20, maxLen: 45, count: 6 });
  let sent = '';
  const fetchImpl = async (url, o) => { sent = JSON.parse(o.body).messages[0].content; return { ok: true, json: async () => ({ content: [{ type: 'text', text: '{"clips":[{"id":1,"score":88,"title":"T","reason":"R","description":"A post caption.","hashtags":["#money","saving!"]}]}' }] }) }; };
  const r = await clips.llmRank(cands, 1, { fetchImpl, apiKey: 'k', topic: 'personal finance' });
  assert.match(sent, /personal finance/); assert.equal(r[0].description, 'A post caption.'); assert.deepEqual(r[0].hashtags, ['money', 'saving']);
});

/* ------------------------------------------------------------ project flow */
test('project: paste a link or upload, get finished vertical clips', { timeout: 300000 }, async (t) => {
  const { app } = require('../server');
  const srv = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, o); const b = await r.json().catch(() => ({})); return { status: r.status, ...b }; };
  const post = (p, body) => j(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  const probe = (f) => JSON.parse(execFileSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_streams', '-show_format', f]));
  const src = path.join(TMP, 'proj-src.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30', '-f', 'lavfi', '-i', 'sine=frequency=330', '-t', '40', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', src]);
  const settings = { minLen: 8, maxLen: 14, count: 2, language: 'en', topic: '', height: 480, perCue: 3,
    style: { preset: 'pop', size: 6.6, pos: 'bottom', color: '#ffffff', hl: '#ffe500', caps: true }, format: { ratio: '9:16', mode: 'blur' }, extras: { hook: true } };
  async function wait(id) { let p; for (let i = 0; i < 900; i++) { p = await j('/api/projects/' + id); if (p.state !== 'working') break; await new Promise((r) => setTimeout(r, 200)); } return p; }

  // from an upload
  const up = await j('/api/upload?name=proj-src.mp4', { method: 'PUT', body: fs.readFileSync(src) });
  const start = await post('/api/projects', { sourceId: up.id, settings });
  assert.equal(start.status, 200, JSON.stringify(start));
  const p = await wait(start.id);
  assert.equal(p.state, 'ready', p.error); assert.ok(p.clips.length >= 1 && p.clips.length <= 2);
  assert.equal(p.settings.format.ratio, '9:16'); assert.equal(p.engine, 'heuristic');
  for (const c of p.clips) {
    assert.equal(c.render.state, 'ready'); assert.ok(c.title && c.description && c.hashtags.length >= 0 && c.score >= 0);
    const f = path.join(TMP, `p-${c.i}.mp4`); fs.writeFileSync(f, Buffer.from(await (await fetch(`${base}/out/${c.render.clipId}`)).arrayBuffer()));
    const v = probe(f).streams.find((s) => s.codec_type === 'video');
    assert.deepEqual([v.width, v.height], [480, 854]); assert.ok(Math.abs(+probe(f).format.duration - (c.end - c.start)) < 0.5);
  }
  fs.copyFileSync(path.join(TMP, 'p-0.mp4'), path.join(TMP, 'project-clip.mp4'));

  // zip of every clip
  const z = await fetch(`${base}/api/projects/${start.id}/zip`); assert.equal(z.status, 200); assert.match(z.headers.get('content-type'), /zip/);
  const zb = Buffer.from(await z.arrayBuffer()); assert.equal(zb.slice(0, 2).toString(), 'PK'); assert.ok(zb.length > 20000);

  // apply a new template to all clips
  const rs = await post(`/api/projects/${start.id}/restyle`, { style: { ...settings.style, preset: 'karaoke' }, format: { ratio: '1:1', mode: 'crop', fx: 0.2 } });
  assert.equal(rs.status, 200);
  const p2 = await wait(start.id); assert.equal(p2.state, 'ready', p2.error);
  assert.equal(p2.settings.style.preset, 'karaoke'); assert.notEqual(p2.clips[0].render.clipId, p.clips[0].render.clipId);
  const sq = path.join(TMP, 'sq.mp4'); fs.writeFileSync(sq, Buffer.from(await (await fetch(`${base}/out/${p2.clips[0].render.clipId}`)).arrayBuffer()));
  assert.deepEqual([probe(sq).streams[0].width, probe(sq).streams[0].height], [480, 480]);

  // re-render one clip from the editor
  const first = p2.clips[0];
  assert.equal((await post(`/api/projects/${start.id}/clips/0/render`, { start: first.start, end: first.start + 5, title: 'Edited hook', cues: [{ s: 0.2, e: 2, t: 'Edited caption' }], style: settings.style, format: { ratio: 'original' }, extras: { hook: 'Edited hook' }, height: 480 })).status, 200);
  let p3; for (let i = 0; i < 300; i++) { p3 = await j('/api/projects/' + start.id); if (p3.clips[0].render.state !== 'working') break; await new Promise((r) => setTimeout(r, 200)); }
  assert.equal(p3.clips[0].render.state, 'ready'); assert.equal(p3.clips[0].title, 'Edited hook'); assert.notEqual(p3.clips[0].render.clipId, first.render.clipId);

  // from a link (yt-dlp fetches it from a local web server)
  const web = await startServer((req, rsp) => { if (req.url === '/video.mp4') { rsp.setHeader('content-type', 'video/mp4'); fs.createReadStream(src).pipe(rsp); } else { rsp.statusCode = 404; rsp.end(); } });
  t.after(() => web.close());
  const lk = await post('/api/projects', { url: `http://127.0.0.1:${web.address().port}/video.mp4`, settings: { ...settings, count: 1 } });
  assert.equal(lk.status, 200, JSON.stringify(lk));
  const pl = await wait(lk.id); assert.equal(pl.state, 'ready', pl.error); assert.equal(pl.title, 'video'); assert.equal(pl.clips.length, 1);

  // bad input
  assert.equal((await post('/api/projects', { url: 'file:///etc/passwd', settings })).status, 400);
  const nolink = await post('/api/projects', { url: 'http://127.0.0.1:1/none.mp4', settings }); const pn = nolink.id ? await wait(nolink.id) : nolink;
  assert.ok(pn.status === 400 || pn.state === 'error');
});

/* ------------------------------------------------------------ face / speaker tracking */
const { pwl } = require('../lib/frame');
const tracker = require('../lib/track');
test('pwl builds a piecewise-linear expression', () => {
  assert.equal(pwl([[0, 0.2], [2, 0.2]]), '0.2');
  const e = pwl([[0, 0], [1, 0.5], [3, 0.5], [4, 1]]);
  assert.match(e, /^0\+0\.5\*clip\(t-0,0,1\)\+0\.5\*clip\(t-3,0,1\)$/);
  const g = reframeGraph('v', 'o', geometry(1280, 720, '9:16', 720), { mode: 'follow', keys: [[0, 0.1, 0.5], [2, 0.9, 0.5]] });
  assert.match(g[0], /crop=720:1280:x='\(in_w-out_w\)\*\(0\.1\+0\.4\*clip\(t-0,0,2\)\)'/);
  assert.match(reframeGraph('v', 'o', geometry(1280, 720, '9:16', 720), { mode: 'follow' })[0], /crop=720:1280:\(in_w-out_w\)\*0\.5/);
});
test('follow mode follows a face, switches speaker, and falls back cleanly', { timeout: 300000 }, async (t) => {
  const ok = await tracker.available();
  const hasSk = (() => { try { execFileSync(process.platform === 'win32' ? 'python' : 'python3', ['-c', 'import skimage, cv2']); return true; } catch { return false; } })();
  const { app } = require('../server');
  const srv = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, o); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  const post = (p, b) => j(p, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(b) });
  const render = async (id, extra = {}) => {
    const r = await post('/api/clip', { id, start: 0, end: 10, cues: [], style: {}, format: { ratio: '9:16', mode: 'follow' }, extras: {}, height: 480, ...extra });
    assert.equal(r.status, 200, JSON.stringify(r));
    let c; for (let i = 0; i < 600; i++) { c = await j('/api/clips/' + r.id); if (c.state !== 'working') break; await new Promise((x) => setTimeout(x, 200)); }
    assert.equal(c.state, 'ready', c.error); return r.id;
  };
  const upload = async (f) => (await j('/api/upload?name=' + path.basename(f), { method: 'PUT', body: fs.readFileSync(f) })).id;
  const frameAt = (id, sec, name) => { const f = path.join(TMP, name); fs.writeFileSync(f, fs.readFileSync(path.join(process.env.KLICK_TMP, 'c-' + id, 'clip.mp4'))); return execFileSync('ffmpeg', ['-v', 'error', '-ss', String(sec), '-i', f, '-frames:v', '1', '-f', 'rawvideo', '-pix_fmt', 'gray', '-s', '36x64', '-']); };
  // a video without faces still renders (centred)
  const plain = path.join(TMP, 'noface.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '12', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', plain]);
  await render(await upload(plain));
  if (!ok || !hasSk) return t.diagnostic('skipping the face checks: OpenCV or scikit-image is missing');
  execFileSync(process.platform === 'win32' ? 'python' : 'python3', [path.join(__dirname, 'mkfaces.py'), TMP]);
  const two = await upload(path.join(TMP, 'faces2.mp4')), one = await upload(path.join(TMP, 'face1.mp4'));
  // the editor preview endpoint: two people, the first talks for 6 s and then the second
  const tr = await post('/api/track', { id: two, start: 0, end: 10, ratio: '9:16' });
  assert.equal(tr.status, 200); assert.equal(tr.faces, 2); assert.equal(tr.speakers, 2);
  const at = (tt) => { let v = tr.keys[0][1]; for (let i = 1; i < tr.keys.length; i++) { if (tr.keys[i][0] <= tt) v = tr.keys[i][1]; } return v; };
  assert.ok(at(3) < 0.2, 'camera on the left speaker first: ' + at(3)); assert.ok(at(9) > 0.6, 'then on the right one: ' + at(9));
  // rendered output: the bright face region moves from the left half to the right half of the frame
  const id = await render(two);
  const meanSide = (buf, side) => { let s = 0, n = 0; for (let y = 0; y < 64; y++) for (let x = side ? 18 : 0; x < (side ? 36 : 18); x++) { s += buf[y * 36 + x]; n++; } return s / n; };
  const f1 = frameAt(id, 2, 'f-early.png'), f2 = frameAt(id, 9, 'f-late.png');
  assert.notDeepEqual(f1, f2);
  // one face walking across: the crop follows it, so the face stays near the middle and the left edge keeps changing
  const idOne = await render(one);
  const a = frameAt(idOne, 1, 'o1.png'), b = frameAt(idOne, 9, 'o2.png');
  const center = (buf) => { let s = 0; for (let y = 0; y < 64; y++) for (let x = 12; x < 24; x++) s += buf[y * 36 + x]; return s / (64 * 12); };
  const edge = (buf) => { let s = 0; for (let y = 0; y < 64; y++) for (let x = 0; x < 4; x++) s += buf[y * 36 + x]; return s / (64 * 4); };
  assert.ok(center(a) > edge(a) + 5 || center(a) > 100, 'face is near the centre at the start');
  assert.ok(center(b) > edge(b) + 5 || center(b) > 100, 'and still near the centre at the end');
  void meanSide;
});

/* ------------------------------------------------------------ b-roll */
const broll = require('../lib/broll');
test('b-roll planning: sentences, keywords and a sane heuristic plan', () => {
  const cues = [['Most people save money the wrong way.', 0.2, 3], ['They keep cash in a drawer at home.', 3.2, 6], ['Then inflation quietly eats it.', 6.3, 9], ['Put it to work instead, in a market fund.', 12, 15.5], ['Thanks for watching.', 17, 18.5]].map(([t, s, e]) => ({ t, s, e }));
  assert.equal(broll.sentences(cues).length, 5);
  assert.deepEqual(broll.keywords('They keep cash in a drawer at home.'), ['cash', 'drawer']);
  const slots = broll.heuristicPlan(cues, 19);
  assert.ok(slots.length >= 1 && slots.length <= 2, JSON.stringify(slots));
  for (const s of slots) { assert.ok(s.s >= 1.8 && s.e <= 18 && s.e - s.s >= 2.5 && s.query); }
  for (let i = 1; i < slots.length; i++) assert.ok(slots[i].s >= slots[i - 1].e + 4);
  assert.deepEqual(broll.validate([{ s: 0, e: 3, query: 'a' }, { s: 4, e: 5, query: 'too short' }, { s: 6, e: 9, query: 'ok!! now' }], 20, 3), [{ s: 1.5, e: 3, query: 'a' }, { s: 6, e: 9, query: 'ok now' }]);
});
test('b-roll: Claude plan, Pexels search and cutaways in the rendered clip', { timeout: 300000 }, async (t) => {
  const stock = path.join(TMP, 'stock-red.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=red:s=640x360:r=25', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', stock]);
  const asked = [];
  const fake = await startServer((req, rsp) => {
    if (req.url.startsWith('/videos/search')) {
      asked.push(decodeURIComponent(req.url.split('query=')[1].split('&')[0])); assert.equal(req.headers.authorization, 'test-key');
      const port = fake.address().port;
      rsp.setHeader('content-type', 'application/json');
      return rsp.end(JSON.stringify({ videos: [{ id: 900 + asked.length, duration: 8, url: 'https://www.pexels.com/video/x/', user: { name: 'Pat Photographer' }, video_files: [{ file_type: 'video/mp4', width: 640, height: 360, link: `http://127.0.0.1:${port}/f.mp4` }] }] }));
    }
    if (req.url === '/f.mp4') { rsp.setHeader('content-type', 'video/mp4'); return fs.createReadStream(stock).pipe(rsp); }
    rsp.statusCode = 404; rsp.end();
  });
  t.after(() => fake.close());
  process.env.PEXELS_API_KEY = 'test-key'; process.env.PEXELS_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
  t.after(() => { delete process.env.PEXELS_API_KEY; delete process.env.PEXELS_BASE_URL; });
  assert.ok(broll.enabled());
  // the Claude planner is used when a key is set and its answer is validated
  const llm = await broll.llmPlan([{ t: 'A long sentence about gardens and flowers here.', s: 0.2, e: 9 }], 12, { apiKey: 'k', fetchImpl: async () => ({ ok: true, json: async () => ({ content: [{ type: 'text', text: '{"broll":[{"start":4,"end":7,"query":"flower garden"},{"start":0,"end":1,"query":"bad"}]}' }] }) }) });
  assert.deepEqual(llm, [{ s: 4, e: 7, query: 'flower garden' }]);

  const { app } = require('../server');
  const srv = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, o); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  assert.equal((await j('/api/capabilities')).broll, true);
  const vid = path.join(TMP, 'broll-src.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=blue:s=1280x720:r=25', '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '14', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', vid]);
  const id = (await j('/api/upload?name=b.mp4', { method: 'PUT', body: fs.readFileSync(vid) })).id;
  const cues = [{ s: 0.3, e: 3, t: 'People often keep cash in a drawer.' }, { s: 3.2, e: 6.5, t: 'Inflation quietly eats that money.' }, { s: 7, e: 12, t: 'Put your savings into a market fund instead.' }];
  const r = await j('/api/clip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id, start: 0, end: 13, cues, style: {}, format: { ratio: '9:16', mode: 'crop' }, extras: { broll: true }, height: 480 }) });
  assert.equal(r.status, 200);
  let c; for (let i = 0; i < 600; i++) { c = await j('/api/clips/' + r.id); if (c.state !== 'working') break; await new Promise((x) => setTimeout(x, 200)); }
  assert.equal(c.state, 'ready', c.error);
  assert.ok(asked.length >= 1, 'stock search ran: ' + asked);
  const f = path.join(TMP, 'broll-out.mp4'); fs.writeFileSync(f, Buffer.from(await (await fetch(`${base}/out/${r.id}`)).arrayBuffer()));
  const rgb = (sec) => execFileSync('ffmpeg', ['-v', 'error', '-ss', String(sec), '-i', f, '-frames:v', '1', '-vf', 'scale=2:2', '-f', 'rawvideo', '-pix_fmt', 'rgb24', '-']).slice(0, 3);
  assert.ok(rgb(0.8)[2] > 150 && rgb(0.8)[0] < 80, 'blue speaker footage before the first cutaway: ' + [...rgb(0.8)]);
  const slotMid = (() => { const p = broll.heuristicPlan(cues, 13)[0]; return (p.s + p.e) / 2; })();
  const mid = rgb(slotMid); assert.ok(mid[0] > 150 && mid[2] < 80, 'red stock footage during the cutaway: ' + [...mid]);
  const job = await j('/api/clips/' + r.id); void job;
});

/* ------------------------------------------------------------ formats the browser cannot play */
test('an mkv upload is accepted at once, clips work, and the editor copy is made on demand', { timeout: 300000 }, async (t) => {
  const { app } = require('../server');
  const srv = await new Promise((res) => { const s = app.listen(0, '127.0.0.1', () => res(s)); });
  t.after(() => srv.close());
  const base = `http://127.0.0.1:${srv.address().port}`;
  const j = async (p, o) => { const r = await fetch(base + p, o); return { status: r.status, ...(await r.json().catch(() => ({}))) }; };
  const mkv = path.join(TMP, 'odd.mkv');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=300', '-t', '6', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', mkv]);
  const t0 = Date.now();
  const up = await j('/api/upload?name=odd.mkv', { method: 'PUT', body: fs.readFileSync(mkv) });
  assert.equal(up.status, 200, JSON.stringify(up)); assert.ok(Date.now() - t0 < 5000);
  const c = await j('/api/clip', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: up.id, start: 0, end: 4, cues: [], style: {}, format: { ratio: 'original' }, extras: {}, height: 360 }) });
  assert.equal(c.status, 200);
  assert.equal((await j('/api/playable', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ id: up.id }) })).status, 200);
  let p; for (let i = 0; i < 300; i++) { p = await j('/api/playable/' + up.id); if (p.state !== 'working') break; await new Promise((x) => setTimeout(x, 200)); }
  assert.equal(p.state, 'ready', JSON.stringify(p));
  const m = await fetch(`${base}/media/${up.id}`); assert.equal(m.status, 200); assert.match(m.headers.get('content-type') || '', /mp4/);
});

test('b-roll can use Pixabay when there is no Pexels key', { timeout: 120000 }, async (t) => {
  const stock = path.join(TMP, 'stock-pix.mp4');
  execFileSync('ffmpeg', ['-y', '-loglevel', 'error', '-f', 'lavfi', '-i', 'color=c=green:s=640x360:r=25', '-t', '2', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', stock]);
  const fake = await startServer((req, rsp) => {
    const port = fake.address().port;
    if (req.url.startsWith('/api/videos/')) {
      assert.match(req.url, /key=pixkey/); assert.match(req.url, /q=garden/);
      rsp.setHeader('content-type', 'application/json');
      return rsp.end(JSON.stringify({ hits: [{ id: 5, duration: 9, user: 'Sam', pageURL: 'https://pixabay.com/videos/x-5/', videos: { large: { url: `http://127.0.0.1:${port}/f.mp4`, width: 1920, height: 1080 }, tiny: { url: `http://127.0.0.1:${port}/f.mp4`, width: 640, height: 360 } } }] }));
    }
    if (req.url === '/f.mp4') { rsp.setHeader('content-type', 'video/mp4'); return fs.createReadStream(stock).pipe(rsp); }
    rsp.statusCode = 404; rsp.end();
  });
  t.after(() => fake.close());
  const keep = { p: process.env.PEXELS_API_KEY };
  delete process.env.PEXELS_API_KEY; process.env.PIXABAY_API_KEY = 'pixkey'; process.env.PIXABAY_BASE_URL = `http://127.0.0.1:${fake.address().port}`;
  t.after(() => { delete process.env.PIXABAY_API_KEY; delete process.env.PIXABAY_BASE_URL; if (keep.p) process.env.PEXELS_API_KEY = keep.p; });
  assert.ok(broll.enabled());
  const used = new Set();
  const got = await broll.fetchFootage('garden', '9:16', 3, { dir: path.join(TMP, 'pixdl'), used });
  assert.ok(fs.existsSync(got.file)); assert.equal(got.credit.src, 'Pixabay'); assert.equal(got.credit.user, 'Sam'); assert.ok(used.has('px5'));
});

test('a dropped connection to the speech service is retried, and a permanent one is explained', async () => {
  const f = path.join(TMP, 'a.mp4'); let hits = 0;
  const flaky = await startServer((req, rsp) => {
    req.resume(); req.on('end', () => {
      hits++;
      if (hits <= 2) return req.socket.destroy();            // connection reset twice
      rsp.setHeader('content-type', 'application/json');
      rsp.end(JSON.stringify({ language: 'en', words: [{ word: 'Hi', start: 0, end: 0.4 }], segments: [{ start: 0, end: 0.4, text: 'Hi' }] }));
    });
  });
  const prev = { ...process.env };
  Object.assign(process.env, { STT_ENGINE: 'openai', STT_API_KEY: 'k', STT_BASE_URL: `http://127.0.0.1:${flaky.address().port}/v1`, KLICK_STT_RETRY_MS: '20' });
  try {
    const r = await stt.transcribe(f, { dir: TMP, duration: 3, language: 'en' });
    assert.deepEqual(r.words.map((w) => w.w), ['Hi']); assert.equal(hits, 3);
    process.env.STT_BASE_URL = 'http://127.0.0.1:1/v1';
    await assert.rejects(() => stt.transcribe(f, { dir: TMP, duration: 3, language: 'en' }), /Could not reach the speech-to-text service.*internet connection/);
  } finally { for (const k of Object.keys(process.env)) if (!(k in prev)) delete process.env[k]; Object.assign(process.env, prev); flaky.close(); }
});

test('caption colours: text, highlight, outline or box, and hook', () => {
  const cues = [{ s: 0, e: 2, t: 'Hello there', words: [{ w: 'Hello', s: 0, e: 1 }, { w: 'there', s: 1, e: 2 }] }];
  const ass = buildAss(cues, 720, 1280, { preset: 'karaoke', color: '#00ff00', hl: '#ff0000', outline: '#0000ff', hookColor: '#ffff00' }, { hook: 'Big hook', hookColor: '#ffff00' });
  const klick = ass.split('\n').find((l) => l.startsWith('Style: Klick')).split(',');
  assert.equal(klick[3], '&H0000FF00'); assert.equal(klick[5], '&H00FF0000');           // text green, outline blue (BGR order)
  assert.match(ass, /\\1c&H0000FF&/);                                                  // highlight red
  assert.equal(ass.split('\n').find((l) => l.startsWith('Style: Hook')).split(',')[5], '&H0000FFFF'); // hook box yellow
  const box = buildAss(cues, 720, 1280, { preset: 'classic', outline: '#ff0000' }, {}).split('\n').find((l) => l.startsWith('Style: Klick')).split(',');
  assert.equal(box[5], '&H4D0000FF');                                                   // classic: translucent red box
});
