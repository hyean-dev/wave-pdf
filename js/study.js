// 학습 모드: PDF는 왼쪽에 붙이고, 오른쪽에 노란 줄 노트(필기 + 타자)를 펼친다. 노트는 문서(파일 이름)별로 이 기기에 저장.
import { $, el, icon, debounce, toast, confirmDialog } from './util.js';
import { S, CFG, on, emit } from './state.js';
import { NOTE_FILE } from './pdfio.js';
import { idbGet, idbSet } from './store.js';
import * as VW from './viewer.js';

// a harmless browser notice; keep older cached start-up error handlers from showing it as a crash
window.addEventListener('error', (e) => { if (/ResizeObserver loop/.test(e.message || '')) { e.stopImmediatePropagation(); e.preventDefault(); } }, true);

const LINE = 32;                       // ruled line spacing (css px)
const COLORS = ['#1f2937', '#1d4ed8', '#dc2626'];
let pane, scroller, sheet, ta, cv, ctx;
let note = { text: '', strokes: [] }; // stroke = { c, w, p: [[x, y], ...] } with x, y divided by sheet width
let key = null, mode = 'ink', color = COLORS[0], erasing = false;
let drawing = null, redo = [];

const W = () => sheet.clientWidth || 1;

function build() {
  pane = el('aside', { id: 'studyPane', hidden: true });
  pane.innerHTML = `
    <div class="st-resize" title="드래그해서 너비 조절"></div>
    <div class="st-head">
      <span class="st-title">${icon('notebook')} 학습 노트</span>
      <div class="seg st-mode"><button class="seg-btn" data-m="ink">필기</button><button class="seg-btn" data-m="type">타자</button></div>
      <span class="st-ink">
        ${COLORS.map((c) => `<button class="st-color" data-c="${c}" style="--c:${c}" title="펜 색"></button>`).join('')}
        <button class="icon st-eraser" title="지우개 (선 단위)">${icon('eraser')}</button>
        <button class="icon st-undo" title="필기 되돌리기">${icon('undo')}</button>
      </span>
      <span class="st-sp"></span>
      <button class="icon st-clear" title="노트 비우기">${icon('trash')}</button>
      <button class="icon st-close" title="학습 모드 끄기">${icon('x')}</button>
    </div>
    <div class="st-scroll"><div class="st-sheet"><textarea class="st-text" spellcheck="false" placeholder="여기에 정리해보자"></textarea><canvas class="st-ink-cv"></canvas></div></div>`;
  $('#main').append(pane);
  scroller = pane.querySelector('.st-scroll'); sheet = pane.querySelector('.st-sheet');
  ta = pane.querySelector('.st-text'); cv = pane.querySelector('.st-ink-cv'); ctx = cv.getContext('2d');

  pane.querySelectorAll('.st-mode .seg-btn').forEach((b) => (b.onclick = () => setMode(b.dataset.m)));
  pane.querySelectorAll('.st-color').forEach((b) => (b.onclick = () => { color = b.dataset.c; erasing = false; setMode('ink'); syncHead(); }));
  pane.querySelector('.st-eraser').onclick = () => { erasing = !erasing; setMode('ink'); syncHead(); };
  pane.querySelector('.st-undo').onclick = () => { const s = note.strokes.pop(); if (s) { redo.push(s); paint(); save(); } };
  pane.querySelector('.st-clear').onclick = async () => {
    if (!(await confirmDialog('이 문서의 학습 노트를 모두 지울까요?'))) return;
    note = { text: '', strokes: [] }; ta.value = ''; layout(); save();
  };
  pane.querySelector('.st-close').onclick = () => toggleStudy(false);
  ta.addEventListener('input', () => { note.text = ta.value; layout(); save(); });

  cv.addEventListener('pointerdown', down);
  cv.addEventListener('pointermove', move);
  cv.addEventListener('pointerup', up);
  cv.addEventListener('pointercancel', up);
  new ResizeObserver(() => requestAnimationFrame(layout)).observe(scroller);
  resizer(pane.querySelector('.st-resize'));
  syncHead();
}

