'use strict';
/**
 * Speech-to-text with word timestamps. Engines:
 *   openai : any OpenAI-compatible /audio/transcriptions API (Groq, OpenAI, a self-hosted server)
 *   local  : faster-whisper through Python (pip install faster-whisper)
 *   mock   : for tests; reads <video>.words.json or invents words
 * Result: { language, words:[{w,s,e}], segments:[{s,e,t}] }  (times in seconds of the source video)
 */
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const { UserError } = require('./errors');
const { sh, FFMPEG } = require('./media');

const PY = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
const CHUNK_SEC = 300;

function apiConfig() {
  const groq = process.env.GROQ_API_KEY, oai = process.env.OPENAI_API_KEY;
  const key = process.env.STT_API_KEY || groq || oai;
  if (!key) return null;
  const base = (process.env.STT_BASE_URL || process.env.OPENAI_BASE_URL || (groq && !process.env.OPENAI_API_KEY ? 'https://api.groq.com/openai/v1' : 'https://api.openai.com/v1')).replace(/\/$/, '');
  const model = process.env.STT_MODEL || (/groq/i.test(base) ? 'whisper-large-v3-turbo' : 'whisper-1');
  return { key, base, model };
}
let localOk = null;
async function hasLocal() {
  if (localOk !== null) return localOk;
  try { await sh(PY, ['-c', 'import faster_whisper']); localOk = true; } catch { localOk = false; }
  return localOk;
}
async function pickEngine() {
  const want = (process.env.STT_ENGINE || '').toLowerCase();
  if (want === 'mock') return 'mock';
  if (want === 'openai' || want === 'api') return apiConfig() ? 'openai' : null;
  if (want === 'local') return (await hasLocal()) ? 'local' : null;
  if (apiConfig()) return 'openai';
  if (await hasLocal()) return 'local';
  return null;
}
const SETUP = 'Speech-to-text is not set up on this server. The quickest way: create a free Groq API key and start the server with GROQ_API_KEY set (or OPENAI_API_KEY). To run it offline instead, install the local engine with: pip install faster-whisper';

async function extractAudio(src, out, start, len) {
  const args = ['-hide_banner', '-y', ...(start ? ['-ss', String(start)] : []), ...(len ? ['-t', String(len)] : []), '-i', src, '-vn', '-map', '0:a:0', '-ac', '1', '-ar', '16000', '-c:a', 'libmp3lame', '-b:a', '32k', out];
  try { await sh(FFMPEG, args, { timeout: 20 * 60 * 1000 }); }
  catch (e) { if (/does not contain any stream|Stream map|matches no streams/i.test(e.stderr || '')) throw new UserError('This video has no audio to transcribe.'); throw e; }
}

/** OpenAI-style verbose_json -> our shape, with a fallback when the provider returns no word timings */
function fromVerbose(j, offset = 0) {
  const words = [];
  if (Array.isArray(j.words) && j.words.length) {
    for (const w of j.words) { const t = String(w.word ?? w.text ?? '').trim(); if (t) words.push({ w: t, s: +w.start + offset, e: +w.end + offset }); }
  }
  const segments = (j.segments || []).map((g) => ({ s: +g.start + offset, e: +g.end + offset, t: String(g.text || '').trim() }));
  if (!words.length) {
    for (const g of segments) {
      const toks = g.t.split(/\s+/).filter(Boolean), per = (g.e - g.s) / Math.max(1, toks.length);
      toks.forEach((t, i) => words.push({ w: t, s: g.s + i * per, e: g.s + (i + 1) * per }));
    }
  }
  return { language: j.language || '', words, segments };
}
const sleepMs = (ms) => new Promise((r) => setTimeout(r, ms));
/** one request; network resets, 429 and 5xx are retried a few times because home connections drop long uploads */
async function callApi(file, cfg, language) {
  const buf = fs.readFileSync(file), wait = +process.env.KLICK_STT_RETRY_MS || 2500, tries = 5;
  let last;
  for (let attempt = 1; attempt <= tries; attempt++) {
    const fd = new FormData();
    fd.append('file', new Blob([buf], { type: 'audio/mpeg' }), 'audio.mp3');
    fd.append('model', cfg.model); fd.append('response_format', 'verbose_json');
    fd.append('timestamp_granularities[]', 'word'); fd.append('timestamp_granularities[]', 'segment');
    if (language && language !== 'auto') fd.append('language', language);
    let r;
    try { r = await fetch(cfg.base + '/audio/transcriptions', { method: 'POST', headers: { Authorization: 'Bearer ' + cfg.key }, body: fd, signal: AbortSignal.timeout(5 * 60 * 1000) }); }
    catch (e) { last = new UserError('Could not reach the speech-to-text service: ' + (e.cause?.code || e.message) + '. Check your internet connection, VPN or antivirus, then try again.'); if (attempt < tries) { await sleepMs(wait * attempt); continue; } throw last; }
    if (r.ok) return r.json();
    let msg = ''; try { msg = (await r.json()).error?.message || ''; } catch { /* */ }
    if (r.status === 401) throw new UserError('The speech-to-text API key was rejected.');
    last = r.status === 429 ? new UserError('The speech-to-text service is rate limiting this key. Try again in a minute.') : new UserError(`The speech-to-text service returned an error (${r.status}). ${msg}`.trim());
    if ((r.status === 429 || r.status >= 500) && attempt < tries) { await sleepMs(wait * attempt * (r.status === 429 ? 3 : 1)); continue; }
    throw last;
  }
  throw last;
}

