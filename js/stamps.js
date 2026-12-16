// Stamps: tap to drop a ready-made mark (check, cross, dot, circle, name seal, "확인") or an image of your own seal.
// Each stamp is drawn to a PNG once and placed as an image annotation, so it saves into the PDF like a signature.
import { el, toast } from './util.js';
import { CFG, saveCfg } from './state.js';

const KEY = 'customStamps';
export const loadCustom = () => { try { return JSON.parse(localStorage.getItem(KEY) || '[]'); } catch { return []; } };
const storeCustom = (l) => localStorage.setItem(KEY, JSON.stringify(l.slice(0, 12)));

/** built-in stamps: label, default width (pt), whether the colour is the user's pick */
export const BUILTIN = [
  { id: 'check', label: '체크', size: 11 },
  { id: 'cross', label: '엑스', size: 10 },
  { id: 'dot', label: '점', size: 6 },
  { id: 'ring', label: '동그라미', size: 14 },
  { id: 'letter', label: '글자 도장', size: 22, seal: true },
  { id: 'sealRound', label: '인감날인', size: 30, seal: true },
  { id: 'plate', label: '명판날인', size: 44, seal: true },
  { id: 'ok', label: '확인', size: 38, seal: true },
];

export function stampCfg() {
  const c = CFG.stamp || (CFG.stamp = {});
  if (!c.kind || c.kind === 'sealSquare') c.kind = 'check';
  c.color ||= '#212121';
  c.sealColor ||= '#D32F2F';
  c.sizes ||= {};
  if (c.name == null) c.name = '';
  if (c.letter == null) c.letter = '인';
  return c;
}
export const sizeOf = (id) => {
  const c = stampCfg();
  return c.sizes[id] || BUILTIN.find((b) => b.id === id)?.size || loadCustom().find((s) => s.id === id)?.size || 30;
};

const SERIF = '"Noto Serif KR", "Nanum Myeongjo", Batang, "AppleMyungjo", serif';
/** rough ink edge, like a real rubber stamp: knock out a few tiny specks */
function wear(ctx, w, h, seed = 7) {
  let s = seed;
  const rnd = () => ((s = (s * 16807) % 2147483647) / 2147483647);
  ctx.save();
  ctx.globalCompositeOperation = 'destination-out';
  for (let i = 0; i < (w * h) / 900; i++) {
    ctx.globalAlpha = 0.25 + rnd() * 0.5;
    ctx.beginPath(); ctx.arc(rnd() * w, rnd() * h, 0.6 + rnd() * 1.6, 0, Math.PI * 2); ctx.fill();
  }
  ctx.restore();
}
/** text inside each text stamp, editable per stamp */
export const TEXT_MAX = { letter: 2, sealRound: 4, ok: 6, plate: 60 };
const TEXT_DEFAULT = { letter: '인', sealRound: '인감날인', ok: '확인', plate: '명판날인' };
export function textOf(id) {
  const c = stampCfg();
  c.texts ||= {};
  let t = c.texts[id];
  if (t == null) t = id === 'letter' ? c.letter : '';
  // 명판 keeps its spaces and uses "/" between lines; the other stamps are a few letters
  t = id === 'plate' ? (t || '').split('/').map((l) => l.trim()).filter(Boolean).join('/').slice(0, 60) : (t || '').replace(/\s+/g, '').slice(0, TEXT_MAX[id] || 4);
  return t || TEXT_DEFAULT[id] || '';
}
export function setText(id, t) { const c = stampCfg(); c.texts ||= {}; c.texts[id] = (t || '').trim(); saveCfg(); }

