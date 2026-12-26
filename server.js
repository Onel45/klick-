'use strict';
/**
 * Klick server
 *  - resolves a link with yt-dlp (YouTube, TikTok, Instagram, Facebook, X, Vimeo, direct files, 1000+ sites)
 *  - serves the downloaded source to the browser for preview (with Range support)
 *  - cuts the clip and burns subtitles in with ffmpeg
 */
// load .env next to this file (existing environment variables win), so plain `npm start` works too
try { process.loadEnvFile(require('path').join(__dirname, '.env')); } catch (e) { if (e.code !== 'ENOENT' && typeof process.loadEnvFile === 'function') console.error('Could not read .env:', e.message); }
const express = require('express');
const { spawn, execFile } = require('child_process');
const crypto = require('crypto');
const dns = require('dns').promises;
const fs = require('fs');
const net = require('net');
const os = require('os');
const path = require('path');
const { UserError } = require('./lib/errors');
const media = require('./lib/media');
const { keepSegments, totalLen, isIdentity, remapCues, mapPoint } = require('./lib/edit');
const { buildAss } = require('./lib/ass');
const { RATIOS, geometry, reframeGraph } = require('./lib/frame');
const { transcribe, capabilities } = require('./lib/stt');
const { findClips } = require('./lib/clips');
const { genCues, relCues } = require('./lib/captions');
const tracker = require('./lib/track');
const broll = require('./lib/broll');
const archiver = require('archiver');

const PORT = +process.env.PORT || 3000;
const WORK = process.env.KLICK_TMP || path.join(os.tmpdir(), 'klick-work');
const TTL_MS = (+process.env.KLICK_TTL_MINUTES || 180) * 60 * 1000;
const MAX_SOURCE_MIN = +process.env.MAX_SOURCE_MINUTES || 180;
const MAX_SOURCE_MB = +process.env.MAX_SOURCE_MB || 3000;
const MAX_UPLOAD_MB = +process.env.MAX_UPLOAD_MB || 3000;
const MAX_CLIP_MIN = +process.env.MAX_CLIP_MINUTES || 60;
const MAX_ACTIVE = +process.env.MAX_ACTIVE_JOBS || 2;
const ACCESS_CODE = process.env.ACCESS_CODE || '';
const YTDLP = process.env.YTDLP_PATH || 'yt-dlp';
const { FFMPEG, probe, silenceRanges, energyCurve } = media;
const COOKIES_FILE = process.env.YTDLP_COOKIES_FILE || '';
const COOKIES_BROWSER = process.env.YTDLP_COOKIES_FROM_BROWSER || '';
const ALLOW_PRIVATE = process.env.ALLOW_PRIVATE_HOSTS === '1';

fs.rmSync(WORK, { recursive: true, force: true });
fs.mkdirSync(WORK, { recursive: true });

/** @type {Map<string, any>} */
const sources = new Map();
/** @type {Map<string, any>} */
const clips = new Map();

const rid = () => crypto.randomBytes(12).toString('hex');
const isId = (s) => typeof s === 'string' && /^[a-f0-9]{24}$/.test(s);
const sh = async (cmd, args, opts) => (await media.sh(cmd, args, opts)).stdout;
const BUSY = ['resolving', 'downloading', 'preparing', 'working'];
const activeCount = () => [...sources.values(), ...clips.values()].filter((j) => BUSY.includes(j.state) || (j.stt && j.stt.state === 'working')).length;

/* ---------- safety: only public http(s) hosts ---------- */
function privateIp(ip) {
  if (net.isIPv4(ip)) {
    const [a, b] = ip.split('.').map(Number);
    return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
  }
  const x = ip.toLowerCase();
  return x === '::1' || x === '::' || x.startsWith('fc') || x.startsWith('fd') || x.startsWith('fe80') || x.startsWith('::ffff:127.') || x.startsWith('::ffff:10.') || x.startsWith('::ffff:192.168.');
}
async function checkUrl(raw) {
  let u;
  try { u = new URL(String(raw).trim()); } catch { throw new UserError('That does not look like a link. Paste the full address, starting with https://'); }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new UserError('Only http and https links are supported.');
  if (!ALLOW_PRIVATE) {
    const host = u.hostname.replace(/^\[|\]$/g, '');
    const ips = net.isIP(host) ? [host] : (await dns.lookup(host, { all: true }).catch(() => { throw new UserError('That website address could not be found.'); })).map((r) => r.address);
    if (ips.some(privateIp)) throw new UserError('That address points to a private network, so it was blocked.');
  }
  return u.toString();
}

function friendly(stderr = '') {
  const s = String(stderr);
  if (/confirm you.?re not a bot|Sign in to confirm|cookies/i.test(s)) return 'The site wants a signed-in browser before it will share this video. On the server, set YTDLP_COOKIES_FROM_BROWSER or YTDLP_COOKIES_FILE (see the README), or run Klick on your own computer.';
  if (/Private video|members-only|Join this channel|login required|requires login/i.test(s)) return 'This video is private or needs a login, so Klick cannot fetch it.';
  if (/Video unavailable|has been removed|no longer available|does not exist|not available in your country|blocked it/i.test(s)) return 'This video is unavailable, removed, or blocked in the server\'s country.';
  if (/Unsupported URL/i.test(s)) return 'Klick could not find a video at that link. Open the video itself and copy its address.';
  if (/HTTP Error 429|Too Many Requests/i.test(s)) return 'The site is rate limiting this server. Try again in a few minutes.';
  if (/HTTP Error 403|Forbidden/i.test(s)) return 'The site refused the download (403). Updating yt-dlp often fixes this.';
  if (/live event|is live|will begin/i.test(s)) return 'Live streams and upcoming premieres cannot be clipped until they finish.';
  if (/larger than max-filesize|File is larger/i.test(s)) return `That video is larger than the ${MAX_SOURCE_MB} MB limit.`;
  if (/ENOENT/.test(s)) return 'yt-dlp is not installed on the server.';
  const last = s.trim().split('\n').filter(Boolean).pop() || 'unknown error';
  return 'The download failed: ' + last.replace(/^ERROR:\s*/, '').slice(0, 200);
}

