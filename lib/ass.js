'use strict';
/**
 * Builds an ASS subtitle file for ffmpeg's libass renderer.
 * Presets: classic (dark box), outline, karaoke (whole phrase, active word coloured), pop (2-3 words at a time, active word enlarged).
 * Cue times are on the OUTPUT timeline (seconds).
 */
const FONT = process.env.CAPTION_FONT || 'Inter';

const assTime = (t) => {
  const cs = Math.round(Math.max(0, t) * 100), h = Math.floor(cs / 360000), m = Math.floor((cs % 360000) / 6000), s = Math.floor((cs % 6000) / 100), c = cs % 100;
  return `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}.${String(c).padStart(2, '0')}`;
};
const hex6 = (hex, dflt) => { const m = /^#?([0-9a-f]{6})$/i.exec(hex || ''); return (m ? m[1] : dflt).toUpperCase(); };
/** style-field colour &HAABBGGRR */
const styleColor = (hex, dflt = 'FFFFFF', alpha = 0) => { const x = hex6(hex, dflt); return `&H${alpha.toString(16).toUpperCase().padStart(2, '0')}${x.slice(4, 6)}${x.slice(2, 4)}${x.slice(0, 2)}`; };
/** inline-tag colour &HBBGGRR& */
const tagColor = (hex, dflt = 'FFFFFF') => { const x = hex6(hex, dflt); return `&H${x.slice(4, 6)}${x.slice(2, 4)}${x.slice(0, 2)}&`; };

function esc(text, caps) {
  let t = String(text).replace(/\\/g, '/').replace(/[{}]/g, (m) => (m === '{' ? '(' : ')')).replace(/\r/g, '');
  if (caps) t = t.toLocaleUpperCase();
  return t.split('\n').map((s) => s.trim()).filter(Boolean).join('\\N');
}
/** words for a cue; if the cue has none, spread its text evenly across its duration */
function wordsOf(c) {
  if (Array.isArray(c.words) && c.words.length) return c.words;
  const toks = String(c.t).split(/\s+/).filter(Boolean); if (!toks.length) return [];
  const per = (c.e - c.s) / toks.length;
  return toks.map((w, i) => ({ w, s: c.s + i * per, e: c.s + (i + 1) * per }));
}
/** groups of up to `max` words, split at pauses; mirrored in the browser preview */
function chunkWords(ws, max = 3, gap = 0.5) {
  const out = []; let cur = [];
  ws.forEach((w, i) => {
    if (cur.length && (cur.length >= max || w.s - ws[i - 1].e > gap)) { out.push(cur); cur = []; }
    cur.push(w);
  });
  if (cur.length) out.push(cur);
  return out;
}

function buildAss(cues, W, H, style = {}, extra = {}) {
  const preset = ['classic', 'outline', 'karaoke', 'pop', 'word'].includes(style.preset) ? style.preset : (style.bg === 'outline' ? 'outline' : 'classic');
  const size = Math.min(14, Math.max(1.5, +style.size || 4.6));
  const fs = Math.round((W * size / 100) * 1.18);
  const pos = ['bottom', 'mid', 'top'].includes(style.pos) ? style.pos : 'bottom';
  const align = pos === 'bottom' ? 2 : pos === 'mid' ? 5 : 8;
  const caps = !!style.caps;
  const box = preset === 'classic';
  const heavy = preset === 'pop' || preset === 'word';
  const marginV = Math.round(H * (pos === 'bottom' ? 0.07 : 0.06)), marginLR = Math.round(W * 0.07);
  const primary = styleColor(style.color, 'FFFFFF');
  const hl = tagColor(style.hl, 'FFE500'), base = tagColor(style.color, 'FFFFFF');
  const outline = box ? Math.max(2, Math.round(fs * 0.12)) : Math.max(2, Math.round(fs * (heavy ? 0.13 : 0.09)));
  const ocol = styleColor(style.outline, '000000', box ? 0x4D : 0);
  const main = ['Style: Klick', FONT, fs, primary, primary, ocol, '&H80000000', -1, 0, 0, 0, 100, 100, 0, 0, box ? 3 : 1, outline, heavy ? 2 : 0, align, marginLR, marginLR, marginV, 1].join(',');

  const hookFs = Math.round(W * 0.062 * 1.18);
  const hookLine = ['Style: Hook', FONT, hookFs, '&H00FFFFFF', '&H00FFFFFF', styleColor(extra.hookColor, 'E2402B', 0), '&H00000000', -1, 0, 0, 0, 100, 100, 0, 0, 3, Math.round(hookFs * 0.18), 0, 8, Math.round(W * 0.1), Math.round(W * 0.1), Math.round(H * 0.09), 1].join(',');

  const head = `[Script Info]\nScriptType: v4.00+\nPlayResX: ${W}\nPlayResY: ${H}\nWrapStyle: 0\nScaledBorderAndShadow: yes\n\n[V4+ Styles]\nFormat: Name,Fontname,Fontsize,PrimaryColour,SecondaryColour,OutlineColour,BackColour,Bold,Italic,Underline,StrikeOut,ScaleX,ScaleY,Spacing,Angle,BorderStyle,Outline,Shadow,Alignment,MarginL,MarginR,MarginV,Encoding\n${main}\n${hookLine}\n\n[Events]\nFormat: Layer,Start,End,Style,Name,MarginL,MarginR,MarginV,Effect,Text\n`;
  const ev = [];
  const D = (s, e, text, st = 'Klick', layer = 0) => { if (e > s) ev.push(`Dialogue: ${layer},${assTime(s)},${assTime(e)},${st},,0,0,0,,${text}`); };

  for (const c of cues) {
    if (preset === 'classic' || preset === 'outline') { D(c.s, c.e, esc(c.t, caps)); continue; }
    const ws = wordsOf(c); if (!ws.length) continue;
    const word = (w, on, scale) => `{\\1c${on ? hl : base}${scale ? (on ? (preset === 'word' ? '\\fscx110\\fscy110' : '\\fscx118\\fscy118') : '\\fscx100\\fscy100') : ''}}${esc(w.w, caps)}`;
    if (preset === 'karaoke') {
      // the whole phrase stays on screen; one event per word colours the word being spoken
      ws.forEach((w, i) => {
        const s = i === 0 ? c.s : w.s, e = i === ws.length - 1 ? c.e : ws[i + 1].s;
        D(s, e, ws.map((x, j) => word(x, j === i, false)).join(' ') + `{\\1c${base}}`);
      });
    } else {
      // pop: short chunks, one event per word inside the chunk
      for (const ch of chunkWords(ws, preset === 'word' ? 1 : 3, 0.5)) {
        ch.forEach((w, i) => {
          const s = i === 0 ? ch[0].s : w.s, e = i === ch.length - 1 ? Math.max(ch[ch.length - 1].e, w.s + 0.08) : ch[i + 1].s;
          D(s, e, ch.map((x, j) => word(x, j === i, true)).join(' ') + `{\\1c${base}\\fscx100\\fscy100}`);
        });
      }
    }
  }
  if (extra.hook && String(extra.hook).trim()) {
    const sec = Math.min(8, Math.max(1, +extra.hookSec || 3));
    D(0.1, sec, `{\\fad(250,250)}${esc(extra.hook, true)}`, 'Hook', 1);
  }
  return head + ev.join('\n') + '\n';
}

module.exports = { buildAss, assTime, chunkWords, wordsOf, styleColor, tagColor };