/** draw a stamp → { dataUrl, w, h } (px; aspect ratio is what matters) */
export function renderStamp(id) {
  const c = stampCfg();
  const custom = loadCustom().find((s) => s.id === id);
  if (custom) return custom;
  const b = BUILTIN.find((x) => x.id === id) || BUILTIN[0];
  const color = b.seal ? c.sealColor : c.color;
  const S = 256;
  let W = S, H = S;
  let plateLines = [];
  if (b.id === 'plate') {
    plateLines = textOf('plate').split('/');
    const fs = S * 0.2, m = el('canvas').getContext('2d');
    m.font = `700 ${fs}px ${SERIF}`;
    const tw = Math.max(...plateLines.map((l) => m.measureText(l).width));
    W = Math.max(Math.round(S * 0.6), Math.round(tw + fs * 1.4));
    H = Math.round(plateLines.length * fs * 1.35 + fs * 0.9);
  }
  let okText = '';
  if (b.id === 'ok') {
    H = Math.round(S * 0.55);
    const ch = [...textOf('ok')];
    okText = ch.length <= 2 ? ch.join(' ') : ch.join('');
    const m = el('canvas').getContext('2d');
    m.font = `800 ${H * 0.52}px ${SERIF}`;
    W = Math.max(Math.round(S * 0.6), Math.round(m.measureText(okText).width + H * 0.7));
  }
  if (b.id === 'sealRound' && [...textOf('sealRound')].length === 3) W = Math.round(S * 0.78);
  const cv = el('canvas'); cv.width = W; cv.height = H;
  const x = cv.getContext('2d');
  x.strokeStyle = x.fillStyle = color; x.lineCap = 'round'; x.lineJoin = 'round';
  switch (b.id) {
    case 'check':
      x.lineWidth = S * 0.13;
      x.beginPath(); x.moveTo(S * 0.12, S * 0.52); x.lineTo(S * 0.4, S * 0.8); x.lineTo(S * 0.9, S * 0.18); x.stroke();
      break;
    case 'cross':
      x.lineWidth = S * 0.13;
      x.beginPath(); x.moveTo(S * 0.15, S * 0.15); x.lineTo(S * 0.85, S * 0.85); x.moveTo(S * 0.85, S * 0.15); x.lineTo(S * 0.15, S * 0.85); x.stroke();
      break;
    case 'dot':
      x.beginPath(); x.arc(S / 2, S / 2, S * 0.42, 0, Math.PI * 2); x.fill();
      break;
    case 'ring':
      x.lineWidth = S * 0.07;
      x.beginPath(); x.ellipse(S / 2, S / 2, S * 0.44, S * 0.44, 0, 0, Math.PI * 2); x.stroke();
      break;
    case 'letter': {
      // thin ring with one or two letters, slightly see-through like stamp ink (인, 감, 검, 필 …)
      const ch = [...textOf('letter')];
      x.globalAlpha = 0.85;
      x.lineWidth = S * 0.035;
      x.beginPath(); x.arc(S / 2, S / 2, S / 2 - S * 0.03, 0, Math.PI * 2); x.stroke();
      x.textAlign = 'center'; x.textBaseline = 'middle';
      x.font = `500 ${S * (ch.length === 1 ? 0.5 : 0.34)}px Pretendard, "Malgun Gothic", "Apple SD Gothic Neo", sans-serif`;
      if (ch.length === 1) x.fillText(ch[0], S / 2, S * 0.53);
      else { x.fillText(ch[0], S / 2, S * 0.33); x.fillText(ch[1], S / 2, S * 0.69); }
      x.globalAlpha = 1;
      break;
    }
    case 'sealRound': {
      const ch = [...textOf('sealRound')];
      x.lineWidth = S * 0.055;
      x.beginPath(); x.ellipse(W / 2, H / 2, W / 2 - S * 0.04, H / 2 - S * 0.04, 0, 0, Math.PI * 2); x.stroke();
      x.textAlign = 'center'; x.textBaseline = 'middle';
      if (ch.length <= 2) {
        x.font = `700 ${S * (ch.length === 1 ? 0.5 : 0.36)}px ${SERIF}`;
        if (ch.length === 1) x.fillText(ch[0], W / 2, H / 2 + S * 0.02);
        else { x.fillText(ch[0], W / 2, H * 0.32); x.fillText(ch[1], W / 2, H * 0.7); }
      } else if (ch.length === 3) {
        // 3 letters: stacked top to bottom in a tall oval
        const fs = S * 0.25;
        x.font = `700 ${fs}px ${SERIF}`;
        for (let i = 0; i < 3; i++) x.fillText(ch[i], W / 2, H * (0.25 + 0.25 * i) + S * 0.01);
      } else {
        // 4 letters (인감날인): two lines of two in a round circle
        x.font = `700 ${S * 0.27}px ${SERIF}`;
        x.fillText(ch[0] + ch[1], W / 2, H * 0.36); x.fillText(ch[2] + ch[3], W / 2, H * 0.66);
      }
      wear(x, W, H, 11);
      break;
    }
    case 'sealSquare': {
      // traditional order: right column top→bottom, then left column; 3 letters get "인" at the end
      let ch = [...textOf('sealSquare')];
      if (ch.length === 3) ch.push('인');
      if (ch.length === 2) ch = [ch[0], ch[1], '지', '인'];
      if (ch.length === 1) ch = [ch[0], '인'];
      const m = S * 0.06;
      x.lineWidth = S * 0.06;
      x.strokeRect(m, m, S - 2 * m, S - 2 * m);
      x.textAlign = 'center'; x.textBaseline = 'middle';
      if (ch.length === 2) {
        x.font = `700 ${S * 0.36}px ${SERIF}`;
        x.fillText(ch[0], S / 2, S * 0.31); x.fillText(ch[1], S / 2, S * 0.7);
      } else {
        x.font = `700 ${S * 0.34}px ${SERIF}`;
        const pos = [[0.72, 0.31], [0.72, 0.71], [0.28, 0.31], [0.28, 0.71]];
        ch.slice(0, 4).forEach((t, i) => x.fillText(t, S * pos[i][0], S * pos[i][1]));
      }
      wear(x, S, S, 5);
      break;
    }
    case 'plate': {
      // 명판: plain rectangle, one line per "/" — company name, address, 대표이사 성명 …
      const fs = S * 0.2, m = S * 0.03;
      x.lineWidth = S * 0.035;
      x.strokeRect(m, m, W - 2 * m, H - 2 * m);
      x.textAlign = 'center'; x.textBaseline = 'middle';
      x.font = `700 ${fs}px ${SERIF}`;
      plateLines.forEach((l, i) => x.fillText(l, W / 2, fs * 0.45 + fs * 1.35 * (i + 0.5) + fs * 0.02));
      wear(x, W, H, 9);
      break;
    }
    case 'ok': {
      const m = S * 0.04;
      x.lineWidth = S * 0.045;
      const r = H * 0.18;
      x.beginPath(); x.roundRect(m, m, W - 2 * m, H - 2 * m, r); x.stroke();
      x.textAlign = 'center'; x.textBaseline = 'middle';
      x.font = `800 ${H * 0.52}px ${SERIF}`;
      x.fillText(okText, W / 2, H / 2 + H * 0.03);
      wear(x, W, H, 3);
      break;
    }
  }
  // a longer "확인"-type stamp grows wider instead of shrinking its letters
  return { dataUrl: cv.toDataURL('image/png'), w: W, h: H, wide: b.id === 'ok' || b.id === 'plate' ? W / S : 1 };
}