/* ---------- source: from a link ---------- */
function baseYtArgs() {
  const a = ['--no-playlist', '--no-warnings', '--no-colors', '--newline', '--no-mtime', '--socket-timeout', '30', '--retries', '3', '--js-runtimes', 'node', '--remote-components', 'ejs:github'];
  if (COOKIES_FILE) a.push('--cookies', COOKIES_FILE);
  else if (COOKIES_BROWSER) a.push('--cookies-from-browser', COOKIES_BROWSER);
  if (process.env.YTDLP_PROXY) a.push('--proxy', process.env.YTDLP_PROXY);
  return a;
}
function startSource(url, { height } = {}) {
  const id = rid(), dir = path.join(WORK, id);
  fs.mkdirSync(dir, { recursive: true });
  const job = { id, dir, state: 'resolving', pct: 0, title: '', created: Date.now(), touched: Date.now(), proc: null, file: null, error: '', kind: 'link' };
  sources.set(id, job);
  (async () => {
    try {
      const info = JSON.parse(await sh(YTDLP, [...baseYtArgs(), '-J', url], { timeout: 90000 }));
      const e = info.entries ? info.entries[0] : info;
      if (e.is_live) throw new UserError('Live streams cannot be clipped until they finish.');
      if (e.duration && e.duration > MAX_SOURCE_MIN * 60) throw new UserError(`That video is ${Math.round(e.duration / 60)} minutes long. The limit on this server is ${MAX_SOURCE_MIN} minutes.`);
      job.title = String(e.title || 'video').slice(0, 160);
      job.state = 'downloading';
      const maxH = [480, 720, 1080].includes(+height) ? +height : +process.env.KLICK_MAX_HEIGHT || 720;
      const args = [...baseYtArgs(), '-S', `res:${maxH},vcodec:h264,acodec:aac,ext:mp4:m4a`, '-f', 'bv*+ba/b', '--merge-output-format', 'mp4', '--concurrent-fragments', '8', '--http-chunk-size', '10M', ...(process.env.YTDLP_EXTRA ? process.env.YTDLP_EXTRA.split(' ').filter(Boolean) : []),
        '--max-filesize', MAX_SOURCE_MB + 'M', '-o', path.join(dir, 'source.%(ext)s'), url];
      await new Promise((res, rej) => {
        const p = spawn(YTDLP, args); job.proc = p; let err = '';
        const onLine = (b) => String(b).split(/\r?\n/).forEach((line) => {
          const m = line.match(/\[download\]\s+([\d.]+)%/); if (m) job.pct = Math.min(0.99, parseFloat(m[1]) / 100);
          const sp = line.match(/at\s+([\d.]+\s?\w+\/s)\s+ETA\s+([\d:]+)/); if (sp) { job.speed = sp[1]; job.eta = sp[2]; }
        });
        p.stdout.on('data', onLine); p.stderr.on('data', (b) => { err += b; if (err.length > 20000) err = err.slice(-20000); });
        p.on('error', (e2) => rej(Object.assign(e2, { stderr: String(e2.code === 'ENOENT' ? 'ENOENT' : e2.message) })));
        p.on('close', (code, sig) => { job.proc = null; if (job.cancelled) rej(new UserError('Cancelled.')); else if (code === 0) res(); else rej(Object.assign(new Error('yt-dlp'), { stderr: err })); });
      });
      const f = fs.readdirSync(dir).find((n) => n.startsWith('source.') && !/\.(part|ytdl)$/.test(n));
      if (!f) throw new UserError('The download finished but no file was produced.');
      job.state = 'preparing';
      await finishSource(job, path.join(dir, f));
    } catch (e) {
      job.state = 'error';
      job.error = job.cancelled ? 'Cancelled.' : e instanceof UserError ? e.message : friendly(e.stderr || e.message);
      if (!(e instanceof UserError)) console.error('[source]', id, String(e.stderr || e.message).slice(-400));
    }
  })();
  return job;
}
/** read the file once. Making clips works on any format ffmpeg reads; a browser-playable copy is only made if the editor needs one. */
async function finishSource(job, file) {
  const meta = await probe(file);
  if (!meta.vcodec) throw new UserError('That file has no video in it.');
  if (!(meta.duration > 0)) throw new UserError('Could not read the length of that video.');
  const ext = path.extname(file).toLowerCase();
  const playable = ['h264', 'vp8', 'vp9', 'av1'].includes(meta.vcodec) && /mp4|webm|matroska|mov/.test(meta.container) && ext !== '.mkv' && ext !== '.avi';
  Object.assign(job, { file, playable, width: meta.width, height: meta.height, fps: meta.fps, duration: meta.duration, hasAudio: meta.hasAudio, state: 'ready', pct: 1, touched: Date.now() });
}
/** a copy the browser can play (editor only). Started on demand and shared by everyone who asks. */
function ensurePlayable(job) {
  if (job.playable || job.proxyFile) return Promise.resolve();
  if (!job.proxyP) {
    const out = path.join(job.dir, 'playable.mp4'); job.proxyPct = 0;
    job.proxyP = run(FFMPEG, ['-y', '-i', job.file, '-map', '0:v:0', '-map', '0:a:0?', '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-movflags', '+faststart', out], (line) => {
      const m = line.match(/out_time_us=(\d+)/); if (m && job.duration) job.proxyPct = Math.min(0.99, +m[1] / 1e6 / job.duration);
    }, ['-progress', 'pipe:1', '-nostats']).then(() => { job.proxyFile = out; job.proxyPct = 1; }, (e) => { job.proxyErr = 'This video could not be converted for the editor.'; console.error('[proxy]', String(e.stderr || e.message).slice(-300)); });
  }
  return job.proxyP;
}
/** run ffmpeg-like command, calling onLine for every progress line */
function run(cmd, args, onLine, extraBefore = []) {
  return new Promise((res, rej) => {
    const full = [...extraBefore, ...args];
    // ffmpeg wants global flags first
    const a = cmd === FFMPEG ? ['-hide_banner', ...extraBefore, ...args] : full;
    const p = spawn(cmd, a, { cwd: undefined }); let err = '';
    p.stdout.on('data', (b) => String(b).split('\n').forEach((l) => onLine && onLine(l)));
    p.stderr.on('data', (b) => { err = (err + b).slice(-6000); });
    p.on('error', rej);
    p.on('close', (c) => (c === 0 ? res() : rej(Object.assign(new Error('ffmpeg failed'), { stderr: err }))));
  });
}