function setMode(m) { mode = m; pane.classList.toggle('typing', m === 'type'); if (m === 'type') ta.focus(); syncHead(); }
function syncHead() {
  pane.querySelectorAll('.st-mode .seg-btn').forEach((b) => b.classList.toggle('on', b.dataset.m === mode));
  pane.querySelectorAll('.st-color').forEach((b) => b.classList.toggle('on', mode === 'ink' && !erasing && b.dataset.c === color));
  pane.querySelector('.st-eraser').classList.toggle('on', mode === 'ink' && erasing);
}

// sheet grows with its content: text height, lowest stroke, and at least one screen of empty lines below
function layout() {
  if (!pane || pane.hidden) return;
  const w = W();
  ta.style.height = '0px';
  const textH = ta.scrollHeight;
  const inkH = note.strokes.reduce((m, s) => Math.max(m, ...s.p.map((p) => p[1] * w)), 0);
  const h = Math.ceil(Math.max(textH, inkH + LINE * 4, scroller.clientHeight * 1.5) / LINE) * LINE;
  sheet.style.height = ta.style.height = h + 'px';
  const dpr = window.devicePixelRatio || 1;
  if (cv.width !== Math.round(w * dpr) || cv.height !== Math.round(h * dpr)) {
    cv.width = Math.round(w * dpr); cv.height = Math.round(h * dpr);
    cv.style.width = w + 'px'; cv.style.height = h + 'px';
  }
  paint();
}

function strokePath(s, w) {
  ctx.strokeStyle = s.c; ctx.lineWidth = s.w * w; ctx.lineCap = ctx.lineJoin = 'round';
  ctx.beginPath();
  s.p.forEach(([x, y], i) => (i ? ctx.lineTo(x * w, y * w) : ctx.moveTo(x * w, y * w)));
  if (s.p.length === 1) ctx.lineTo(s.p[0][0] * w + 0.01, s.p[0][1] * w);
  ctx.stroke();
}
function paint() {
  const dpr = window.devicePixelRatio || 1, w = W();
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  ctx.clearRect(0, 0, cv.width, cv.height);
  for (const s of note.strokes) strokePath(s, w);
  if (drawing) strokePath(drawing, w);
}

const pt = (e) => { const r = cv.getBoundingClientRect(), w = W(); return [(e.clientX - r.left) / w, (e.clientY - r.top) / w]; };
let fingerPan = null;
function down(e) {
  if (mode !== 'ink' || e.button > 0) return;
  // with "stylus only" on, a finger scrolls the notebook instead of drawing
  if (e.pointerType === 'touch' && CFG.penOnly) { fingerPan = { y: e.clientY, top: scroller.scrollTop, id: e.pointerId }; cv.setPointerCapture(e.pointerId); return; }
  e.preventDefault(); cv.setPointerCapture(e.pointerId);
  if (erasing) { eraseAt(pt(e)); drawing = { erase: true }; return; }
  drawing = { c: color, w: (e.pointerType === 'pen' ? 2.2 : 2) / W(), p: [pt(e)] };
  redo = [];
}
function move(e) {
  if (fingerPan && e.pointerId === fingerPan.id) { scroller.scrollTop = fingerPan.top - (e.clientY - fingerPan.y); return; }
  if (!drawing) return;
  e.preventDefault();
  if (drawing.erase) { eraseAt(pt(e)); return; }
  const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
  for (const ev of evs) drawing.p.push(pt(ev));
  paint();
}
function up(e) {
  if (fingerPan) { fingerPan = null; return; }
  if (!drawing) return;
  if (!drawing.erase) { drawing.p = drawing.p.map(([x, y]) => [+x.toFixed(5), +y.toFixed(5)]); note.strokes.push(drawing); }
  drawing = null; layout(); save();
}
function eraseAt([x, y]) {
  const r = 10 / W(), n = note.strokes.length;
  note.strokes = note.strokes.filter((s) => !s.p.some((p, i) => {
    const q = s.p[i + 1] || p, dx = q[0] - p[0], dy = q[1] - p[1], L = dx * dx + dy * dy;
    const t = L ? Math.max(0, Math.min(1, ((x - p[0]) * dx + (y - p[1]) * dy) / L)) : 0;
    return Math.hypot(p[0] + t * dx - x, p[1] + t * dy - y) < r + s.w / 2;
  }));
  if (note.strokes.length !== n) paint();
}