/** scan / photo of your own seal: keep the ink, make the paper transparent */
export async function addCustomFromImage() {
  const input = el('input', { type: 'file', accept: 'image/*' });
  const file = await new Promise((res) => { input.onchange = () => res(input.files[0]); input.click(); });
  if (!file) return null;
  const img = await createImageBitmap(file);
  const k = Math.min(1, 800 / Math.max(img.width, img.height));
  const c = el('canvas'); c.width = Math.round(img.width * k); c.height = Math.round(img.height * k);
  const ctx = c.getContext('2d');
  ctx.drawImage(img, 0, 0, c.width, c.height);
  const id = ctx.getImageData(0, 0, c.width, c.height), d = id.data;
  let x1 = c.width, y1 = c.height, x2 = -1, y2 = -1;
  for (let i = 0; i < d.length; i += 4) {
    // paper = bright and not saturated; red/blue stamp ink stays even when fairly light
    const mx = Math.max(d[i], d[i + 1], d[i + 2]), mn = Math.min(d[i], d[i + 1], d[i + 2]);
    const l = 0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2], sat = mx ? (mx - mn) / mx : 0;
    const ink = sat > 0.25 ? 1 : l < 150 ? 1 : l > 205 ? 0 : (205 - l) / 55;
    d[i + 3] = Math.round(ink * 255);
    if (ink > 0.3) { const p = i / 4, px = p % c.width, py = (p / c.width) | 0; if (px < x1) x1 = px; if (px > x2) x2 = px; if (py < y1) y1 = py; if (py > y2) y2 = py; }
  }
  if (x2 < 0) { toast('이미지에서 도장을 찾지 못했어요'); return null; }
  ctx.putImageData(id, 0, 0);
  const pad = 4, w = Math.min(c.width, x2 + pad) - Math.max(0, x1 - pad), h = Math.min(c.height, y2 + pad) - Math.max(0, y1 - pad);
  const out = el('canvas'); out.width = w; out.height = h;
  out.getContext('2d').drawImage(c, Math.max(0, x1 - pad), Math.max(0, y1 - pad), w, h, 0, 0, w, h);
  const s = { id: 'cs_' + Math.random().toString(36).slice(2, 8), label: '내 도장', dataUrl: out.toDataURL('image/png'), w, h, size: 30 };
  storeCustom([s, ...loadCustom()]);
  const cfg = stampCfg(); cfg.kind = s.id; saveCfg();
  return s;
}
export function removeCustom(id) {
  storeCustom(loadCustom().filter((s) => s.id !== id));
  const cfg = stampCfg(); if (cfg.kind === id) { cfg.kind = 'check'; saveCfg(); }
}