/* ---------- clip: cut, reframe, caption, export ---------- */
const SIL_LEVELS = { gentle: { db: -34, minDur: 0.7 }, normal: { db: -32, minDur: 0.45 }, tight: { db: -30, minDur: 0.3 } };
const num = (v, d = 0) => (Number.isFinite(+v) ? +v : d);
function cleanCues(list) {
  return (Array.isArray(list) ? list : []).slice(0, 5000).map((c) => {
    const o = { s: num(c.s), e: num(c.e), t: String(c.t || '').slice(0, 500) };
    if (Array.isArray(c.words) && c.words.length) o.words = c.words.slice(0, 200).map((w) => ({ w: String(w.w || '').slice(0, 60), s: num(w.s), e: num(w.e) })).filter((w) => w.w && w.e > w.s);
    return o;
  }).filter((c) => c.t.trim() && c.e > c.s);
}
/** face / speaker track for a stretch of the source, cached so restyling does not repeat the work */
async function faceTrack(src, start, len, ratio, job) {
  const [rw, rh] = RATIOS[ratio];
  const key = `${start.toFixed(2)}|${len.toFixed(2)}|${ratio}`;
  src.tracks = src.tracks || new Map();
  if (!src.tracks.has(key)) src.tracks.set(key, tracker.trackFaces(src.file, start, len, rw / rh, (p) => { if (job) job.proc = p; }).finally(() => { if (job) job.proc = null; }));
  try { return await src.tracks.get(key); } catch (e) { src.tracks.delete(key); throw e; }
}
function startClip(src, body) {
  const cid = rid();
  const job = { id: cid, src: src.id, state: 'working', pct: 0, created: Date.now(), touched: Date.now(), error: '', file: null, size: 0, name: '', proc: null };
  clips.set(cid, job);
  (async () => {
    try {
      const start = Math.max(0, num(body.start)), end = Math.min(src.duration, num(body.end, src.duration)), len = end - start;
      if (!(len >= 0.2)) throw new UserError('The clip is too short.');
      if (len > MAX_CLIP_MIN * 60) throw new UserError(`Clips are limited to ${MAX_CLIP_MIN} minutes on this server.`);
      const fmt = body.format || {}, ex = body.extras || {};
      const ratio = RATIOS[fmt.ratio] ? fmt.ratio : 'original';
      const g = geometry(src.width, src.height, ratio, num(body.height));
      const dir = path.join(WORK, 'c-' + cid); fs.mkdirSync(dir, { recursive: true });

      const cuts = (Array.isArray(body.cuts) ? body.cuts : []).slice(0, 5000).map((c) => [num(c[0]), num(c[1])]);
      const silences = ex.silence && src.hasAudio ? await silenceRanges(src.file, start, len, SIL_LEVELS[ex.silenceLevel] || SIL_LEVELS.normal) : [];
      const segs = keepSegments(len, cuts, silences);
      if (segs.length > 600) throw new UserError('That would create too many cuts. Use gentler silence removal or a shorter clip.');
      const ident = isIdentity(segs, len), outLen = totalLen(segs);

      let cues = cleanCues(body.cues);
      cues = cues.map((c) => { if (!c.words) return c; const ws = c.words.filter((w) => (w.s + w.e) / 2 >= 0 && (w.s + w.e) / 2 <= len); return ws.length ? { ...c, words: ws } : { s: c.s, e: c.e, t: c.t }; });
      cues = ident ? cues : remapCues(cues, segs);
      cues = cues.map((c) => ({ ...c, s: Math.max(0, c.s), e: Math.min(outLen, c.e) })).filter((c) => c.e > c.s);
      const hook = String(ex.hook || '').slice(0, 140).trim();
      const hasAss = cues.length > 0 || !!hook;
      if (hasAss) fs.writeFileSync(path.join(dir, 'subs.ass'), buildAss(cues, g.W, g.H, body.style || {}, { hook, hookSec: ex.hookSec, hookColor: (body.style || {}).hookColor }));

      const parts = []; let vin = '0:v:0', ain = '0:a:0';
      if (!ident) {
        const sel = segs.map((s) => `between(t,${s.a.toFixed(3)},${s.b.toFixed(3)})`).join('+');
        parts.push(`[0:v:0]fps=${(src.fps || 30).toFixed(3)},select='${sel}',setpts=N/FRAME_RATE/TB[vc]`);
        if (src.hasAudio) parts.push(`[0:a:0]aselect='${sel}',asetpts=N/SR/TB[ac]`);
        vin = 'vc'; ain = 'ac';
      }
      let keys = null;
      if (fmt.mode === 'follow' && g.reframed) {
        try {
          const tr = await faceTrack(src, start, len, ratio, job);
          if (job.cancelled) throw new UserError('Cancelled.');
          if (tr.coverage >= 0.15 && tr.keys.length) {
            keys = tr.keys.map((k) => [ident ? k[0] : mapPoint(segs, k[0], 'start'), k[1], k[2]]);
            keys = keys.filter((k, i) => !i || k[0] > keys[i - 1][0] + 1e-3).slice(0, 500);
          }
        } catch (e) { if (e instanceof UserError && /Cancelled/.test(e.message)) throw e; console.error('[track]', String(e.stderr || e.message).slice(-300)); }
      }
      // B-roll: stock cutaways over the picture; the speaker's audio keeps playing
      const extraIn = [], bslots = [];
      if (ex.broll && broll.enabled() && cues.length) {
        try {
          const slots = await broll.plan(cues, outLen);
          const used = new Set(), seen = new Set();
          for (const sl of slots) {
            if (job.cancelled) throw new UserError('Cancelled.');
            const got = await broll.fetchFootage(sl.query, ratio, sl.e - sl.s, { dir: path.join(WORK, 'broll'), used }).catch((e) => { console.error('[broll]', sl.query, e.message); return null; });
            if (!got) continue;
            bslots.push({ ...sl, file: got.file, idx: bslots.length + 1 });
            extraIn.push('-stream_loop', '-1', '-t', (sl.e - sl.s + 0.1).toFixed(2), '-i', got.file);
            if (!seen.has(got.id)) { seen.add(got.id); (job.credits = job.credits || []).push(got.credit); }
          }
          job.note = bslots.length ? '' : 'No stock footage matched this clip.';
        } catch (e) { if (e instanceof UserError) throw e; console.error('[broll]', e.message); job.note = 'B-roll could not be added.'; }
      }
      const baseLabel = bslots.length ? 'vb' : hasAss ? 'vr' : 'vo';
      parts.push(...reframeGraph(vin, baseLabel, g, { mode: fmt.mode, fx: num(fmt.fx, 0.5), fy: num(fmt.fy, 0.5), keys }));
      let cur = baseLabel;
      bslots.forEach((b, k) => {
        const next = k === bslots.length - 1 ? (hasAss ? 'vr' : 'vo') : `vo${k}`;
        parts.push(`[${b.idx}:v:0]scale=${g.W}:${g.H}:force_original_aspect_ratio=increase:flags=bilinear,crop=${g.W}:${g.H},fps=${(src.fps || 30).toFixed(3)},setsar=1,setpts=PTS-STARTPTS+${b.s}/TB[b${k}]`);
        parts.push(`[${cur}][b${k}]overlay=eof_action=pass:enable='between(t,${b.s},${b.e})'[${next}]`);
        cur = next;
      });
      if (hasAss) parts.push('[vr]ass=subs.ass[vo]');
      let amap = null;
      if (src.hasAudio) {
        if (ex.enhance) { parts.push(`[${ain}]highpass=f=70,loudnorm=I=-16:TP=-1.5:LRA=11[ao]`); amap = '[ao]'; }
        else amap = ident ? '0:a:0' : '[ac]';
      }
      const out = 'clip.mp4';
      const args = ['-hide_banner', '-y', '-ss', start.toFixed(3), '-t', len.toFixed(3), '-i', src.file, ...extraIn, '-filter_complex', parts.join(';'), '-map', '[vo]',
        ...(amap ? ['-map', amap, '-c:a', 'aac', '-b:a', '160k'] : ['-an']),
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '20', '-pix_fmt', 'yuv420p', '-movflags', '+faststart', '-progress', 'pipe:1', '-nostats', out];
      await new Promise((res, rej) => {
        const p = spawn(FFMPEG, args, { cwd: dir }); job.proc = p; let err = '';
        p.stdout.on('data', (b) => String(b).split('\n').forEach((l) => { const m = l.match(/out_time_us=(\d+)/); if (m) job.pct = Math.min(0.99, +m[1] / 1e6 / outLen); }));
        p.stderr.on('data', (b) => { err = (err + b).slice(-6000); });
        p.on('error', rej);
        p.on('close', (code) => { job.proc = null; if (job.cancelled) rej(new UserError('Cancelled.')); else if (code === 0) res(); else rej(Object.assign(new Error('ffmpeg'), { stderr: err })); });
      });
      job.file = path.join(dir, out); job.size = fs.statSync(job.file).size; job.state = 'ready'; job.pct = 1; job.touched = Date.now(); job.duration = outLen;
      job.name = String(body.name || 'clip').replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 80) || 'clip';
    } catch (e) {
      job.state = 'error'; job.error = e instanceof UserError ? e.message : 'The clip could not be rendered.';
      if (!(e instanceof UserError)) console.error('[clip]', cid, String(e.stderr || e.message).slice(-900));
    }
  })();
  return job;
}

