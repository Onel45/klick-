'use strict';
/** Output size and the ffmpeg filter graph that reframes the picture (crop with focus, blurred fill, or letterbox). */
const RATIOS = { '9:16': [9, 16], '1:1': [1, 1], '4:5': [4, 5] };
const even = (n) => Math.max(2, Math.round(n / 2) * 2);
const num = (n) => (Math.round(n * 10000) / 10000).toString();

/** @param {number} sel the "Size" choice: 0 = original, otherwise 1080/720/480 */
function geometry(srcW, srcH, ratio, sel) {
  if (!RATIOS[ratio]) {
    let W = srcW, H = srcH;
    if (sel && H > sel) { W = (W * sel) / H; H = sel; }
    return { W: even(W), H: even(H), reframed: false };
  }
  const [rw, rh] = RATIOS[ratio];
  const W = even([480, 720, 1080].includes(+sel) ? +sel : 1080);
  return { W, H: even((W * rh) / rw), reframed: true };
}

/**
 * Filter-graph pieces that turn `[inLabel]` into `[outLabel]`.
 * @returns {string[]}
 */
/** piecewise-linear ffmpeg expression of t through keys [[t, v], ...] (no nesting, so it stays cheap per frame) */
function pwl(keys) {
  let e = num(keys[0][1]);
  for (let i = 1; i < keys.length; i++) {
    const d = keys[i][0] - keys[i - 1][0], dv = keys[i][1] - keys[i - 1][1];
    if (d <= 1e-4 || Math.abs(dv) < 1e-5) continue;
    e += `+${num(dv / d)}*clip(t-${num(keys[i - 1][0])},0,${num(d)})`;
  }
  return e;
}

function reframeGraph(inLabel, outLabel, { W, H, reframed }, { mode = 'crop', fx = 0.5, fy = 0.5, keys = null } = {}) {
  if (reframed && mode === 'follow' && keys && keys.length) {
    const kx = pwl(keys.map((k) => [k[0], Math.min(1, Math.max(0, k[1]))])), ky = pwl(keys.map((k) => [k[0], Math.min(1, Math.max(0, k[2]))]));
    return [`[${inLabel}]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}:x='(in_w-out_w)*(${kx})':y='(in_h-out_h)*(${ky})',setsar=1[${outLabel}]`];
  }
  if (mode === 'follow') mode = 'crop';
  const x = num(Math.min(1, Math.max(0, fx))), y = num(Math.min(1, Math.max(0, fy)));
  if (!reframed) return [`[${inLabel}]scale=${W}:${H}:flags=lanczos,setsar=1[${outLabel}]`];
  if (mode === 'fit') return [`[${inLabel}]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos,pad=${W}:${H}:(ow-iw)/2:(oh-ih)/2:black,setsar=1[${outLabel}]`];
  if (mode === 'blur') {
    return [
      `[${inLabel}]split=2[kbg][kfg]`,
      `[kbg]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},scale=iw/8:ih/8,gblur=sigma=5,scale=${W}:${H},eq=brightness=-0.1:saturation=1.1[kb]`,
      `[kfg]scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=lanczos[kf]`,
      `[kb][kf]overlay=(W-w)/2:(H-h)/2,setsar=1[${outLabel}]`,
    ];
  }
  return [`[${inLabel}]scale=${W}:${H}:force_original_aspect_ratio=increase:flags=lanczos,crop=${W}:${H}:(in_w-out_w)*${x}:(in_h-out_h)*${y},setsar=1[${outLabel}]`];
}

module.exports = { RATIOS, geometry, reframeGraph, pwl };
