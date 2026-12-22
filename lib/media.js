'use strict';
const { execFile, spawn } = require('child_process');
const { UserError } = require('./errors');
const { parseSilence } = require('./edit');

const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';

const sh = (cmd, args, opts = {}) => new Promise((res, rej) => {
  execFile(cmd, args, { maxBuffer: 256 * 1024 * 1024, ...opts }, (err, stdout, stderr) => {
    if (err) { err.stderr = stderr; rej(err); } else res({ stdout, stderr });
  });
});

async function probe(file) {
  const { stdout } = await sh(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (!v) throw new UserError('That file has no video track.');
  let w = v.width, h = v.height, rot = 0;
  const sd = (v.side_data_list || []).find((d) => d.rotation !== undefined);
  if (sd) rot = Math.abs(Math.round(+sd.rotation)) % 360; else if (v.tags && v.tags.rotate) rot = Math.abs(+v.tags.rotate) % 360;
  if (rot === 90 || rot === 270) [w, h] = [h, w];
  let fps = 30;
  const m = String(v.avg_frame_rate || v.r_frame_rate || '').match(/^(\d+)\/(\d+)$/);
  if (m && +m[2] > 0 && +m[1] > 0) fps = Math.min(60, Math.max(10, +m[1] / +m[2]));
  return {
    width: w, height: h, fps, duration: parseFloat(j.format?.duration || v.duration || 0), vcodec: v.codec_name,
    container: j.format?.format_name || '', hasAudio: (j.streams || []).some((s) => s.codec_type === 'audio'),
  };
}

/** silent stretches inside [start, start+len) of the source, in clip time */
async function silenceRanges(file, start, len, { db = -32, minDur = 0.45 } = {}) {
  const args = ['-hide_banner', '-nostats', '-ss', String(start), '-t', String(len), '-i', file, '-vn', '-af', `silencedetect=noise=${db}dB:d=${minDur}`, '-f', 'null', '-'];
  const { stderr } = await sh(FFMPEG, args, { timeout: 15 * 60 * 1000 });
  return parseSilence(stderr, len);
}

/** loudness per second (dB RMS, -90..0) over the whole file; used to score "energy" of candidate clips */
function energyCurve(file) {
  return new Promise((res) => {
    const args = ['-hide_banner', '-nostats', '-i', file, '-vn', '-ac', '1', '-af', 'aresample=8000,asetnsamples=n=8000:p=0,astats=metadata=1:reset=1,ametadata=print:key=lavfi.astats.Overall.RMS_level:file=-', '-f', 'null', '-'];
    const p = spawn(FFMPEG, args); let buf = ''; const curve = [];
    p.stdout.on('data', (b) => {
      buf += b; let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i); buf = buf.slice(i + 1);
        const m = line.match(/RMS_level=(-?[\d.]+|-?inf)/i);
        if (m) { const v = /inf/i.test(m[1]) ? -90 : +m[1]; curve.push(Math.max(-90, Math.min(0, v))); }
      }
    });
    p.stderr.on('data', () => {});
    p.on('error', () => res(curve));
    p.on('close', () => res(curve));
  });
}

module.exports = { sh, probe, silenceRanges, energyCurve, FFMPEG, FFPROBE };