/* ---------- http ---------- */
const app = express();
app.disable('x-powered-by');
app.use((req, res, next) => { res.setHeader('X-Content-Type-Options', 'nosniff'); res.setHeader('Referrer-Policy', 'no-referrer'); next(); });
app.use(express.json({ limit: '2mb' }));

const cookieOf = (req, n) => (req.headers.cookie || '').split(/;\s*/).map((c) => c.split('=')).find((p) => p[0] === n)?.[1];
const token = ACCESS_CODE ? crypto.createHmac('sha256', ACCESS_CODE).update('klick').digest('hex') : '';
const authed = (req) => !ACCESS_CODE || cookieOf(req, 'klick') === token;
app.get('/api/config', (req, res) => res.json({ locked: !!ACCESS_CODE, authed: authed(req), maxUploadMB: MAX_UPLOAD_MB, maxSourceMinutes: MAX_SOURCE_MIN }));
app.post('/api/login', (req, res) => {
  const ok = ACCESS_CODE && typeof req.body.code === 'string' && crypto.timingSafeEqual(crypto.createHash('sha256').update(req.body.code).digest(), crypto.createHash('sha256').update(ACCESS_CODE).digest());
  if (!ok) return res.status(401).json({ error: 'Wrong access code.' });
  res.setHeader('Set-Cookie', `klick=${token}; HttpOnly; SameSite=Lax; Path=/; Max-Age=2592000`);
  res.json({ ok: true });
});
app.use(['/api', '/media', '/out'], (req, res, next) => (req.path === '/config' || req.path === '/login' || authed(req) ? next() : res.status(401).json({ error: 'Access code required.' })));

// light per-IP limiter for expensive calls
const hits = new Map();
const limit = (n, ms) => (req, res, next) => {
  const k = req.ip + req.path, now = Date.now(), arr = (hits.get(k) || []).filter((t) => now - t < ms);
  if (arr.length >= n) return res.status(429).json({ error: 'Too many requests. Wait a minute and try again.' });
  arr.push(now); hits.set(k, arr); next();
};
setInterval(() => { const now = Date.now(); for (const [k, v] of hits) if (!v.some((t) => now - t < 600000)) hits.delete(k); }, 300000).unref();