async function viaApi(src, { dir, duration, language, onProgress }, cfg) {
  const words = [], segments = []; let lang = '';
  const n = Math.max(1, Math.ceil(duration / CHUNK_SEC));
  for (let i = 0; i < n; i++) {
    const start = i * CHUNK_SEC, f = path.join(dir, `stt-${i}.mp3`);
    await extractAudio(src, f, n > 1 ? start : 0, n > 1 ? CHUNK_SEC : 0);
    if (fs.statSync(f).size > 24 * 1048576) throw new UserError('The audio is too large for the speech-to-text service.');
    const part = fromVerbose(await callApi(f, cfg, language), start);
    fs.rmSync(f, { force: true });
    words.push(...part.words); segments.push(...part.segments); lang = lang || part.language;
    onProgress((i + 1) / n);
  }
  return { language: lang, words, segments };
}

function viaLocal(src, { dir, duration, language, onProgress }) {
  return new Promise((resolve, reject) => {
    const audio = path.join(dir, 'stt.mp3');
    extractAudio(src, audio).then(() => {
      const device = process.env.WHISPER_DEVICE || 'cpu';
      const p = spawn(PY, [path.join(__dirname, '..', 'stt', 'faster_whisper_cli.py'), audio, process.env.WHISPER_MODEL || 'small', language || 'auto', device]);
      let buf = '', err = '', result = null;
      p.stdout.on('data', (b) => {
        buf += b; let i;
        while ((i = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, i); buf = buf.slice(i + 1);
          try { const m = JSON.parse(line); if (m.type === 'progress') onProgress(m.pct); else if (m.type === 'result') result = m; } catch { /* */ }
        }
      });
      p.stderr.on('data', (b) => { err = (err + b).slice(-3000); });
      p.on('error', reject);
      p.on('close', (code) => {
        fs.rmSync(audio, { force: true });
        if (code === 0 && result) return resolve({ language: result.language, words: result.words, segments: result.segments });
        reject(new UserError('The local speech-to-text engine failed: ' + (err.trim().split('\n').pop() || 'unknown error').slice(0, 200)));
      });
    }).catch(reject);
  });
}

async function viaMock(src, { duration, onProgress }) {
  const side = src + '.words.json';
  onProgress(0.5);
  if (fs.existsSync(side)) return JSON.parse(fs.readFileSync(side, 'utf8'));
  const text = 'This is a sample transcript made for testing. Klick can turn speech into captions. Is that not amazing? Here are three secrets about editing videos fast. Never waste time on silence again.'.split(' ');
  const words = []; let t = 0.4, k = 0;
  while (t < duration - 0.6) { const w = text[k++ % text.length]; const d = 0.28 + (w.length % 5) * 0.05; words.push({ w, s: +t.toFixed(2), e: +(t + d).toFixed(2) }); t += d + (k % 9 === 0 ? 0.9 : 0.06); }
  return { language: 'en', words, segments: [] };
}

/** @returns {Promise<{language:string, engine:string, words:{w:string,s:number,e:number}[], segments:object[]}>} */
async function transcribe(src, opts) {
  const engine = await pickEngine();
  if (!engine) throw new UserError(SETUP);
  const lang = /^[a-z]{2,3}$/.test(opts.language || '') ? opts.language : 'auto';
  const o = { ...opts, language: lang, onProgress: opts.onProgress || (() => {}) };
  let r;
  if (engine === 'mock') r = await viaMock(src, o);
  else if (engine === 'openai') r = await viaApi(src, o, apiConfig());
  else r = await viaLocal(src, o);
  r.words = r.words.filter((w) => Number.isFinite(w.s) && Number.isFinite(w.e) && w.w).map((w) => ({ w: w.w, s: +w.s.toFixed(3), e: +Math.max(w.e, w.s + 0.03).toFixed(3) })).sort((a, b) => a.s - b.s);
  if (!r.words.length) throw new UserError('No speech was found in this video.');
  return { language: r.language || '', engine, words: r.words, segments: r.segments || [] };
}

async function capabilities() {
  return { stt: await pickEngine(), llm: !!process.env.ANTHROPIC_API_KEY };
}

module.exports = { transcribe, capabilities, fromVerbose, SETUP };