function resizer(h) {
  h.addEventListener('pointerdown', (e) => {
    e.preventDefault(); h.setPointerCapture(e.pointerId);
    const mv = (ev) => {
      const r = $('#main').getBoundingClientRect();
      const wide = r.width >= 700;
      const v = wide ? (r.right - ev.clientX) / r.width : (r.bottom - ev.clientY) / r.height;
      setSize(Math.min(0.75, Math.max(0.25, v)));
    };
    const end = () => { h.removeEventListener('pointermove', mv); h.removeEventListener('pointerup', end); localStorage.setItem('studySize', String(size)); };
    h.addEventListener('pointermove', mv); h.addEventListener('pointerup', end);
  });
}
let size = parseFloat(localStorage.getItem('studySize')) || 0.45;
function setSize(v) { size = v; document.body.style.setProperty('--study', (v * 100).toFixed(1) + '%'); }

let pendingSave = false;
const save0 = debounce(() => {
  pendingSave = false;
  if (!key) return;
  note.at = Date.now();
  idbSet(key, { text: note.text, strokes: note.strokes, at: note.at }).catch(() => {});
  // the note is written into the PDF on the next save, so the file counts as changed
  if (key === 'study:' + S.fileName && !S.dirty) { S.dirty = true; emit('changed', {}); }
}, 500);
const save = Object.assign(() => { pendingSave = true; save0(); }, { flush: () => { if (pendingSave) save0.flush(); } });
const isEmpty = (n) => !n || (!n.text?.trim() && !n.strokes?.length);
/** the note embedded in an opened PDF, if it has one */
async function embedded(doc) {
  try {
    const att = await doc?.getAttachments?.();
    const f = att && Object.values(att).find((a) => a.filename === NOTE_FILE);
    return f ? JSON.parse(new TextDecoder().decode(f.content)) : null;
  } catch { return null; }
}
/** note to write into the PDF when saving a document (by its file name) */
export async function noteForSave(fileName, pdfDoc) {
  if (key === 'study:' + fileName) save.flush?.();
  const local = await idbGet('study:' + fileName).catch(() => null);
  return isEmpty(local) ? (await embedded(pdfDoc)) || null : local;
}
/** on open: a PDF that carries a note brings it along (new version, other device) unless this device has a newer one */
on('docloaded', async () => {
  if (!S.pdfDoc) return;
  const k = 'study:' + S.fileName, doc = S.pdfDoc;
  const emb = await embedded(doc);
  if (!emb || isEmpty(emb)) return;
  const local = await idbGet(k).catch(() => null);
  if (!isEmpty(local) && (local.at || 0) >= (emb.at || 0)) return;
  await idbSet(k, { text: emb.text || '', strokes: emb.strokes || [], at: emb.at || Date.now() });
  if (key === k && doc === S.pdfDoc) { key = null; load(); }
});
async function load() {
  const k = S.pdfDoc ? 'study:' + S.fileName : null;
  if (k === key) return;
  save.flush?.();
  key = k; redo = [];
  const v = k ? await idbGet(k) : null;
  if (key !== k) return;
  note = { text: v?.text || '', strokes: v?.strokes || [], at: v?.at };
  ta.value = note.text; scroller.scrollTop = 0; layout();
}

let prevScale = null;
export function toggleStudy(force) {
  if (!pane) build();
  const open = force ?? pane.hidden;
  if (open && !S.pdfDoc) return;
  if (open && document.body.classList.contains('ai-open')) $('#btnAI').click();
  pane.hidden = !open;
  document.body.classList.toggle('study-on', open);
  $('#btnStudy').classList.toggle('on', open);
  if (open) { setSize(size); load().then(layout); }
  // fit the page to the narrower viewer while studying; go back to the earlier zoom when leaving
  const v = VW.viewer;
  if (v?.pdfDocument) {
    if (open) { prevScale ??= v.currentScaleValue; requestAnimationFrame(() => { v.currentScaleValue = 'page-width'; v.currentScale = v.currentScale * 0.97; }); }
    else if (prevScale != null) { const p = prevScale; prevScale = null; requestAnimationFrame(() => (v.currentScaleValue = p)); }
  }
}
export const studyOpen = () => !!pane && !pane.hidden;

on('docloaded', () => { if (studyOpen()) load(); });