app.get('/api/health', async (req, res) => {
  const v = async (c, a) => sh(c, a).then((o) => o.split('\n')[0].trim()).catch(() => null);
  res.json({ ytdlp: await v(YTDLP, ['--version']), ffmpeg: await v(FFMPEG, ['-version']), active: activeCount() });
});

app.post('/api/resolve', limit(12, 60000), async (req, res) => {
  try {
    if (activeCount() >= MAX_ACTIVE) throw new UserError('The server is busy with other clips. Try again in a minute.');
    const url = await checkUrl(req.body && req.body.url);
    res.json({ id: startSource(url).id });
  } catch (e) { res.status(e instanceof UserError ? 400 : 500).json({ error: e instanceof UserError ? e.message : 'Something went wrong.' }); }
});

const pub = (j) => ({ state: j.state, pct: +(j.pct || 0).toFixed(3), title: j.title, error: j.error, duration: j.duration, width: j.width, height: j.height, size: j.size });
app.get('/api/jobs/:id', (req, res) => { const j = isId(req.params.id) && sources.get(req.params.id); if (!j) return res.status(404).json({ error: 'Not found. The video may have expired.' }); j.touched = Date.now(); res.json(pub(j)); });
app.delete('/api/jobs/:id', (req, res) => { const j = isId(req.params.id) && sources.get(req.params.id); if (j) { j.cancelled = true; try { j.proc && j.proc.kill('SIGTERM'); } catch { /* */ } } res.json({ ok: true }); });

app.put('/api/upload', limit(10, 60000), (req, res) => {
  if (activeCount() >= MAX_ACTIVE) return res.status(429).json({ error: 'The server is busy. Try again in a minute.' });
  const id = rid(), dir = path.join(WORK, id); fs.mkdirSync(dir, { recursive: true });
  const ext = (path.extname(String(req.query.name || '')).toLowerCase().match(/^\.[a-z0-9]{1,5}$/) || ['.mp4'])[0];
  const file = path.join(dir, 'upload' + ext), ws = fs.createWriteStream(file); let n = 0, dead = false;
  const job = { id, dir, state: 'preparing', pct: 0, title: String(req.query.name || 'video').slice(0, 160), created: Date.now(), touched: Date.now(), kind: 'upload' };
  sources.set(id, job);
  const fail = (code, msg) => { if (dead) return; dead = true; job.state = 'error'; job.error = msg; ws.destroy(); try { res.status(code).json({ error: msg }); } catch { /* */ } };
  req.on('data', (b) => { n += b.length; if (n > MAX_UPLOAD_MB * 1048576) { req.unpipe(ws); fail(413, `That file is larger than the ${MAX_UPLOAD_MB} MB limit.`); req.resume(); } });
  req.on('aborted', () => fail(499, 'Upload cancelled.'));
  req.pipe(ws);
  ws.on('finish', async () => {
    if (dead) return;
    try { await finishSource(job, file); res.json({ id, ...pub(job) }); }
    catch (e) { job.state = 'error'; job.error = e instanceof UserError ? e.message : 'That file could not be read as a video.'; res.status(400).json({ error: job.error }); }
  });
  ws.on('error', () => fail(500, 'Could not store the upload.'));
});

app.get('/media/:id', (req, res) => { const j = isId(req.params.id) && sources.get(req.params.id); if (!j || j.state !== 'ready') return res.status(404).end(); j.touched = Date.now(); res.sendFile(j.proxyFile || j.file); });

app.post('/api/playable', limit(20, 60000), (req, res) => {
  const j = readySource(req.body && req.body.id); if (!j) return res.status(404).json({ error: 'That video has expired. Load it again.' });
  j.touched = Date.now(); ensurePlayable(j); res.json({ ok: true });
});
app.get('/api/playable/:id', (req, res) => {
  const j = isId(req.params.id) && sources.get(req.params.id); if (!j || j.state !== 'ready') return res.status(404).json({ error: 'That video has expired. Load it again.' });
  j.touched = Date.now();
  res.json({ state: j.playable || j.proxyFile ? 'ready' : j.proxyErr ? 'error' : 'working', pct: j.proxyPct || 0, error: j.proxyErr || '' });
});
app.post('/api/clip', limit(20, 60000), (req, res) => {
  const src = isId(req.body && req.body.id) && sources.get(req.body.id);
  if (!src || src.state !== 'ready') return res.status(404).json({ error: 'That video has expired. Load it again.' });
  if (activeCount() >= MAX_ACTIVE) return res.status(429).json({ error: 'The server is busy with other clips. Try again in a minute.' });
  src.touched = Date.now();
  res.json({ id: startClip(src, req.body).id });
});
app.get('/api/clips/:id', (req, res) => { const j = isId(req.params.id) && clips.get(req.params.id); if (!j) return res.status(404).json({ error: 'Not found.' }); j.touched = Date.now(); res.json(pub(j)); });
app.delete('/api/clips/:id', (req, res) => { const j = isId(req.params.id) && clips.get(req.params.id); if (j) { j.cancelled = true; try { j.proc && j.proc.kill('SIGTERM'); } catch { /* */ } } res.json({ ok: true }); });
app.get('/out/:id', (req, res) => {
  const j = isId(req.params.id) && clips.get(req.params.id); if (!j || j.state !== 'ready') return res.status(404).end();
  j.touched = Date.now();
  if (req.query.download) res.setHeader('Content-Disposition', `attachment; filename="${j.name}-clip.mp4"; filename*=UTF-8''${encodeURIComponent(j.name)}-clip.mp4`);
  res.sendFile(j.file);
});

/* ---------- speech-to-text and clip finding ---------- */
const readySource = (id) => { const j = isId(id) && sources.get(id); return j && j.state === 'ready' ? j : null; };
const clampN = (v, lo, hi, d) => Math.min(hi, Math.max(lo, Number.isFinite(+v) ? +v : d));
app.get('/api/capabilities', async (req, res) => res.json({ ...(await capabilities()), tracking: await tracker.available(), broll: broll.enabled() }));

