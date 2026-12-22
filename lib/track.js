'use strict';
/** Face and active-speaker tracking, done by track/follow.py (OpenCV). Optional: without it, "follow" falls back to a centred crop. */
const { spawn } = require('child_process');
const path = require('path');
const { UserError } = require('./errors');

const PY = process.env.PYTHON_BIN || (process.platform === 'win32' ? 'python' : 'python3');
const SCRIPT = path.join(__dirname, '..', 'track', 'follow.py');
let avail = null;

function run(args, timeoutMs, onProc) {
  return new Promise((resolve, reject) => {
    const p = spawn(PY, args, { windowsHide: true });
    if (onProc) onProc(p);
    let out = '', err = '';
    const to = setTimeout(() => { try { p.kill('SIGKILL'); } catch { /* */ } }, timeoutMs);
    p.stdout.on('data', (b) => { out += b; });
    p.stderr.on('data', (b) => { err = (err + b).slice(-2000); });
    p.on('error', (e) => { clearTimeout(to); reject(e); });
    p.on('close', (code) => { clearTimeout(to); code === 0 ? resolve(out) : reject(Object.assign(new Error('tracker exited ' + code), { stderr: err })); });
  });
}

/** true when python3 with OpenCV and the bundled face models can be used */
function available() {
  if (!avail) avail = run(['-c', 'import cv2,numpy,os;assert os.path.exists(cv2.data.haarcascades+"haarcascade_frontalface_alt2.xml")'], 30000).then(() => true, () => false);
  return avail;
}

/**
 * @returns {{faces:number,speakers:number,coverage:number,keys:number[][]}} keys are [seconds from start, fx, fy]
 */
async function trackFaces(file, start, len, aspect, onProc) {
  if (!(await available())) throw new UserError('Face tracking needs Python with OpenCV on the server. Run: pip install opencv-python-headless');
  const out = await run([SCRIPT, file, String(start), String(len), String(aspect)], 10 * 60000, onProc);
  const j = JSON.parse(out.trim().split('\n').pop());
  if (!j || !Array.isArray(j.keys)) throw new Error('bad tracker output');
  return j;
}

module.exports = { available, trackFaces };