/** start (or reuse) a transcription of a ready source; shared by the endpoint and by projects */
function startTranscribe(src, lang) {
  const cur = src.stt;
  if (cur && (cur.state === 'working' || (cur.state === 'ready' && (!lang || cur.lang === lang)))) return cur;
  const st = { state: 'working', pct: 0, error: '', lang: lang || 'auto' };
  src.stt = st;
  transcribe(src.file, { dir: src.dir, duration: src.duration, language: st.lang, onProgress: (p) => { st.pct = Math.min(0.99, p); } })
    .then((r) => { st.result = r; st.pct = 1; st.state = 'ready'; src.touched = Date.now(); })
    .catch((e) => { st.state = 'error'; st.error = e instanceof UserError ? e.message : 'The transcription failed.'; if (!(e instanceof UserError)) console.error('[stt]', String(e.stderr || e.message).slice(-500)); });
  return st;
}
app.post('/api/transcribe', limit(12, 60000), (req, res) => {
  const src = readySource(req.body && req.body.id);
  if (!src) return res.status(404).json({ error: 'That video has expired. Load it again.' });
  if (!src.hasAudio) return res.status(400).json({ error: 'This video has no audio to transcribe.' });
  src.touched = Date.now();
  const lang = req.body.language ? String(req.body.language) : null, cur = src.stt;
  const reuse = cur && (cur.state === 'working' || (cur.state === 'ready' && (!lang || cur.lang === lang)));
  if (!reuse && activeCount() >= MAX_ACTIVE) return res.status(429).json({ error: 'The server is busy. Try again in a minute.' });
  startTranscribe(src, lang);
  res.json({ ok: true });
});
app.get('/api/transcribe/:id', (req, res) => {
  const src = readySource(req.params.id);
  if (!src) return res.status(404).json({ error: 'That video has expired. Load it again.' });
  src.touched = Date.now();
  const st = src.stt; if (!st) return res.json({ state: 'idle' });
  if (st.state !== 'ready') return res.json({ state: st.state, pct: +st.pct.toFixed(3), error: st.error });
  res.json({ state: 'ready', pct: 1, language: st.result.language, engine: st.result.engine, words: st.result.words, segments: st.result.segments });
});
app.post('/api/suggest', limit(20, 60000), async (req, res) => {
  const src = readySource(req.body && req.body.id);
  if (!src) return res.status(404).json({ error: 'That video has expired. Load it again.' });
  if (!src.stt || src.stt.state !== 'ready') return res.status(409).json({ error: 'Transcribe the video first.' });
  src.touched = Date.now();
  try {
    if (!src.energy) src.energy = await energyCurve(src.file);
    const minLen = clampN(req.body.minLen, 8, 180, 30), maxLen = clampN(req.body.maxLen, minLen + 5, 240, minLen + 30), count = clampN(req.body.count, 1, 10, 5);
    res.json(await findClips(src.stt.result.words, { energy: src.energy, minLen, maxLen, count, topic: String(req.body.topic || '').slice(0, 200) }));
  } catch (e) { console.error('[suggest]', e.message); res.status(500).json({ error: 'Could not analyse the video.' }); }
});

/* ---------- projects: paste a link, get finished clips (the OpusClip flow) ---------- */
const projects = new Map();
const until = async (fn, ms = 400) => { while (!fn()) await new Promise((r) => setTimeout(r, ms)); };
const hexOr = (v, d) => (/^#[0-9a-f]{6}$/i.test(String(v || '')) ? String(v) : d);
function cleanSettings(s = {}) {
  const st = s.style || {}, fm = s.format || {}, ex = s.extras || {};
  const minLen = clampN(s.minLen, 8, 180, 20);
  return {
    minLen, maxLen: clampN(s.maxLen, minLen + 5, 240, Math.max(90, minLen + 5)), count: clampN(s.count, 1, 10, 5),
    language: /^[a-z]{2,3}$/.test(s.language || '') ? s.language : 'auto',
    topic: String(s.topic || '').slice(0, 200).trim(), from: Math.max(0, num(s.from)), to: Math.max(0, num(s.to)),
    perCue: clampN(s.perCue, 1, 8, 4), height: [0, 480, 720, 1080].includes(+s.height) ? +s.height : 0,
    style: { preset: ['classic', 'outline', 'karaoke', 'pop', 'word'].includes(st.preset) ? st.preset : 'karaoke', size: clampN(st.size, 1.5, 14, 5.4), pos: ['bottom', 'mid', 'top'].includes(st.pos) ? st.pos : 'bottom', color: hexOr(st.color, '#ffffff'), hl: hexOr(st.hl, '#ffe500'), outline: hexOr(st.outline, '#000000'), hookColor: hexOr(st.hookColor, '#e2402b'), caps: st.caps !== false && !!st.caps },
    format: { ratio: RATIOS[fm.ratio] ? fm.ratio : 'original', mode: ['crop', 'blur', 'fit', 'follow'].includes(fm.mode) ? fm.mode : 'crop', fx: clampN(fm.fx, 0, 1, 0.5), fy: clampN(fm.fy, 0, 1, 0.5) },
    extras: { hook: ex.hook !== false, broll: !!ex.broll, hookSec: 3, silence: !!ex.silence, silenceLevel: ['gentle', 'normal', 'tight'].includes(ex.silenceLevel) ? ex.silenceLevel : 'normal', enhance: !!ex.enhance },
  };
}
function clipBody(p, src, c) {
  const set = p.settings;
  const cues = relCues(genCues(src.stt.result.words, c.start, c.end, { perCue: set.perCue, maxChars: set.format.ratio === 'original' ? 42 : 26 }), c.start, c.end);
  return { start: c.start, end: c.end, cues, cuts: [], style: set.style, format: set.format, height: set.height, name: `${p.title || 'clip'} ${c.i + 1}`,
    extras: { hook: set.extras.hook ? c.title : '', broll: set.extras.broll, hookSec: set.extras.hookSec, silence: set.extras.silence, silenceLevel: set.extras.silenceLevel, enhance: set.extras.enhance } };
}
async function renderInto(p, src, c, body) {
  const r = c.render = { state: 'working', pct: 0, clipId: null, size: 0, error: '' };
  const job = startClip(src, body);
  r.clipId = job.id; p.live.add(job);
  await until(() => { r.pct = job.pct; p.touched = Date.now(); return job.state !== 'working'; });
  p.live.delete(job);
  if (job.state === 'ready') Object.assign(r, { state: 'ready', pct: 1, size: job.size, credits: job.credits || [], note: job.note || '' });
  else Object.assign(r, { state: 'error', error: job.error });
}
async function renderAll(p, src) {
  p.state = 'working'; p.step = 'render'; p.pct = 0; let done = 0;
  for (const c of p.clips) { c.render = { state: 'queued', pct: 0, clipId: null, size: 0, error: '' }; }
  for (const c of p.clips) {
    if (p.cancelled) break;
    await renderInto(p, src, c, clipBody(p, src, c)); p.pct = ++done / p.clips.length;
  }
}
function startProject({ url, sourceId, settings }) {
  const id = rid();
  const p = { id, state: 'working', step: 'download', pct: 0, title: '', sourceId: sourceId || null, duration: 0, engine: '', error: '', settings, clips: [], created: Date.now(), touched: Date.now(), cancelled: false, live: new Set() };
  projects.set(id, p);
  (async () => {
    try {
      let src;
      if (sourceId) { src = readySource(sourceId); if (!src) throw new UserError('That video has expired. Upload it again.'); }
      else {
        const job = startSource(url, { height: p.settings.height }); p.sourceId = job.id; p.live.add(job);
        await until(() => { p.pct = job.pct; p.sub = job.state; p.speed = job.speed || ''; p.eta = job.eta || ''; p.touched = Date.now(); return p.cancelled || job.state === 'ready' || job.state === 'error'; });
        if (p.cancelled) { job.cancelled = true; try { job.proc && job.proc.kill('SIGTERM'); } catch { /* */ } throw new UserError('Cancelled.'); }
        if (job.state === 'error') throw new UserError(job.error);
        src = job;
      }
      p.title = String(src.title || 'video').replace(/\.[a-z0-9]{2,4}$/i, ''); p.duration = src.duration;
      if (!src.hasAudio) throw new UserError('This video has no audio, so Klick cannot find clips in it.');
      p.step = 'transcribe'; p.pct = 0;
      const st = startTranscribe(src, p.settings.language);
      await until(() => { p.pct = st.pct; p.touched = Date.now(); return p.cancelled || st.state !== 'working'; });
      if (p.cancelled) throw new UserError('Cancelled.');
      if (st.state === 'error') throw new UserError(st.error);
      p.step = 'find'; p.pct = 0;
      const to = p.settings.to > p.settings.from ? p.settings.to : Infinity;
      const words = st.result.words.filter((w) => w.s >= p.settings.from && w.e <= to);
      if (!src.energy) src.energy = await energyCurve(src.file);
      const r = await findClips(words, { energy: src.energy, minLen: p.settings.minLen, maxLen: p.settings.maxLen, count: p.settings.count, topic: p.settings.topic });
      if (!r.clips.length) throw new UserError('No strong clips were found. Try a different length, topic or timeframe.');
      p.engine = r.engine;
      p.clips = r.clips.map((c, i) => ({ i, start: c.start, end: c.end, score: c.score, scores: c.scores, title: c.title, description: c.description, hashtags: c.hashtags, reason: c.reason, render: { state: 'queued', pct: 0, clipId: null, size: 0, error: '' } }));
      await renderAll(p, src);
      if (p.cancelled) throw new UserError('Cancelled.');
      p.state = 'ready'; p.step = 'done'; p.pct = 1;
    } catch (e) {
      p.state = 'error'; p.error = e instanceof UserError ? e.message : 'Something went wrong while making the clips.';
      if (!(e instanceof UserError)) console.error('[project]', id, e.stack || e.message);
    }
  })();
  return p;
}
function pubProject(p) {
  const src = sources.get(p.sourceId); p.touched = Date.now();
  if (src) src.touched = Date.now();
  for (const c of p.clips) { const j = c.render.clipId && clips.get(c.render.clipId); if (j) j.touched = Date.now(); }
  return {
    id: p.id, state: p.state, step: p.step, sub: p.sub || '', speed: p.speed || '', eta: p.eta || '', pct: +(p.pct || 0).toFixed(3), title: p.title, sourceId: p.sourceId, duration: p.duration, engine: p.engine, error: p.error, settings: p.settings,
    language: (src && src.stt && src.stt.result && src.stt.result.language) || '',
    clips: p.clips.map((c) => ({ i: c.i, start: c.start, end: c.end, score: c.score, scores: c.scores, title: c.title, description: c.description, hashtags: c.hashtags, reason: c.reason, render: c.render })),
  };
}
const projectOf = (id) => (isId(id) && projects.get(id)) || null;
const workingProjects = () => [...projects.values()].filter((p) => p.state === 'working').length;

app.post('/api/projects', limit(8, 60000), async (req, res) => {
  try {
    const b = req.body || {};
    if (workingProjects() >= MAX_ACTIVE) throw new UserError('The server is busy making other clips. Try again in a few minutes.');
    let url = null;
    if (b.sourceId) { if (!readySource(b.sourceId)) return res.status(404).json({ error: 'That video has expired. Upload it again.' }); }
    else url = await checkUrl(b.url);
    res.json({ id: startProject({ url, sourceId: b.sourceId || null, settings: cleanSettings(b.settings) }).id });
  } catch (e) { res.status(e instanceof UserError ? 400 : 500).json({ error: e instanceof UserError ? e.message : 'Something went wrong.' }); }
});
app.get('/api/projects/:id', (req, res) => { const p = projectOf(req.params.id); if (!p) return res.status(404).json({ error: 'This project has expired.' }); res.json(pubProject(p)); });
app.delete('/api/projects/:id', (req, res) => {
  const p = projectOf(req.params.id); if (p) { p.cancelled = true; for (const j of p.live) { j.cancelled = true; try { j.proc && j.proc.kill('SIGTERM'); } catch { /* */ } } }
  res.json({ ok: true });
});
/** apply a new caption template / shape / extras to every clip */
app.post('/api/projects/:id/restyle', limit(10, 60000), (req, res) => {
  const p = projectOf(req.params.id), src = p && sources.get(p.sourceId);
  if (!p || !src) return res.status(404).json({ error: 'This project has expired.' });
  if (p.state === 'working') return res.status(409).json({ error: 'Wait for the clips to finish first.' });
  const b = req.body || {};
  p.settings = cleanSettings({ ...p.settings, style: b.style || p.settings.style, format: b.format || p.settings.format, extras: b.extras || p.settings.extras, height: b.height ?? p.settings.height, perCue: b.perCue ?? p.settings.perCue });
  p.cancelled = false; p.error = '';
  renderAll(p, src).then(() => { p.state = p.cancelled ? 'error' : 'ready'; p.step = 'done'; p.pct = 1; }).catch((e) => { p.state = 'error'; p.error = 'Re-rendering failed.'; console.error('[restyle]', e.message); });
  res.json({ ok: true });
});
/** re-render one clip with settings sent from the editor */
app.post('/api/projects/:id/clips/:i/render', limit(20, 60000), (req, res) => {
  const p = projectOf(req.params.id), src = p && sources.get(p.sourceId), c = p && p.clips[+req.params.i];
  if (!p || !src || !c) return res.status(404).json({ error: 'This clip has expired.' });
  const b = req.body || {};
  if (Number.isFinite(+b.start) && Number.isFinite(+b.end) && +b.end > +b.start) { c.start = +b.start; c.end = +b.end; }
  if (b.title) c.title = String(b.title).slice(0, 100);
  renderInto(p, src, c, { ...b, name: `${p.title || 'clip'} ${c.i + 1}` }).catch((e) => console.error('[clip re-render]', e.message));
  res.json({ ok: true });
});
app.get('/api/projects/:id/zip', (req, res) => {
  const p = projectOf(req.params.id); if (!p) return res.status(404).end();
  const ready = p.clips.filter((c) => c.render.state === 'ready' && clips.get(c.render.clipId));
  if (!ready.length) return res.status(404).json({ error: 'No clips are ready yet.' });
  res.setHeader('Content-Type', 'application/zip');
  const zname = (p.title || 'klick-clips').replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 60) || 'klick-clips';
  res.setHeader('Content-Disposition', `attachment; filename="clips.zip"; filename*=UTF-8''${encodeURIComponent(zname)}.zip`);
  const zip = archiver('zip', { store: true }); zip.on('error', () => res.end()); zip.pipe(res);
  ready.forEach((c) => zip.file(clips.get(c.render.clipId).file, { name: `${String(c.i + 1).padStart(2, '0')} ${c.title.replace(/[^\p{L}\p{N} ._-]+/gu, '').trim().slice(0, 60) || 'clip'}.mp4` }));
  zip.finalize();
});

/** face / speaker track for the editor preview */
app.post('/api/track', limit(12, 60000), async (req, res) => {
  try {
    const b = req.body || {}, src = readySource(b.id);
    if (!src) return res.status(404).json({ error: 'This video is no longer on the server. Load it again.' });
    if (!RATIOS[b.ratio]) throw new UserError('Choose a vertical, square or portrait shape first.');
    const start = Math.max(0, num(b.start)), end = Math.min(src.duration, num(b.end, src.duration));
    if (!(end - start >= 0.2)) throw new UserError('The clip is too short.');
    if (end - start > MAX_CLIP_MIN * 60) throw new UserError('That clip is too long to track.');
    const t = await faceTrack(src, start, end - start, b.ratio, null);
    res.json({ faces: t.faces, speakers: t.speakers, coverage: t.coverage, keys: t.keys });
  } catch (e) { res.status(e instanceof UserError ? 400 : 500).json({ error: e instanceof UserError ? e.message : 'Face tracking failed.' }); if (!(e instanceof UserError)) console.error('[track]', String(e.stderr || e.message).slice(-400)); }
});
app.use(express.static(path.join(__dirname, 'public'), { maxAge: 0 }));

/* ---------- cleanup ---------- */
function sweep() {
  const now = Date.now();
  for (const m of [sources, clips]) for (const [id, j] of m) {
    if (['resolving', 'downloading', 'preparing', 'working'].includes(j.state) && now - j.touched < 3 * 3600 * 1000) continue;
    if (now - j.touched > TTL_MS) { try { j.proc && j.proc.kill('SIGKILL'); } catch { /* */ } fs.rmSync(j.dir || path.join(WORK, 'c-' + id), { recursive: true, force: true }); m.delete(id); }
  }
}
setInterval(() => { sweep(); const now = Date.now(); for (const [id, p] of projects) if (p.state !== 'working' && now - p.touched > TTL_MS) projects.delete(id); }, 60000).unref();
const stop = () => { try { fs.rmSync(WORK, { recursive: true, force: true }); } catch { /* */ } process.exit(0); };
process.on('SIGINT', stop); process.on('SIGTERM', stop);

if (require.main === module) {
  app.listen(PORT, async () => {
    console.log(`Klick is running at http://localhost:${PORT}`);
    try {
      const c = await capabilities();
      console.log(`Speech-to-text: ${c.stt ? (c.stt === 'openai' ? 'on (Groq or OpenAI API)' : 'on (' + c.stt + ')') : 'NOT set up (add GROQ_API_KEY to .env)'}`);
      console.log(`Claude ranking: ${c.llm ? 'on' : 'off'} | Face tracking: ${(await tracker.available()) ? 'on' : 'off (run: pip install "opencv-python-headless<5" numpy)'} | B-roll: ${broll.enabled() ? 'on' : 'off (add PIXABAY_API_KEY or PEXELS_API_KEY to .env)'}`);
    } catch { /* */ }
  });
}
module.exports = { app, buildAss };
