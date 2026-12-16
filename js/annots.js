// Annotation model, overlay rendering and tool interaction
import { S, CFG, emit, on, PALETTE, saveCfg } from './state.js';
import { viewer, eventBus, scrollToPoint } from './viewer.js';
import { $, el, svgEl, uid, hexToRgb, rgbToHex, toast, modal, icon, clamp } from './util.js';
import { underlineRect, wavyPoints, wavyWidth, arrowHead, wrapText } from './pdfio.js';
import { renderStamp, stampCfg, sizeOf } from './stamps.js';
import { recognize, ellipsePoints, headAt, stabilize, naturalShape } from './snap.js';

let container;
const MARKUP = new Set(['highlight', 'underline', 'strike']);
const RECTISH = new Set(['square', 'circle', 'freetext', 'stamp']);
const TYPE_LABEL = { highlight: '하이라이트', underline: '밑줄', strike: '취소선', ink: '펜', freetext: '글상자', note: '메모', square: '사각형', circle: '원', arrow: '화살표', stamp: '서명' };
export const typeLabel = (a) => (a.type === 'ink' && a.marker ? '형광펜' : a.type === 'stamp' && a.label ? a.label : a.type === 'square' && a.fill && !a.width ? '가리기' : TYPE_LABEL[a.type] || a.type);

// ---------------- history ----------------
const undoStack = [], redoStack = [];
// hand-shake smoothing strength (sigma, screen px)
const STAB = [0, 3, 6];
let lastSnap = null; // last auto-corrected line/arrow (for a follow-up arrow head stroke)
const snap = () => JSON.stringify(S.annots);
export function resetHistory() { undoStack.length = 0; redoStack.length = 0; emitHistory(); }
export function getHistory() { return { undo: [...undoStack], redo: [...redoStack] }; }
export function setHistory(h) {
  undoStack.length = 0; redoStack.length = 0;
  if (h) { undoStack.push(...h.undo); redoStack.push(...h.redo); }
  emitHistory();
}
function emitHistory() { emit('history', { canUndo: undoStack.length > 0, canRedo: redoStack.length > 0 }); }
function pushUndo() { undoStack.push(snap()); if (undoStack.length > 150) undoStack.shift(); redoStack.length = 0; }
function changed(pages) {
  S.dirty = true;
  emit('changed', {});
  if (pages == null || pages === 'all') renderAll(); else [].concat(pages).forEach(renderPage);
  emitHistory();
}
export function commit(mutator, pages) { pushUndo(); mutator(); changed(pages); }
// an edit of the page itself (글자 수정) keeps the previous PDF bytes so it can be undone like an annotation
export function pushBaseUndo(prevBase) {
  undoStack.push({ base: prevBase, annots: snap() });
  // keep at most 10 page versions in memory
  let n = 0;
  for (let i = undoStack.length - 1; i >= 0; i--) if (typeof undoStack[i] === 'object' && ++n > 10) { undoStack.splice(0, i + 1); break; }
  redoStack.length = 0; emitHistory();
}
function step(from, to) {
  if (!from.length) return;
  const e = from.pop();
  if (typeof e === 'object') {
    to.push({ base: S.baseBytes, annots: snap() });
    S.annots = JSON.parse(e.annots);
    deselect(false); emitHistory();
    emit('swapbase', e.base);
    return;
  }
  to.push(snap()); S.annots = JSON.parse(e);
  deselect(false); changed('all');
}
/** remove every annotation in the document (one undo step) */
export function clearAll() {
  if (editing) finishEdit();
  commit(() => { S.annots = S.annots.map(() => []); }, 'all');
  deselect(false);
}
export function undo() { step(undoStack, redoStack); }
export function redo() { step(redoStack, undoStack); }

function pageAnns(p) { return (S.annots[p] ||= []); }
export function findAnn(p, id) { return pageAnns(p).find((a) => a.id === id); }
function newAnn(type, props) {
  return { id: uid(), type, author: S.author, modified: Date.now(), text: '', ...props };
}

// ---------------- geometry ----------------
function vpOf(p) { return viewer.getPageView(p)?.viewport; }
function toV(vp, x, y) { return vp.convertToViewportPoint(x, y); }
function rectToV(vp, r) {
  const a = toV(vp, r[0], r[1]), b = toV(vp, r[2], r[3]);
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
}
function rectToPdf(vp, r) {
  const a = vp.convertToPdfPoint(r[0], r[1]), b = vp.convertToPdfPoint(r[2], r[3]);
  return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])].map((v) => Math.round(v * 100) / 100);
}
function annBBox(a) {
  if (a.rects) return a.rects.reduce((u, r) => [Math.min(u[0], r[0]), Math.min(u[1], r[1]), Math.max(u[2], r[2]), Math.max(u[3], r[3])], [Infinity, Infinity, -Infinity, -Infinity]);
  if (a.paths) { const f = a.paths.flat(); const xs = f.filter((_, i) => !(i % 2)), ys = f.filter((_, i) => i % 2); const w = (a.width || 1) / 2; return [Math.min(...xs) - w, Math.min(...ys) - w, Math.max(...xs) + w, Math.max(...ys) + w]; }
  if (a.line) return [Math.min(a.line[0], a.line[2]), Math.min(a.line[1], a.line[3]), Math.max(a.line[0], a.line[2]), Math.max(a.line[1], a.line[3])];
  return a.rect;
}
export { annBBox };
function translateAnn(a, dx, dy) {
  const mv = (r) => [r[0] + dx, r[1] + dy, r[2] + dx, r[3] + dy];
  if (a.rects) a.rects = a.rects.map(mv);
  if (a.rect) a.rect = mv(a.rect);
  if (a.line) a.line = mv(a.line);
  if (a.paths) a.paths = a.paths.map((p) => p.map((v, i) => (i % 2 ? v + dy : v + dx)));
}
function rotDelta(vp, a) { return ((((vp.rotation - (a.rot || 0)) % 360) + 360) % 360); }
function wrapPoint(e, wrap, vp) {
  const r = wrap.getBoundingClientRect();
  return [(e.clientX - r.left) * (vp.width / r.width), (e.clientY - r.top) * (vp.height / r.height)];
}
function smoothD(pts) {
  // pts: [[x,y],...] viewport
  if (!pts.length) return '';
  if (pts.length === 1) return `M${pts[0][0]} ${pts[0][1]}l0.01 0`;
  let d = `M${pts[0][0].toFixed(1)} ${pts[0][1].toFixed(1)}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const ex = (pts[i][0] + pts[i + 1][0]) / 2, ey = (pts[i][1] + pts[i + 1][1]) / 2;
    d += `Q${pts[i][0].toFixed(1)} ${pts[i][1].toFixed(1)} ${ex.toFixed(1)} ${ey.toFixed(1)}`;
  }
  const l = pts[pts.length - 1];
  return d + `L${l[0].toFixed(1)} ${l[1].toFixed(1)}`;
}

// ---------------- rendering ----------------
function ensureLayer(pv) {
  let w = pv.div.querySelector(':scope > .ann-wrap');
  if (!w) {
    w = el('div', { class: 'ann-wrap' });
    w.append(svgEl('svg', { class: 'ann-hl', preserveAspectRatio: 'none' }), svgEl('svg', { class: 'ann-top', preserveAspectRatio: 'none' }),
      el('div', { class: 'ann-html' }), svgEl('svg', { class: 'ann-ui', preserveAspectRatio: 'none' }));
    pv.div.append(w);
  }
  return w;
}

export function renderPage(p) {
  const pv = viewer.getPageView(p);
  if (!pv?.div || !pv.viewport) return;
  const w = ensureLayer(pv), vp = pv.viewport;
  const [hl, top, html, ui] = w.children;
  for (const s of [hl, top, ui]) { s.setAttribute('viewBox', `0 0 ${vp.width} ${vp.height}`); s.replaceChildren(); }
  html.replaceChildren();
  for (const a of S.annots[p] || []) {
    if (editing && editing.a.id === a.id) continue;
    try { drawAnn(a, vp, hl, top, html); } catch (e) { console.warn(e); }
  }
  if (S.selected?.page === p) drawSelection(p, w, vp);
  if (S.multi?.page === p) drawMulti(p, ui, vp);
  if (editing?.page === p) placeEditor();
}
export function renderAll() {
  if (!viewer?.pdfDocument) return;
  for (let i = 0; i < viewer.pagesCount; i++) {
    const pv = viewer.getPageView(i);
    if (pv?.div?.querySelector(':scope > .ann-wrap') || pv?.renderingState === 3) renderPage(i);
  }
}

function drawAnn(a, vp, hl, top, html) {
  const col = rgbToHex(a.color);
  const sc = vp.scale;
  const g = svgEl('g', { 'data-id': a.id, class: 'ann' });
  switch (a.type) {
    case 'highlight': {
      g.setAttribute('fill', col); g.setAttribute('opacity', a.opacity ?? 1);
      for (const r of a.rects) { const v = rectToV(vp, r); g.append(svgEl('rect', { x: v[0], y: v[1], width: v[2] - v[0], height: v[3] - v[1] })); }
      hl.append(g); break;
    }
    case 'underline': case 'strike': {
      for (const r of a.rects) {
        const v = rectToV(vp, r);
        g.append(svgEl('rect', { x: v[0], y: v[1], width: v[2] - v[0], height: v[3] - v[1], fill: 'transparent' }));
        if (a.type === 'underline' && a.wavy) {
          const d = wavyPoints(r).map(([x, y], i) => { const [vx, vy] = toV(vp, x, y); return `${i ? 'L' : 'M'}${vx.toFixed(1)} ${vy.toFixed(1)}`; }).join('');
          g.append(svgEl('path', { d, fill: 'none', stroke: col, 'stroke-width': Math.max(0.9, wavyWidth(r) * vp.scale), 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
          continue;
        }
        const u = rectToV(vp, underlineRect(r, a.type));
        g.append(svgEl('rect', { x: u[0], y: u[1], width: u[2] - u[0], height: Math.max(1, u[3] - u[1]), fill: col }));
      }
      top.append(g); break;
    }
    case 'ink': {
      const sw = Math.max(0.8, (a.width || 1) * sc);
      for (const p of a.paths) {
        const pts = []; for (let i = 0; i < p.length; i += 2) pts.push(toV(vp, p[i], p[i + 1]));
        const d = smoothD(pts);
        g.append(svgEl('path', { d, stroke: 'transparent', 'stroke-width': sw + 14, fill: 'none', class: 'hit', 'stroke-linecap': 'round' }));
        g.append(svgEl('path', { d, stroke: col, 'stroke-width': sw, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      }
      if (a.marker) { g.setAttribute('opacity', a.opacity ?? 1); hl.append(g); } else { if ((a.opacity ?? 1) < 1) g.setAttribute('opacity', a.opacity); top.append(g); }
      break;
    }
    case 'square': case 'circle': {
      const v = rectToV(vp, a.rect), sw = Math.max(0.8, (a.width || 1) * sc);
      const filled = a.fill && a.type === 'square';
      const attrs = filled ? { fill: `rgb(${a.fill.map((v) => Math.round(v * 255)).join(',')})`, stroke: a.width ? col : 'none', 'stroke-width': a.width ? sw : 0 } : { fill: 'none', stroke: col, 'stroke-width': sw };
      const hit = { fill: filled ? 'transparent' : 'none', stroke: 'transparent', 'stroke-width': sw + 14, class: 'hit' };
      if (a.type === 'square') {
        const r = { x: v[0], y: v[1], width: v[2] - v[0], height: v[3] - v[1] };
        g.append(svgEl('rect', { ...r, ...hit }), svgEl('rect', { ...r, ...attrs }));
      } else {
        const e = { cx: (v[0] + v[2]) / 2, cy: (v[1] + v[3]) / 2, rx: (v[2] - v[0]) / 2, ry: (v[3] - v[1]) / 2 };
        g.append(svgEl('ellipse', { ...e, ...hit }), svgEl('ellipse', { ...e, ...attrs }));
      }
      top.append(g); break;
    }
    case 'arrow': {
      const sw = Math.max(0.8, (a.width || 1) * sc);
      const p1 = toV(vp, a.line[0], a.line[1]), p2 = toV(vp, a.line[2], a.line[3]);
      let d = `M${p1[0]} ${p1[1]}L${p2[0]} ${p2[1]}`;
      if (a.head !== false) {
        const h = arrowHead(a.line, a.width || 1);
        const h1 = toV(vp, h[0], h[1]), h3 = toV(vp, h[4], h[5]);
        d += `M${h1[0]} ${h1[1]}L${p2[0]} ${p2[1]}L${h3[0]} ${h3[1]}`;
      }
      g.append(svgEl('path', { d, stroke: 'transparent', 'stroke-width': sw + 14, fill: 'none', class: 'hit' }),
        svgEl('path', { d, stroke: col, 'stroke-width': sw, fill: 'none', 'stroke-linecap': 'round', 'stroke-linejoin': 'round' }));
      top.append(g); break;
    }
    case 'note': {
      const v = rectToV(vp, a.rect), w = v[2] - v[0], h = v[3] - v[1];
      g.append(svgEl('rect', { x: v[0] + 0.5, y: v[1] + 0.5, width: w - 1, height: h - 1, rx: 2, fill: col, stroke: '#444', 'stroke-width': 0.8 }));
      for (const t of [0.28, 0.48, 0.68]) g.append(svgEl('line', { x1: v[0] + w * 0.2, x2: v[2] - w * 0.2, y1: v[1] + h * t, y2: v[1] + h * t, stroke: '#333', 'stroke-width': Math.max(0.8, sc * 0.9) }));
      if (a.text) g.append(svgEl('circle', { cx: v[2], cy: v[1], r: Math.max(2.5, 2.5 * sc), fill: '#E53935' }));
      top.append(g); break;
    }
    case 'stamp': {
      const v = rectToV(vp, a.rect), src = S.images[a.img];
      if (!src) break;
      const dl = rotDelta(vp, a), swap = dl === 90 || dl === 270;
      const cx = (v[0] + v[2]) / 2, cy = (v[1] + v[3]) / 2;
      const w = swap ? v[3] - v[1] : v[2] - v[0], h = swap ? v[2] - v[0] : v[3] - v[1];
      g.append(svgEl('rect', { x: v[0], y: v[1], width: v[2] - v[0], height: v[3] - v[1], fill: 'transparent' }));
      g.append(svgEl('image', { href: src, x: cx - w / 2, y: cy - h / 2, width: w, height: h, preserveAspectRatio: 'none', transform: dl ? `rotate(${dl} ${cx} ${cy})` : null }));
      top.append(g); break;
    }
    case 'freetext': {
      const v = rectToV(vp, a.rect);
      const box = el('div', { class: 'ann ann-ft', 'data-id': a.id });
      positionBox(box, v, vp);
      const dl = rotDelta(vp, a), swap = dl === 90 || dl === 270;
      const W = v[2] - v[0], H = v[3] - v[1];
      const inner = el('div', { class: 'ft-inner' }, a.text || '');
      Object.assign(inner.style, {
        width: `${((swap ? H : W) / W) * 100}%`,
        height: `${((swap ? W : H) / H) * 100}%`,
        fontSize: `calc(var(--scale-factor) * ${a.fontSize || 12}px)`,
        fontWeight: a.bold ? '700' : '',
        padding: `calc(var(--scale-factor) * ${a.pad ?? 2}px)`,
        color: col,
        background: a.cover ? rgbCss(a.cover) : '',
        transform: `translate(-50%,-50%)${dl ? ` rotate(${dl}deg)` : ''}`,
      });
      if (a.cover) box.classList.add('ann-fix');
      box.append(inner);
      html.append(box); break;
    }
  }
  if (a.text && a.type !== 'freetext' && a.type !== 'note') g.classList.add('has-comment');
}
function positionBox(box, v, vp) {
  Object.assign(box.style, {
    left: (v[0] / vp.width) * 100 + '%', top: (v[1] / vp.height) * 100 + '%',
    width: ((v[2] - v[0]) / vp.width) * 100 + '%', height: ((v[3] - v[1]) / vp.height) * 100 + '%',
  });
}

function drawSelection(p, wrap, vp) {
  const a = findAnn(p, S.selected.id);
  if (!a) return;
  const ui = wrap.children[3];
  const v = rectToV(vp, annBBox(a));
  const padPx = 4;
  const x = v[0] - padPx, y = v[1] - padPx, w = v[2] - v[0] + padPx * 2, h = v[3] - v[1] + padPx * 2;
  const movable = !MARKUP.has(a.type);
  ui.append(svgEl('rect', { x, y, width: w, height: h, class: `sel-box ${movable ? 'movable' : ''}`, fill: movable ? 'rgba(30,136,229,0.04)' : 'none' }));
  if (RECTISH.has(a.type)) ui.append(svgEl('circle', { cx: x + w, cy: y + h, r: 9, class: 'sel-handle' }));
  queueMicrotask(positionMenu);
}

// ---------------- drag-select (several at once) ----------------
function drawMulti(p, ui, vp) {
  const live = S.multi.ids.filter((id) => findAnn(p, id));
  if (!live.length) { S.multi = null; hideMenu(); return; }
  S.multi.ids = live;
  for (const id of live) {
    const v = rectToV(vp, annBBox(findAnn(p, id)));
    ui.append(svgEl('rect', { x: v[0] - 3, y: v[1] - 3, width: v[2] - v[0] + 6, height: v[3] - v[1] + 6, class: 'sel-box multi', fill: 'rgba(30,136,229,0.06)' }));
  }
  queueMicrotask(showMultiMenu);
}
function multiRect() {
  if (!S.multi) return null;
  const pv = viewer.getPageView(S.multi.page);
  const boxes = [...(pv?.div.querySelectorAll('.ann-ui .sel-box.multi') || [])].map((b) => b.getBoundingClientRect());
  if (!boxes.length) return null;
  const l = Math.min(...boxes.map((b) => b.left)), t = Math.min(...boxes.map((b) => b.top));
  const r = Math.max(...boxes.map((b) => b.right)), btm = Math.max(...boxes.map((b) => b.bottom));
  return { left: l, top: t, right: r, bottom: btm, width: r - l, height: btm - t };
}
function showMultiMenu() {
  if (!S.multi) return;
  showMenu([{ icon: 'trash', label: `${S.multi.ids.length}개 삭제`, danger: true, run: () => deleteSelected() }], multiRect,
    el('div', { class: 'ctx-comment' }, `주석 ${S.multi.ids.length}개 선택됨`));
}
function setMulti(p, ids) {
  const prev = S.multi?.page;
  if (S.selected) deselect();
  S.multi = ids.length ? { page: p, ids } : null;
  if (prev != null && prev !== p) renderPage(prev);
  if (!S.multi) hideMenu();
  renderPage(p);
}
function clearMulti(render = true) {
  if (!S.multi) return;
  const p = S.multi.page;
  S.multi = null; hideMenu();
  if (render) renderPage(p);
}
/** annotations on page p touching the view-space box */
function annsInBox(p, vp, v) {
  const r = rectToPdf(vp, v);
  return pageAnns(p).filter((a) => { const b = annBBox(a); return b && b[0] <= r[2] && b[2] >= r[0] && b[1] <= r[3] && b[3] >= r[1]; }).map((a) => a.id);
}

// ---------------- selection & context menu ----------------
export function select(p, id) {
  clearMulti();
  const prev = S.selected;
  S.selected = { page: p, id };
  if (prev && prev.page !== p) renderPage(prev.page);
  renderPage(p);
  showAnnMenu();
}
export function deselect(render = true) {
  clearMulti(render);
  const prev = S.selected;
  S.selected = null;
  hideMenu();
  if (render && prev) renderPage(prev.page);
}

let menuEl = null, menuAnchor = null;
function hideMenu() { menuEl?.remove(); menuEl = null; menuAnchor = null; }
// font sizes for text boxes: − / + steps through these, the number can also be typed
export const FT_SIZES = [6, 7, 8, 9, 10, 11, 12, 13, 14, 16, 18, 20, 22, 24, 28, 32, 36, 48];
export function sizeStepper(get, set) {
  const step = (d) => {
    const v = get();
    const next = d > 0 ? FT_SIZES.find((x) => x > v) ?? v : [...FT_SIZES].reverse().find((x) => x < v) ?? v;
    if (next !== v) set(next);
  };
  const inp = el('input', { class: 'size-inp', type: 'number', min: 4, max: 96, value: get(), title: '글자 크기 (pt)' });
  inp.addEventListener('change', () => { const v = Math.max(4, Math.min(96, Math.round(+inp.value || get()))); inp.value = v; if (v !== get()) set(v); });
  inp.addEventListener('keydown', (e) => { e.stopPropagation(); if (e.key === 'Enter') inp.blur(); });
  const btn = (ic, d, t) => el('button', { class: 'size-btn', title: t, html: icon(ic), onclick: (e) => { e.stopPropagation(); step(d); inp.value = get(); } });
  return el('div', { class: 'size-step', onpointerdown: (e) => e.stopPropagation() }, btn('minus', -1, '작게'), inp, btn('plus', 1, '크게'));
}
function showMenu(items, anchorFn, extra) {
  hideMenu();
  menuEl = el('div', { class: 'ctx-menu' });
  if (extra) menuEl.append(extra);
  const row = el('div', { class: 'ctx-row' });
  for (const it of items) {
    if (it.node) row.append(it.node);
    else if (it.swatches) {
      const sw = el('div', { class: 'ctx-swatches' });
      for (const c of it.swatches) sw.append(el('button', { class: `swatch ${c === it.current ? 'on' : ''}`, style: { background: c }, onclick: (e) => { e.stopPropagation(); it.pick(c); } }));
      row.append(sw);
    } else {
      row.append(el('button', { class: `ctx-btn ${it.danger ? 'danger' : ''}`, title: it.label, onclick: (e) => { e.stopPropagation(); it.run(); } },
        el('span', { class: 'ico', html: icon(it.icon) }), el('span', { class: 'lbl' }, it.label)));
    }
  }
  menuEl.append(row);
  menuEl.addEventListener('pointerdown', (e) => e.stopPropagation());
  document.body.append(menuEl);
  menuAnchor = anchorFn;
  positionMenu();
}
function positionMenu() {
  if (!menuEl || !menuAnchor) return;
  const r = menuAnchor();
  if (!r) { menuEl.style.display = 'none'; return; }
  const cr = container.getBoundingClientRect();
  if (r.bottom < cr.top || r.top > cr.bottom) { menuEl.style.display = 'none'; return; }
  menuEl.style.display = '';
  const mw = menuEl.offsetWidth, mh = menuEl.offsetHeight;
  let x = clamp(r.left + r.width / 2 - mw / 2, 8, innerWidth - mw - 8);
  let y = r.top - mh - 10;
  if (y < cr.top + 4) y = Math.min(r.bottom + 10, cr.bottom - mh - 4);
  menuEl.style.left = x + 'px'; menuEl.style.top = y + 'px';
}

function selBoxRect() {
  if (!S.selected) return null;
  const pv = viewer.getPageView(S.selected.page);
  return pv?.div.querySelector('.ann-ui .sel-box')?.getBoundingClientRect() || null;
}

function showAnnMenu() {
  const { page, id } = S.selected || {};
  const a = findAnn(page, id);
  if (!a) return hideMenu();
  const isHl = a.type === 'highlight' || (a.type === 'ink' && a.marker);
  const sw = a.type === 'note' ? PAL.note : isHl ? PAL.highlight : PAL.ink;
  const items = [];
  if (a.type !== 'stamp') items.push({ swatches: sw, current: rgbToHex(a.color).toUpperCase(), pick: (c) => { commit(() => { a.color = hexToRgb(c); a.modified = Date.now(); }, page); showAnnMenu(); } });
  if (a.type === 'freetext') {
    items.push({ node: sizeStepper(() => a.fontSize || 12, (v) => { commit(() => { a.fontSize = v; a.modified = Date.now(); refitFreetext(page, a); }, page); showAnnMenu(); }) });
    items.push({ icon: 'bold', label: a.bold ? '보통' : '굵게', run: () => { commit(() => { a.bold = !a.bold; a.modified = Date.now(); refitFreetext(page, a); }, page); showAnnMenu(); } });
    items.push({ icon: 'edit', label: '편집', run: () => startEdit(page, a) });
    items.push({ icon: 'check', label: '기본값으로', run: () => {
      Object.assign(CFG.freetext, { color: rgbToHex(a.color), size: a.fontSize || 12, bold: !!a.bold });
      saveCfg(); emit('ftstyle');
      toast(`새 글상자 기본값: ${a.fontSize || 12}pt${a.bold ? ' 굵게' : ''}, 이 색`);
    } });
  }
  else items.push({ icon: 'note', label: a.text ? '메모 수정' : '메모', run: () => editComment(page, a) });
  if (a.quote) items.push({ icon: 'copy', label: '복사', run: () => copyText(a.quote) });
  items.push({ icon: 'trash', label: '삭제', danger: true, run: () => deleteSelected() });
  let extra = null;
  if (a.text && a.type !== 'freetext') extra = el('div', { class: 'ctx-comment', onclick: () => editComment(page, a) }, el('b', {}, a.author || ''), ' ', a.text);
  showMenu(items, selBoxRect, extra);
}
const PAL = PALETTE;

export function deleteSelected() {
  if (S.multi) {
    const { page, ids } = S.multi;
    S.multi = null; hideMenu();
    commit(() => { S.annots[page] = pageAnns(page).filter((x) => !ids.includes(x.id)); }, page);
    return;
  }
  if (!S.selected) return;
  const { page, id } = S.selected;
  deselect(false);
  commit(() => { S.annots[page] = pageAnns(page).filter((x) => x.id !== id); }, page);
}

async function editComment(page, a) {
  hideMenu();
  const ta = el('textarea', { class: 'input', rows: 5, placeholder: '메모를 입력하세요' });
  ta.value = a.text || '';
  const quote = a.quote ? el('div', { class: 'quote' }, a.quote) : null;
  const v = await modal({ title: `${typeLabel(a)} 메모`, body: el('div', {}, quote, ta), buttons: [{ label: '취소', value: null }, { label: '저장', value: () => ta.value, primary: true }] });
  if (v == null) {
    if (a.type === 'note' && !a.text && a._new) commit(() => { S.annots[page] = pageAnns(page).filter((x) => x.id !== a.id); }, page);
    delete a._new;
    if (S.selected) showAnnMenu();
    return;
  }
  delete a._new;
  commit(() => { a.text = v.trim(); a.modified = Date.now(); }, page);
  if (S.selected?.id === a.id) showAnnMenu();
}

async function copyText(t) {
  try { await navigator.clipboard.writeText(t); toast('복사했어요'); }
  catch { toast('복사하지 못했어요'); }
}

// ---------------- text selection model ----------------
function getChars(pv, wrap) {
  const vp = pv.viewport;
  const key = `${vp.width}x${vp.height}`;
  if (pv._chars?.key === key && pv._chars.chars.length) return pv._chars.chars;
  const tl = pv.div.querySelector('.textLayer');
  const chars = [];
  if (tl) {
    const wr = wrap.getBoundingClientRect();
    const sx = vp.width / wr.width, sy = vp.height / wr.height;
    const range = document.createRange();
    const walker = document.createTreeWalker(tl, NodeFilter.SHOW_TEXT);
    let n, ni = 0;
    while ((n = walker.nextNode())) {
      const t = n.data;
      for (let i = 0; i < t.length; i++) {
        const code = t.charCodeAt(i);
        const len = code >= 0xd800 && code <= 0xdbff ? 2 : 1;
        range.setStart(n, i); range.setEnd(n, Math.min(t.length, i + len));
        const r = range.getBoundingClientRect();
        if (r.width > 0 && r.height > 0) chars.push({ x1: (r.left - wr.left) * sx, y1: (r.top - wr.top) * sy, x2: (r.right - wr.left) * sx, y2: (r.bottom - wr.top) * sy, c: t.slice(i, i + len), n: ni });
        i += len - 1;
      }
      ni++;
    }
  }
  const ordered = visualOrder(chars);
  pv._chars = { key, chars: ordered };
  return ordered;
}
/** Re-order characters by on-screen lines (top→bottom, left→right) so selection
 *  follows what the user sees, not the PDF's internal text order. */
function visualOrder(chars) {
  if (chars.length < 2) return chars;
  const byY = chars.map((c) => ({ c, cy: (c.y1 + c.y2) / 2, h: c.y2 - c.y1 })).sort((a, b) => a.cy - b.cy);
  const lines = [];
  for (const it of byY) {
    const ln = lines[lines.length - 1];
    if (ln && Math.abs(it.cy - ln.cy) < Math.max(it.h, ln.h) * 0.45) {
      ln.items.push(it.c);
      ln.cy = (ln.cy * (ln.items.length - 1) + it.cy) / ln.items.length;
      ln.h = Math.max(ln.h, it.h);
    } else lines.push({ cy: it.cy, h: it.h, items: [it.c] });
  }
  const out = [];
  for (const ln of lines) out.push(...ln.items.sort((a, b) => a.x1 - b.x1));
  return out;
}
function nearestChar(chars, p, maxD = Infinity) {
  let best = -1, bd = Infinity;
  for (let i = 0; i < chars.length; i++) {
    const c = chars[i];
    const dx = p[0] < c.x1 ? c.x1 - p[0] : p[0] > c.x2 ? p[0] - c.x2 : 0;
    const dy = p[1] < c.y1 ? c.y1 - p[1] : p[1] > c.y2 ? p[1] - c.y2 : 0;
    const d = dx + dy * 3;
    if (d < bd) { bd = d; best = i; if (d === 0) break; }
  }
  return bd <= maxD ? best : -1;
}
/** Characters picked by a drag from i0 to i1. When the drag goes down several lines inside one column (a table
 *  cell, one side of a two-column page), text from neighbouring cells on those lines is left out. Cells are told
 *  apart by a wide gap or by a ruled line drawn between the words (looked up on the rendered page). */
function selChars(chars, i0, i1, pv, vp) {
  const span = chars.slice(i0, i1 + 1);
  const a = chars[i0], b = chars[i1];
  const sameLine = (c, d) => Math.abs((c.y1 + c.y2) / 2 - (d.y1 + d.y2) / 2) < Math.max(c.y2 - c.y1, d.y2 - d.y1) * 0.45;
  if (!a || !b || sameLine(a, b)) return span;
  const border = ruleFinder(pv, vp);
  /** run (piece of a line between cell borders) containing chars[i], as [x1, x2] */
  const runOf = (i) => {
    let l = i, r = i;
    const h = chars[i].y2 - chars[i].y1;
    const split = (c, d) => d.x1 - c.x2 > h * 2.5 || (d.x1 - c.x2 > h * 0.15 && border(c, d));
    while (l > 0 && sameLine(chars[l - 1], chars[i]) && !split(chars[l - 1], chars[l])) l--;
    while (r < chars.length - 1 && sameLine(chars[r + 1], chars[i]) && !split(chars[r], chars[r + 1])) r++;
    return [chars[l].x1, chars[r].x2, l, r];
  };
  const ra = runOf(i0), rb = runOf(i1);
  const overlap = (e, f) => Math.min(e[1], f[1]) - Math.max(e[0], f[0]);
  if (overlap(ra, rb) <= 0) return span; // start and end in different columns: the user means across
  const col = [Math.min(ra[0], rb[0]), Math.max(ra[1], rb[1])];
  const keep = new Array(chars.length).fill(false);
  for (let i = i0; i <= i1;) {
    const r = runOf(i);
    const inCol = overlap(r, col) >= (r[1] - r[0]) * 0.5;
    for (let k = Math.max(i, r[2]); k <= Math.min(i1, r[3]); k++) keep[k] = inCol;
    i = Math.max(i + 1, r[3] + 1);
  }
  return span.filter((_, k) => keep[i0 + k]);
}
/** is there a drawn vertical line (table border) in the gap between two characters? */
function ruleFinder(pv, vp) {
  const cv = pv?.div.querySelector('.canvasWrapper canvas');
  if (!cv || !vp) return () => false;
  let g2;
  try { g2 = cv.getContext('2d', { willReadFrequently: true }); } catch { return () => false; }
  const k = cv.width / vp.width;
  const cacheKey = `${cv.width}x${cv.height}`;
  if (pv._rules?.key !== cacheKey) pv._rules = { key: cacheKey, m: new Map() };
  const memo = pv._rules.m;
  return (c, d) => {
    const mk = `${c.x2.toFixed(1)},${d.x1.toFixed(1)},${c.y1.toFixed(1)}`;
    if (memo.has(mk)) return memo.get(mk);
    const v = look(c, d); memo.set(mk, v); return v;
  };
  function look(c, d) {
    try {
      const x = Math.floor(c.x2 * k), w = Math.max(1, Math.ceil(d.x1 * k) - x);
      const y = Math.floor(Math.min(c.y1, d.y1) * k), h = Math.max(2, Math.ceil(Math.max(c.y2, d.y2) * k) - y);
      if (w > 400 || h > 400) return false;
      const px = g2.getImageData(x, y, w, h).data;
      const lum = (i) => 0.3 * px[i] + 0.59 * px[i + 1] + 0.11 * px[i + 2];
      let bg = 0;
      for (let i = 0; i < px.length; i += 4) bg = Math.max(bg, lum(i));
      for (let cx = 0; cx < w; cx++) {
        let dark = 0;
        for (let cy = 0; cy < h; cy++) if (bg - lum((cy * w + cx) * 4) > 35) dark++;
        if (dark >= h * 0.85) return true;
      }
    } catch {}
    return false;
  }
}
function selLines(chars, i0, i1, pv, vp) {
  const lines = [];
  let cur = null;
  const pick = selChars(chars, i0, i1, pv, vp);
  for (const c of pick) {
    const h = c.y2 - c.y1, cy = (c.y1 + c.y2) / 2;
    if (cur && Math.abs(cy - cur.cy) < Math.max(h, cur.h) * 0.5 && c.x1 >= cur.x2 - h * 0.6 && c.x1 - cur.x2 < h * 2.5) {
      if (c.n !== cur.lastN && c.x1 - cur.x2 > h * 0.15 && !/\s$/.test(cur.text)) cur.text += ' ';
      cur.x2 = Math.max(cur.x2, c.x2); cur.y1 = Math.min(cur.y1, c.y1); cur.y2 = Math.max(cur.y2, c.y2); cur.text += c.c; cur.lastN = c.n;
    } else {
      if (cur) lines.push(cur);
      cur = { x1: c.x1, y1: c.y1, x2: c.x2, y2: c.y2, cy, h, text: c.c, lastN: c.n };
    }
  }
  if (cur) lines.push(cur);
  return lines;
}

// ---------------- tools / pointer interaction ----------------
let gesture = null;
let editing = null; // {page, a, isNew, ta}

export function initAnnots(containerEl) {
  container = containerEl;
  eventBus.on('pagerendered', ({ pageNumber }) => renderPage(pageNumber - 1));
  eventBus.on('textlayerrendered', ({ pageNumber }) => { const pv = viewer.getPageView(pageNumber - 1); if (pv) pv._chars = null; });
  container.addEventListener('pointerdown', onDown);
  container.addEventListener('pointermove', stampHover);
  container.addEventListener('pointerleave', () => stampGhost(false));
  container.addEventListener('scroll', () => stampGhost(false), { passive: true });
  window.addEventListener('pointermove', onMove, { passive: false });
  window.addEventListener('pointerup', onUp);
  window.addEventListener('pointercancel', (e) => { if (gesture?.id === e.pointerId) cancelGesture(); });
  container.addEventListener('scroll', () => requestAnimationFrame(positionMenu), { passive: true });
  window.addEventListener('resize', () => requestAnimationFrame(positionMenu));
  on('pinchstart', () => cancelGesture());
  on('scale', () => requestAnimationFrame(() => requestAnimationFrame(positionMenu)));
  container.addEventListener('dblclick', (e) => {
    const hit = e.target.closest?.('[data-id]');
    const pageEl = e.target.closest?.('.page');
    if (!hit || !pageEl || S.tool !== 'hand') return;
    const p = +pageEl.dataset.pageNumber - 1, a = findAnn(p, hit.dataset.id);
    if (a?.type === 'freetext') startEdit(p, a);
    else if (a) editComment(p, a);
  });
}

export function setTool(t) {
  if (editing) finishEdit();
  cancelGesture();
  deselect();
  hideMenu();
  S.tool = t;
  container.dataset.tool = t;
  if (t !== 'stamp') stampGhost(false);
  container.classList.toggle('tool-draw', t !== 'hand');
}

function cancelGesture() {
  container.classList.remove('grabbing');
  if (!gesture) return;
  gesture.temp?.remove();
  if (gesture.type === 'move' || gesture.type === 'resize') { S.annots = JSON.parse(undoStack.pop()); renderAll(); emitHistory(); }
  gesture = null;
}

function pageFromEvent(e) {
  const pageEl = e.target.closest?.('.page');
  if (!pageEl) return null;
  const p = +pageEl.dataset.pageNumber - 1;
  const pv = viewer.getPageView(p);
  if (!pv?.viewport) return null;
  const wrap = ensureLayer(pv);
  return { p, pv, wrap, vp: pv.viewport, pt: wrapPoint(e, wrap, pv.viewport) };
}

function onDown(e) {
  if (e.pointerType === 'mouse' && e.button !== 0) return;
  if (menuEl?.contains(e.target)) return;
  if (gesture) { // second pointer → abort current gesture (pinch)
    if (e.pointerType === 'touch') cancelGesture();
    return;
  }
  if (editing) {
    if (editing.ta.contains(e.target)) return;
    finishEdit();
    e.preventDefault();
    return;
  }
  const info = pageFromEvent(e);
  const tool = S.tool;

  // drag a box to pick several annotations: the 선택 tool, or Shift+drag with the move tool
  if (info && (tool === 'select' || (tool === 'hand' && e.shiftKey && e.pointerType === 'mouse'))) {
    if (tool === 'select' && e.pointerType === 'touch' && CFG.penOnly) {
      gesture = { id: e.pointerId, type: 'pan', last: [e.clientX, e.clientY], start: [e.clientX, e.clientY] };
      return;
    }
    e.preventDefault();
    const ui = info.wrap.children[3];
    const temp = svgEl('rect', { class: 'marquee', x: info.pt[0], y: info.pt[1], width: 0, height: 0 });
    ui.append(temp);
    gesture = { id: e.pointerId, type: 'marquee', ...info, start: info.pt, cur: info.pt, temp, hitId: e.target.closest?.('[data-id]')?.dataset.id };
    return;
  }
  if (tool === 'hand') {
    const handle = e.target.closest?.('.sel-handle');
    const selBox = e.target.closest?.('.sel-box.movable');
    if (info && S.selected && S.selected.page === info.p && (handle || selBox)) {
      e.preventDefault();
      pushUndo();
      gesture = { id: e.pointerId, type: handle ? 'resize' : 'move', ...info, start: info.pt, orig: JSON.parse(JSON.stringify(findAnn(info.p, S.selected.id))), moved: false };
      return;
    }
    const hit = e.target.closest?.('[data-id]');
    if (info && hit) {
      const id = hit.dataset.id;
      if (e.pointerType === 'mouse' || e.pointerType === 'pen') {
        e.preventDefault();
        select(info.p, id);
        const a = findAnn(info.p, id);
        if (a && !MARKUP.has(a.type)) {
          pushUndo();
          gesture = { id: e.pointerId, type: 'move', ...info, start: info.pt, orig: JSON.parse(JSON.stringify(a)), moved: false };
        }
      } else {
        gesture = { id: e.pointerId, type: 'tap-select', ...info, annId: id, start: [e.clientX, e.clientY] };
      }
      return;
    }
    // mouse / keyboard touchpad: dragging an empty spot moves the page (a plain click still deselects)
    if (e.pointerType === 'mouse') {
      e.preventDefault();
      try { e.target.setPointerCapture?.(e.pointerId); } catch {}
      gesture = { id: e.pointerId, type: 'pan', last: [e.clientX, e.clientY], start: [e.clientX, e.clientY], deselect: !!S.selected };
      container.classList.add('grabbing');
      return;
    }
    if (S.selected) gesture = { id: e.pointerId, type: 'tap-deselect', start: [e.clientX, e.clientY] };
    return;
  }

  if (!info) return;
  if (tool !== 'hand' && e.pointerType === 'touch' && CFG.penOnly && ['pen', 'marker', 'shape', 'eraser', 'highlight', 'underline', 'strike'].includes(tool)) {
    gesture = { id: e.pointerId, type: 'pan', last: [e.clientX, e.clientY] };
    return;
  }
  e.preventDefault();
  const ui = info.wrap.children[3];
  switch (tool) {
    case 'text': case 'highlight': case 'underline': case 'strike': {
      hideMenu();
      const chars = getChars(info.pv, info.wrap);
      let i0 = -1;
      if (chars.length) i0 = nearestChar(chars, info.pt, tool === 'highlight' ? 18 : 60);
      if (i0 < 0 && tool === 'highlight') {
        const temp = svgEl('rect', { class: 'tmp-sel', fill: CFG.highlight.color, opacity: 0.6 });
        ui.append(temp);
        gesture = { id: e.pointerId, type: 'hlrect', ...info, start: info.pt, temp };
      } else if (i0 >= 0) {
        const temp = svgEl('g', { class: 'tmp-sel' });
        ui.append(temp);
        gesture = { id: e.pointerId, type: 'textsel', ...info, chars, i0, i1: i0, temp };
        drawTextSel();
      } else {
        toast('이 페이지에서 선택할 텍스트를 찾지 못했어요');
      }
      break;
    }
    case 'pen': case 'marker': {
      const cfg = CFG[tool];
      const temp = svgEl('path', { fill: 'none', stroke: cfg.color, 'stroke-width': Math.max(0.8, cfg.width * info.vp.scale), 'stroke-linecap': 'round', 'stroke-linejoin': 'round', opacity: tool === 'marker' ? 0.6 : 1 });
      ui.append(temp);
      gesture = { id: e.pointerId, type: 'ink', ...info, pts: [info.pt], temp, tool };
      updateInkTemp();
      break;
    }
    case 'shape': {
      const kind = CFG.shape.kind;
      const temp = svgEl(kind === 'circle' ? 'ellipse' : kind === 'arrow' ? 'path' : 'rect', { fill: 'none', stroke: CFG.shape.color, 'stroke-width': Math.max(0.8, CFG.shape.width * info.vp.scale) });
      ui.append(temp);
      gesture = { id: e.pointerId, type: 'shape', kind, ...info, start: info.pt, cur: info.pt, temp };
      break;
    }
    case 'eraser':
      if (CFG.eraser?.mode === 'cover') {
        // 가리기: drag a box, it gets painted over with the paper colour (pre-printed checks, marks on a scan …)
        const temp = svgEl('rect', { fill: 'rgba(255,255,255,.85)', stroke: '#1e66f5', 'stroke-width': 1, 'stroke-dasharray': '4 3' });
        ui.append(temp);
        gesture = { id: e.pointerId, type: 'cover', ...info, start: info.pt, cur: info.pt, temp };
        break;
      }
      gesture = { id: e.pointerId, type: 'erase', erased: false };
      eraseAt(e);
      break;
    case 'freetext': case 'note': case 'sign': case 'textfix': case 'stamp':
      gesture = { id: e.pointerId, type: 'tap-' + tool, ...info, start: [e.clientX, e.clientY] };
      break;
  }
}

function onMove(e) {
  if (!gesture || e.pointerId !== gesture.id) return;
  const g = gesture;
  switch (g.type) {
    case 'pan': {
      container.scrollLeft -= e.clientX - g.last[0];
      container.scrollTop -= e.clientY - g.last[1];
      g.last = [e.clientX, e.clientY];
      break;
    }
    case 'tap-select': case 'tap-deselect': case 'tap-freetext': case 'tap-note': case 'tap-sign': case 'tap-textfix': case 'tap-stamp':
      if (Math.hypot(e.clientX - g.start[0], e.clientY - g.start[1]) > 10) gesture = null;
      break;
    case 'textsel': {
      e.preventDefault();
      const pt = wrapPoint(e, g.wrap, g.vp);
      const i = nearestChar(g.chars, pt);
      if (i >= 0 && i !== g.i1) { g.i1 = i; drawTextSel(); }
      break;
    }
    case 'hlrect': case 'shape': case 'marquee': case 'cover': {
      e.preventDefault();
      g.cur = wrapPoint(e, g.wrap, g.vp);
      const [x1, y1] = g.start, [x2, y2] = g.cur;
      if (g.type === 'shape' && g.kind === 'arrow') g.temp.setAttribute('d', `M${x1} ${y1}L${x2} ${y2}`);
      else if (g.type === 'shape' && g.kind === 'circle') { g.temp.setAttribute('cx', (x1 + x2) / 2); g.temp.setAttribute('cy', (y1 + y2) / 2); g.temp.setAttribute('rx', Math.abs(x2 - x1) / 2); g.temp.setAttribute('ry', Math.abs(y2 - y1) / 2); }
      else { g.temp.setAttribute('x', Math.min(x1, x2)); g.temp.setAttribute('y', Math.min(y1, y2)); g.temp.setAttribute('width', Math.abs(x2 - x1)); g.temp.setAttribute('height', Math.abs(y2 - y1)); }
      break;
    }
    case 'ink': {
      e.preventDefault();
      const evs = e.getCoalescedEvents ? e.getCoalescedEvents() : [e];
      for (const ev of evs.length ? evs : [e]) {
        const pt = wrapPoint(ev, g.wrap, g.vp);
        const l = g.pts[g.pts.length - 1];
        if (Math.hypot(pt[0] - l[0], pt[1] - l[1]) >= 1.5) g.pts.push(pt);
      }
      updateInkTemp();
      break;
    }
    case 'erase': e.preventDefault(); eraseAt(e); break;
    case 'move': case 'resize': {
      e.preventDefault();
      const pt = wrapPoint(e, g.wrap, g.vp);
      const dx = pt[0] - g.start[0], dy = pt[1] - g.start[1];
      if (Math.abs(dx) + Math.abs(dy) > 2) g.moved = true;
      const a = findAnn(g.p, g.orig.id);
      if (!a) return;
      const fresh = JSON.parse(JSON.stringify(g.orig));
      if (g.type === 'move') {
        const p0 = g.vp.convertToPdfPoint(0, 0), p1 = g.vp.convertToPdfPoint(dx, dy);
        translateAnn(fresh, p1[0] - p0[0], p1[1] - p0[1]);
      } else {
        const v = rectToV(g.vp, g.orig.rect);
        let nx2 = Math.max(v[0] + 12, v[2] + dx), ny2 = Math.max(v[1] + 12, v[3] + dy);
        if (g.orig.type === 'stamp') { const ar = (v[3] - v[1]) / (v[2] - v[0]); ny2 = v[1] + (nx2 - v[0]) * ar; }
        fresh.rect = rectToPdf(g.vp, [v[0], v[1], nx2, ny2]);
      }
      Object.assign(a, fresh);
      renderPage(g.p);
      break;
    }
  }
}

function onUp(e) {
  if (!gesture || e.pointerId !== gesture.id) return;
  const g = gesture;
  gesture = null;
  g.temp?.remove();
  switch (g.type) {
    case 'tap-select': select(g.p, g.annId); break;
    case 'tap-deselect': deselect(); break;
    case 'marquee': {
      const [x1, y1] = g.start, [x2, y2] = g.cur;
      if (Math.abs(x2 - x1) < 6 && Math.abs(y2 - y1) < 6) {
        if (g.hitId) select(g.p, g.hitId); else deselect();
        break;
      }
      setMulti(g.p, annsInBox(g.p, g.vp, [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]));
      break;
    }
    case 'pan':
      container.classList.remove('grabbing');
      if (g.deselect && Math.hypot(e.clientX - g.start[0], e.clientY - g.start[1]) < 6) deselect();
      break;
    case 'textsel': finishTextSel(g); break;
    case 'hlrect': {
      const [x1, y1] = g.start, [x2, y2] = g.cur || g.start;
      if (Math.abs(x2 - x1) < 4 || Math.abs(y2 - y1) < 4) return;
      const r = rectToPdf(g.vp, [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
      commit(() => pageAnns(g.p).push(newAnn('highlight', { rects: [r], color: hexToRgb(CFG.highlight.color), opacity: 1 })), g.p);
      break;
    }
    case 'ink': {
      if (!g.pts.length) return;
      g.pts = stabilize(g.pts, STAB[CFG.stab ?? 1]);
      const cfg = CFG[g.tool];
      const r2 = (v) => Math.round(v * 100) / 100;
      const pp = g.pts.map((pt) => g.vp.convertToPdfPoint(pt[0], pt[1]));
      const flat = (pts) => pts.flatMap((q) => [r2(q[0]), r2(q[1])]);
      const base = { width: cfg.width, color: hexToRgb(cfg.color), opacity: 1 };
      const ink = (pts) => newAnn('ink', { ...base, paths: [flat(pts)], marker: g.tool === 'marker' });
      const arrow = (a, b) => newAnn('arrow', { ...base, line: [a[0], a[1], b[0], b[1]].map(r2), head: true });
      const swap = (id, a) => commit(() => { S.annots[g.p] = pageAnns(g.p).filter((x) => x.id !== id); pageAnns(g.p).push(a); }, g.p);
      const snapOn = CFG.snap !== false;
      const ls = lastSnap;
      lastSnap = null;
      // a small stroke at the end of the line just drawn = arrow head
      if (snapOn && g.tool === 'pen' && ls && ls.page === g.p && Date.now() - ls.t < 2500 && findAnn(g.p, ls.id)) {
        const k = headAt(pp, ls);
        if (k && ls.kind === 'arrow') { if (k === 'b') lastSnap = { ...ls, t: Date.now() }; if (k === 'b') break; }
        else if (k) {
          const [from, to] = k === 'b' ? [ls.a, ls.b] : [ls.b, ls.a];
          const a = arrow(from, to);
          swap(ls.id, a);
          lastSnap = { page: g.p, id: a.id, kind: 'arrow', a: from, b: to, t: Date.now() };
          break;
        }
      }
      const raw = ink(pp);
      commit(() => pageAnns(g.p).push(raw), g.p);
      const sh = snapOn ? recognize(pp) : null;
      if (!sh || (g.tool === 'marker' && sh.kind !== 'line')) break;
      // second step, so one undo brings the hand-drawn stroke back
      const nat = CFG.snapStyle === 'natural' ? naturalShape(pp, sh) : null;
      const a = sh.kind === 'arrow' ? arrow(sh.a, sh.b) : nat ? ink(nat) : ink(sh.kind === 'wave' || sh.kind === 'check' ? sh.pts : sh.kind === 'line' ? [sh.a, sh.b] : sh.kind === 'rect' ? [[sh.x1, sh.y1], [sh.x2, sh.y1], [sh.x2, sh.y1], [sh.x2, sh.y2], [sh.x2, sh.y2], [sh.x1, sh.y2], [sh.x1, sh.y2], [sh.x1, sh.y1], [sh.x1, sh.y1]] : ellipsePoints(sh));
      swap(raw.id, a);
      if (sh.kind === 'line' || sh.kind === 'arrow') lastSnap = { page: g.p, id: a.id, kind: sh.kind, a: sh.a, b: sh.b, t: Date.now() };
      break;
    }
    case 'cover': {
      const [x1, y1] = g.start, [x2, y2] = g.cur;
      if (Math.abs(x2 - x1) < 3 || Math.abs(y2 - y1) < 3) return;
      const rect = rectToPdf(g.vp, [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]);
      const fill = paperAround(g.pv, g.vp, rect);
      // smart cover: paint over the marks but keep long straight lines (check-box outline, table borders)
      const patch = coverPatch(g.pv, g.vp, rect, fill);
      let a;
      if (patch) {
        const imgId = 'img_' + uid();
        S.images[imgId] = patch;
        a = newAnn('stamp', { img: imgId, rect, rot: g.vp.rotation, label: '가리기' });
      } else a = newAnn('square', { rect, width: 0, color: fill, fill, opacity: 1, cover: true });
      commit(() => pageAnns(g.p).push(a), g.p);
      break;
    }
    case 'shape': {
      const [x1, y1] = g.start, [x2, y2] = g.cur;
      if (Math.hypot(x2 - x1, y2 - y1) < 6) return;
      const base = { width: CFG.shape.width, color: hexToRgb(CFG.shape.color), opacity: 1 };
      let a;
      if (g.kind === 'arrow') { const p1 = g.vp.convertToPdfPoint(x1, y1), p2 = g.vp.convertToPdfPoint(x2, y2); a = newAnn('arrow', { ...base, line: [p1[0], p1[1], p2[0], p2[1]].map((v) => Math.round(v * 100) / 100), head: true }); }
      else a = newAnn(g.kind, { ...base, rect: rectToPdf(g.vp, [Math.min(x1, x2), Math.min(y1, y2), Math.max(x1, x2), Math.max(y1, y2)]) });
      commit(() => pageAnns(g.p).push(a), g.p);
      break;
    }
    case 'move': case 'resize':
      if (g.moved) { const a = findAnn(g.p, g.orig.id); if (a) a.modified = Date.now(); changed(g.p); }
      else { undoStack.pop(); emitHistory(); }
      showAnnMenu();
      break;
    case 'tap-textfix': {
      const hit = e.target.closest?.('.ann-ft');
      const ex = hit && findAnn(g.p, hit.dataset.id);
      if (ex) { startEdit(g.p, ex); break; }
      fixTextAt(g.p, g.vp, g.pt);
      break;
    }
    case 'tap-freetext': {
      const hit = e.target.closest?.('.ann-ft');
      const ex = hit && findAnn(g.p, hit.dataset.id);
      if (ex) { startEdit(g.p, ex); break; }
      const fs = CFG.freetext.size, sc = g.vp.scale;
      // starts just wide enough for the placeholder and grows with the text, up to maxW
      const maxW = Math.min(360 * sc, g.vp.width - g.pt[0] - 4), h = fs * 1.25 * sc + 4 * sc;
      if (maxW < 30) return;
      const w = Math.min(maxW, fs * 6 * sc);
      const r = rectToPdf(g.vp, [g.pt[0], g.pt[1] - h / 2, g.pt[0] + w, g.pt[1] + h / 2]);
      const a = newAnn('freetext', { rect: r, fontSize: fs, color: hexToRgb(CFG.freetext.color), rot: g.vp.rotation, opacity: 1, ...(CFG.freetext.bold ? { bold: true } : {}) });
      startEdit(g.p, a, true);
      if (editing) { editing.autoW = maxW / sc; placeEditor(); }
      break;
    }
    case 'tap-note': {
      const s = 20;
      const q = g.vp.convertToPdfPoint(g.pt[0], g.pt[1]);
      const a = newAnn('note', { rect: [q[0] - s / 2, q[1] - s / 2, q[0] + s / 2, q[1] + s / 2], color: hexToRgb(CFG.note.color), _new: true });
      commit(() => pageAnns(g.p).push(a), g.p);
      editComment(g.p, a);
      break;
    }
    case 'tap-sign': placeSignature(g); break;
    case 'tap-stamp': placeStamp(g); break;
    case 'erase': break;
  }
}

function drawTextSel() {
  const g = gesture;
  const [i0, i1] = g.i0 <= g.i1 ? [g.i0, g.i1] : [g.i1, g.i0];
  const lines = selLines(g.chars, i0, i1, g.pv, g.vp);
  g.temp.replaceChildren(...lines.map((l) => svgEl('rect', { x: l.x1, y: l.y1, width: l.x2 - l.x1, height: l.y2 - l.y1, fill: 'rgba(30,136,229,0.28)' })));
}

function finishTextSel(g) {
  const [i0, i1] = g.i0 <= g.i1 ? [g.i0, g.i1] : [g.i1, g.i0];
  const lines = selLines(g.chars, i0, i1, g.pv, g.vp);
  if (!lines.length) return;
  const rects = lines.map((l) => rectToPdf(g.vp, [l.x1, l.y1, l.x2, l.y2]));
  const quote = lines.map((l) => l.text.trim()).join('\n');
  const add = (type, withComment) => {
    hideMenu();
    const cfg = CFG[type];
    const a = newAnn(type, { rects, quote, color: hexToRgb(cfg.color), opacity: 1, ...(type === 'underline' && cfg.wavy && S.tool === 'underline' ? { wavy: true } : {}) });
    commit(() => pageAnns(g.p).push(a), g.p);
    if (withComment) { select(g.p, a.id); editComment(g.p, a); }
  };
  if (S.tool !== 'text') { add(S.tool, false); return; }
  // text tool: keep selection visible and show menu
  const ui = g.wrap.children[3];
  const keep = svgEl('g', { class: 'tmp-sel keep' });
  for (const l of lines) keep.append(svgEl('rect', { x: l.x1, y: l.y1, width: l.x2 - l.x1, height: l.y2 - l.y1, fill: 'rgba(30,136,229,0.28)' }));
  ui.append(keep);
  const clear = () => { keep.remove(); hideMenu(); };
  showMenu([
    { icon: 'highlight', label: '하이라이트', run: () => { clear(); add('highlight'); } },
    { icon: 'underline', label: '밑줄', run: () => { clear(); add('underline'); } },
    { icon: 'strike', label: '취소선', run: () => { clear(); add('strike'); } },
    { icon: 'note', label: '메모', run: () => { clear(); add('highlight', true); } },
    { icon: 'copy', label: '복사', run: () => { clear(); copyText(quote); } },
  ], () => keep.isConnected ? keep.getBoundingClientRect() : null);
  const off = (ev) => { if (menuEl?.contains(ev.target)) return; clear(); window.removeEventListener('pointerdown', off, true); };
  setTimeout(() => window.addEventListener('pointerdown', off, true), 0);
}

function updateInkTemp() {
  const g = gesture;
  g.temp.setAttribute('d', smoothD(stabilize(g.pts, STAB[CFG.stab ?? 1])));
}

// Partial erase: pen/marker strokes are cut where the eraser passes (only that part disappears);
// everything else (highlights, text boxes, …) is removed whole when touched.
function eraseAt(e) {
  const ec = CFG.eraser || { mode: 'part', size: 10 };
  if (ec.mode === 'part' && erasePartial(e, ec.size || 10)) return;
  const els = document.elementsFromPoint(e.clientX, e.clientY);
  for (const x of els) {
    const hit = x.closest?.('[data-id]');
    const pageEl = x.closest?.('.page');
    if (!hit || !pageEl) continue;
    const p = +pageEl.dataset.pageNumber - 1, id = hit.dataset.id;
    const ann = findAnn(p, id);
    if (ec.mode === 'part' && ann?.type === 'ink') continue; // strokes are cut by erasePartial instead
    if (!gesture.erased) { pushUndo(); gesture.erased = true; }
    S.annots[p] = pageAnns(p).filter((a) => a.id !== id);
    changed(p);
    break;
  }
}

function erasePartial(e, sizePx) {
  const pageEl = document.elementsFromPoint(e.clientX, e.clientY).map((x) => x.closest?.('.page')).find(Boolean);
  if (!pageEl) { gesture.last = null; return false; }
  const p = +pageEl.dataset.pageNumber - 1;
  const pv = viewer.getPageView(p);
  if (!pv?.viewport) return false;
  const r = pageEl.getBoundingClientRect();
  const cur = pv.viewport.convertToPdfPoint(e.clientX - r.left - pageEl.clientLeft, e.clientY - r.top - pageEl.clientTop);
  const prev = gesture.last?.p === p ? gesture.last.pt : cur;
  gesture.last = { p, pt: cur };
  const rad = sizePx / pv.viewport.scale;
  let hitOther = false, cutAny = false;
  for (const a of [...pageAnns(p)]) {
    if (a.type !== 'ink') continue;
    const reach = rad + (a.width || 1) / 2;
    const paths = cutPaths(a.paths, prev, cur, reach);
    if (!paths) continue;
    if (!gesture.erased) { pushUndo(); gesture.erased = true; }
    cutAny = true;
    if (paths.length) { a.paths = paths; a.modified = Date.now(); }
    else S.annots[p] = pageAnns(p).filter((x) => x.id !== a.id);
  }
  if (cutAny) changed(p);
  // let the whole-object eraser handle non-stroke annotations under the pointer
  for (const x of document.elementsFromPoint(e.clientX, e.clientY)) {
    const hit = x.closest?.('[data-id]');
    if (hit && findAnn(p, hit.dataset.id)?.type !== 'ink') { hitOther = true; break; }
  }
  return !hitOther;
}
/** remove the parts of the strokes within `reach` of the eraser segment a→b. null if nothing was touched. */
function cutPaths(paths, a, b, reach) {
  const r2 = reach * reach;
  const bx = b[0] - a[0], by = b[1] - a[1], bl = bx * bx + by * by;
  const near = (x, y) => {
    let t = bl ? ((x - a[0]) * bx + (y - a[1]) * by) / bl : 0;
    t = t < 0 ? 0 : t > 1 ? 1 : t;
    const dx = x - (a[0] + t * bx), dy = y - (a[1] + t * by);
    return dx * dx + dy * dy <= r2;
  };
  let touched = false;
  const out = [];
  const step = Math.max(0.3, reach / 3);
  for (const fl of paths) {
    // quick reject: no point of the stroke anywhere near
    let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
    for (let i = 0; i < fl.length; i += 2) { minX = Math.min(minX, fl[i]); maxX = Math.max(maxX, fl[i]); minY = Math.min(minY, fl[i + 1]); maxY = Math.max(maxY, fl[i + 1]); }
    if (Math.min(a[0], b[0]) - reach > maxX || Math.max(a[0], b[0]) + reach < minX || Math.min(a[1], b[1]) - reach > maxY || Math.max(a[1], b[1]) + reach < minY) { out.push(fl); continue; }
    // walk the stroke in small steps, keeping the runs outside the eraser
    let run = [], hit = false;
    const flush = () => { if (run.length >= 4) out.push(run); run = []; };
    for (let i = 0; i < fl.length; i += 2) {
      const x1 = fl[i], y1 = fl[i + 1];
      if (i > 0) {
        const x0 = fl[i - 2], y0 = fl[i - 1], d = Math.hypot(x1 - x0, y1 - y0), n = Math.ceil(d / step);
        for (let k = 1; k < n; k++) {
          const x = x0 + ((x1 - x0) * k) / n, y = y0 + ((y1 - y0) * k) / n;
          if (near(x, y)) { hit = true; flush(); } else run.push(Math.round(x * 100) / 100, Math.round(y * 100) / 100);
        }
      }
      if (near(x1, y1)) { hit = true; flush(); } else run.push(x1, y1);
    }
    if (!hit) { out.push(fl); continue; }
    touched = true;
    flush();
  }
  return touched ? out : null;
}

// ---------------- free text editing ----------------
function startEdit(p, a, isNew = false) {
  if (editing) finishEdit();
  deselect();
  const ta = el('textarea', { class: 'ft-editor', placeholder: '텍스트 입력', spellcheck: 'false' });
  ta.value = a.text || '';
  editing = { page: p, a, isNew, ta, style: { color: rgbToHex(a.color), fontSize: a.fontSize || 12, bold: !!a.bold } };
  renderPage(p);
  ta.addEventListener('input', placeEditor);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') { e.preventDefault(); finishEdit(); }
    if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'b') {
      e.preventDefault();
      CFG.freetext.bold = !editing.style.bold; saveCfg();
      editStyle({ bold: CFG.freetext.bold }); emit('ftstyle');
    }
  });
  setTimeout(() => { ta.focus(); ta.setSelectionRange(ta.value.length, ta.value.length); }, 30);
}
function placeEditor() {
  if (!editing) return;
  const { page, a, ta, style } = editing;
  const pv = viewer.getPageView(page);
  if (!pv?.viewport) return;
  const vp = pv.viewport, wrap = ensureLayer(pv), html = wrap.children[2];
  let v = rectToV(vp, a.rect);
  const dl = rotDelta(vp, a), swap = dl === 90 || dl === 270;
  if (editing.autoW && !dl) {
    // new box: as wide as its longest line
    const fs = style.fontSize;
    measureCanvas.font = `${style.bold ? '700 ' : ''}${fs}px Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif`;
    const lines = (ta.value || ta.placeholder).split('\n');
    const w = Math.min(editing.autoW, Math.max(fs * 2, ...lines.map((l) => measureCanvas.measureText(l).width)) + 4 + fs * 0.5);
    v = [v[0], v[1], v[0] + w * vp.scale, v[3]];
    // 글자 수정: never narrower than the original words it hides
    if (a.base) { const b = rectToV(vp, a.base); v = [Math.min(v[0], b[0]), Math.min(v[1], b[1]), Math.max(v[2], b[2]), Math.max(v[3], b[3])]; }
    a.rect = rectToPdf(vp, v);
  }
  const W = swap ? v[3] - v[1] : v[2] - v[0];
  Object.assign(ta.style, {
    left: v[0] + 'px', top: v[1] + 'px', width: W + 'px',
    fontSize: style.fontSize * vp.scale + 'px', color: style.color, fontWeight: style.bold ? '700' : '',
    padding: (a.pad ?? 2) * vp.scale + 'px', transformOrigin: '0 0', background: a.cover ? rgbCss(a.cover) : '',
    transform: dl ? `rotate(${dl}deg)` : '',
  });
  if (!ta.isConnected || ta.parentNode !== html) html.append(ta);
  ta.style.height = 'auto';
  ta.style.height = ta.scrollHeight + 2 + 'px';
}
export function isEditingText() { return !!editing; }
export function endEdit() { if (editing) finishEdit(); }
export function editStyle(patch) {
  if (!editing) return false;
  Object.assign(editing.style, patch);
  placeEditor();
  editing.ta.focus();
  return true;
}
function fitRect(page, a, text) {
  const pv = viewer.getPageView(page);
  if (!pv?.viewport || !text || rotDelta(pv.viewport, a)) return a.rect;
  const vp = pv.viewport, v = rectToV(vp, a.rect);
  if (a.base && !text.includes('\n')) {
    // 글자 수정, one line: keep the original line's height so the box doesn't spill onto the next line
    const b = rectToV(vp, a.base);
    if (measureHeight(a, text, vp) <= (v[2] - v[0] >= 0 ? (b[3] - b[1]) * 1.6 : 0)) return rectToPdf(vp, [v[0], b[1], v[2], b[3]]);
  }
  const h = Math.max(measureHeight(a, text, vp), (a.fontSize || 12) * 1.25 * vp.scale + 4 * vp.scale);
  return rectToPdf(vp, [v[0], v[1], v[2], v[1] + h]);
}
function refitFreetext(page, a) { a.rect = fitRect(page, a, a.text || ''); }
function finishEdit() {
  if (!editing) return;
  const { page, a, isNew, ta, style } = editing;
  const text = ta.value.replace(/\s+$/, '');
  const color = hexToRgb(style.color);
  const styled = { ...a, fontSize: style.fontSize, bold: style.bold };
  let newRect = fitRect(page, styled, text);
  if (a.base) newRect = [Math.min(newRect[0], a.base[0]), Math.min(newRect[1], a.base[1]), Math.max(newRect[2], a.base[2]), Math.max(newRect[3], a.base[3])];
  const styleChanged = rgbToHex(a.color).toUpperCase() !== style.color.toUpperCase() || (a.fontSize || 12) !== style.fontSize || !!a.bold !== style.bold;
  editing = null;
  ta.remove();
  // 글자 수정: unchanged → nothing to do; emptied → the box stays and simply hides the words
  if (a.cover && isNew && text === (a.text || '')) { renderPage(page); return; }
  // 글자 수정 on the PDF's own text: rewrite the page itself (app.js does it; falls back to the cover box)
  if (a._fix && isNew) {
    const fix = a._fix; delete a._fix;
    renderPage(page);
    emit('textedit', { page, box: fix, text, fallback: () => {
      let r = fitRect(page, styled, text);
      r = [Math.min(r[0], a.base[0]), Math.min(r[1], a.base[1]), Math.max(r[2], a.base[2]), Math.max(r[3], a.base[3])];
      commit(() => { a.rect = r; a.text = text; a.color = color; a.fontSize = style.fontSize; if (style.bold) a.bold = true; else delete a.bold; a.modified = Date.now(); pageAnns(page).push(a); }, page);
    } });
    return;
  }
  if (!text && a.cover) {
    commit(() => { a.text = ''; a.rect = a.base || a.rect; a.modified = Date.now(); if (isNew) pageAnns(page).push(a); }, page);
    return;
  }
  if (!text) {
    if (!isNew) commit(() => { S.annots[page] = pageAnns(page).filter((x) => x.id !== a.id); }, page);
    else renderPage(page);
    return;
  }
  if (!isNew && !styleChanged && text === a.text && JSON.stringify(newRect) === JSON.stringify(a.rect)) { renderPage(page); return; }
  commit(() => {
    a.rect = newRect;
    a.color = color; a.fontSize = style.fontSize;
    if (style.bold) a.bold = true; else delete a.bold;
    a.text = text; a.modified = Date.now();
    if (isNew) pageAnns(page).push(a);
  }, page);
}
const rgbCss = (c) => `rgb(${c.map((x) => Math.round(x * 255)).join(',')})`;

// ---------------- 글자 수정 ----------------
// Click a line of the PDF's own text: a box in the page's background colour covers it and the same words come up
// for editing at the same size and colour. Saved as a FreeText annotation, so every viewer shows the change.
const tcCache = new WeakMap();
async function fixTextAt(p, vp, pt) {
  const pv = viewer.getPageView(p);
  const page = pv?.pdfPage;
  if (!page) return;
  let tc = tcCache.get(page);
  if (!tc) { tc = await page.getTextContent(); tcCache.set(page, tc); }
  const [qx, qy] = vp.convertToPdfPoint(pt[0], pt[1]);
  const items = tc.items.filter((it) => it.str?.trim() && it.transform && it.width > 0).map((it) => {
    const [a, b, c, d, x, y] = it.transform;
    return { it, x, y, w: it.width, fs: Math.hypot(c, d), flat: Math.abs(b) < 1e-3 && Math.abs(c) < 1e-3 };
  });
  const inside = (o) => qx >= o.x - 1 && qx <= o.x + o.w + 1 && qy >= o.y - o.fs * 0.3 && qy <= o.y + o.fs;
  const hit = items.find(inside) || items
    .map((o) => ({ o, d: Math.hypot(Math.max(o.x - qx, 0, qx - o.x - o.w), Math.max(o.y - o.fs * 0.3 - qy, 0, qy - o.y - o.fs)) }))
    .filter((z) => z.d < z.o.fs * 0.6).sort((a, b) => a.d - b.d)[0]?.o;
  if (!hit) { toast('여기엔 고칠 글자가 없어요 (스캔 이미지 PDF는 안 돼요)'); return; }
  if (!hit.flat) { toast('기울어진 글자는 아직 고칠 수 없어요'); return; }
  // the run of words on the same line around the click (stops at a wide gap, e.g. the next table cell)
  const same = items.filter((o) => o.flat && Math.abs(o.y - hit.y) < hit.fs * 0.3 && Math.abs(o.fs - hit.fs) < hit.fs * 0.25).sort((a, b) => a.x - b.x);
  let i0 = same.indexOf(hit), i1 = i0;
  const gapOk = (l, r) => r.x - (l.x + l.w) < hit.fs * 0.6;
  while (i0 > 0 && gapOk(same[i0 - 1], same[i0])) i0--;
  while (i1 < same.length - 1 && gapOk(same[i1], same[i1 + 1])) i1++;
  const run = same.slice(i0, i1 + 1);
  let text = '';
  run.forEach((o, k) => {
    if (k && o.x - (run[k - 1].x + run[k - 1].w) > hit.fs * 0.2 && !/\s$/.test(text) && !/^\s/.test(o.it.str)) text += ' ';
    text += o.it.str;
  });
  text = text.replace(/\s+$/, '');
  const fs = Math.round(hit.fs * 2) / 2, x0 = run[0].x, x1 = Math.max(...run.map((o) => o.x + o.w)), base = hit.y;
  const pad = 0.5;
  const rect = [x0 - pad, base - fs * 0.24 - pad, x1 + pad, base + fs * 0.93 + pad];
  // bold if the PDF's own font says so, or if its strokes are clearly heavier than ours at the same size
  let bold = false;
  try { const f = page.commonObjs.has(hit.it.fontName) && page.commonObjs.get(hit.it.fontName); bold = !!(f?.bold || /bold|black|heavy|semibold|[-_ ]b$/i.test(f?.name || '')); } catch {}
  const { bg, ink, cover: inkShare, px } = sampleColors(pv, vp, rect);
  // weight: compare how heavily this line is inked against the page's ordinary text (each measured against our
  // own font at the same size, so different sizes and lengths cancel out)
  if (!bold && inkShare && px) {
    const fc = new Map();
    for (const o of items) fc.set(o.it.fontName, (fc.get(o.it.fontName) || 0) + o.it.str.length);
    const bodyFont = [...fc.entries()].sort((a, b) => b[1] - a[1])[0]?.[0];
    if (bodyFont) {
      const ref = items.filter((o) => o.flat && !run.includes(o) && o.it.fontName === bodyFont && o.it.str.trim().length >= 4).sort((a, b) => b.it.str.length - a.it.str.length)[0];
      if (ref) {
        const rr = [ref.x, ref.y - ref.fs * 0.24, ref.x + ref.w, ref.y + ref.fs * 0.93];
        const refShare = sampleColors(pv, vp, rr).cover, refOurs = inkCoverage(ref.it.str, ref.fs * px, rr, px);
        const ours = inkCoverage(text, fs * px, rect, px);
        if (ours && refOurs && refShare && inkShare / ours > (refShare / refOurs) * 1.3) bold = true;
      }
    }
  }
  const a = newAnn('freetext', { rect: [...rect], base: [...rect], fontSize: fs, color: ink, cover: bg, pad, rot: vp.rotation, opacity: 1, text, ...(bold ? { bold: true } : {}) });
  a._fix = { x0, x1, y: base, fs: hit.fs, orig: text };
  startEdit(p, a, true);
  if (editing) { editing.autoW = Math.max(20, (vp.width - rectToV(vp, rect)[0]) / vp.scale - 4); placeEditor(); }
}
/** share of the box our own font would ink for the same words (to tell bold originals apart) */
function inkCoverage(text, sizePx, rect, px) {
  const w = Math.ceil((rect[2] - rect[0]) * px), h = Math.ceil((rect[3] - rect[1]) * px);
  if (w < 4 || h < 4 || w * h > 4e6) return 0;
  const c = document.createElement('canvas'); c.width = w; c.height = h;
  const g = c.getContext('2d');
  g.fillStyle = '#fff'; g.fillRect(0, 0, w, h);
  g.fillStyle = '#000'; g.font = `${sizePx}px Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif`;
  g.textBaseline = 'alphabetic';
  // squeeze to the original width so the comparison is per area
  const tw = g.measureText(text).width || 1;
  g.setTransform(Math.min(1.5, w / tw), 0, 0, 1, 0, 0);
  g.fillText(text, 0.5 * px, h - (rect[1] - rect[1] + 0.24 * sizePx / px + 0.5) * px);
  const d = g.getImageData(0, 0, w, h).data;
  let n = 0;
  for (let i = 0; i < d.length; i += 4) if (d[i] < 191) n++;
  return n / (w * h);
}
/** background = the most common colour in the box, ink = the colour farthest from it */
/**
 * picture of the box with the marks removed: ink that isn't part of a long horizontal / vertical line becomes
 * paper colour, so a pre-printed ✓ disappears while the ☐ around it (or a table border) stays.
 */
function coverPatch(pv, vp, rect, fill) {
  const cv = pv.div.querySelector('.canvasWrapper canvas');
  if (!cv) return null;
  try {
    const k = cv.width / vp.width, v = rectToV(vp, rect);
    const x = Math.max(0, Math.round(v[0] * k)), y = Math.max(0, Math.round(v[1] * k));
    const w = Math.min(cv.width - x, Math.round((v[2] - v[0]) * k)), h = Math.min(cv.height - y, Math.round((v[3] - v[1]) * k));
    if (w < 3 || h < 3) return null;
    const img = cv.getContext('2d').getImageData(x, y, w, h), d = img.data, n = w * h;
    const P = fill.map((c) => Math.round(c * 255)), pl = 0.299 * P[0] + 0.587 * P[1] + 0.114 * P[2];
    const dark = new Uint8Array(n);
    for (let i = 0; i < n; i++) { const l = 0.299 * d[i * 4] + 0.587 * d[i * 4 + 1] + 0.114 * d[i * 4 + 2]; if (l < pl - 70) dark[i] = 1; }
    // a run of ink this long (page pt, at least 30% of the box) counts as a ruled line, not a hand mark
    const T = Math.max(4 * k * vp.scale, 6); // k·scale = canvas px per PDF pt
    // a ruled line keeps its edges in the same place along its length; a thick slanted pen stroke has long runs
    // too, but its edges drift sideways. So inside each long run only the stretches where one edge stays put
    // (±1px) count as a line — a ✓ crossing the ☐ outline then breaks the outline only where they overlap.
    // and a line is thin: a filled ■ or a blob of ink is not a line. The stretch may pass through a thick spot
    // (where the mark sits on the line) as long as its outer edge stays put and enough of it is thin.
    const maxTh = Math.max(3, 2.5 * k * vp.scale);
    const markStraight = (len, edgeA, edgeB, set) => {
      const thin = edgeA.map((v, i) => edgeB[i] - v + 1 <= maxTh);
      for (const E of [edgeA, edgeB]) {
        let s0 = 0;
        for (let i = 1; i <= len; i++) {
          if (i < len && Math.abs(E[i] - E[s0]) <= 1) continue;
          let nThin = 0; for (let q = s0; q < i; q++) nThin += thin[q];
          if (i - s0 >= T && nThin >= T) for (let q = s0; q < i; q++) set(q);
          s0 = i;
        }
      }
    };
    const kh = new Uint8Array(n), kv = new Uint8Array(n);
    for (let r = 0; r < h; r++) for (let c = 0; c < w;) {
      if (!dark[r * w + c]) { c++; continue; }
      let e = c; while (e < w && dark[r * w + e]) e++;
      if (e - c >= T) {
        const tops = [], bots = [];
        for (let q = c; q < e; q++) {
          let t = r; while (t > 0 && dark[(t - 1) * w + q]) t--;
          let u = r; while (u < h - 1 && dark[(u + 1) * w + q]) u++;
          tops.push(t); bots.push(u);
        }
        markStraight(e - c, tops, bots, (i) => { kh[r * w + c + i] = 1; });
      }
      c = e;
    }
    for (let c = 0; c < w; c++) for (let r = 0; r < h;) {
      if (!dark[r * w + c]) { r++; continue; }
      let e = r; while (e < h && dark[e * w + c]) e++;
      if (e - r >= T) {
        const lefts = [], rights = [];
        for (let q = r; q < e; q++) {
          let t = c; while (t > 0 && dark[q * w + t - 1]) t--;
          let u = c; while (u < w - 1 && dark[q * w + u + 1]) u++;
          lefts.push(t); rights.push(u);
        }
        markStraight(e - r, lefts, rights, (i) => { kv[(r + i) * w + c] = 1; });
      }
      r = e;
    }
    // where the mark covers a corner completely, carry each line on through the ink until it meets the other
    // line (a row/column that holds a line), so the ☐ comes back closed
    const G = Math.max(10, Math.round(8 * k * vp.scale));
    const vcol = new Uint8Array(w), hrow = new Uint8Array(h);
    for (let c = 0; c < w; c++) { let m = 0; for (let r = 0; r < h; r++) m += kv[r * w + c]; vcol[c] = m >= T; }
    for (let r = 0; r < h; r++) { let m = 0; for (let c = 0; c < w; c++) m += kh[r * w + c]; hrow[r] = m >= T; }
    const extend = (K, flag, along, across, at) => {
      const add = [];
      for (let a0 = 0; a0 < across; a0++) for (let b0 = 0; b0 < along; b0++) {
        if (!K[at(a0, b0)]) continue;
        for (const dir of [1, -1]) {
          const nb = b0 + dir;
          if (nb < 0 || nb >= along || K[at(a0, nb)]) continue;
          let q = nb, hit = -1;
          while (q >= 0 && q < along && Math.abs(q - b0) <= G && dark[at(a0, q)]) { if (flag[q]) hit = q; else if (hit >= 0) break; q += dir; }
          if (hit >= 0) for (let t = nb; t !== hit + dir; t += dir) add.push(at(a0, t));
        }
      }
      for (const i of add) K[i] = 1;
    };
    extend(kh, vcol, w, h, (r, c) => r * w + c);
    extend(kv, hrow, h, w, (c, r) => r * w + c);
    const keep = new Uint8Array(n);
    for (let i = 0; i < n; i++) keep[i] = kh[i] || kv[i];
    // bridge the short break where the mark crossed a line, so the outline stays closed
    for (let r = 0; r < h; r++) {
      let last = -1;
      for (let c = 0; c < w; c++) {
        if (!kh[r * w + c]) continue;
        if (last >= 0 && c - last > 1 && c - last <= G) { let ok = true; for (let q = last + 1; q < c; q++) if (!dark[r * w + q]) { ok = false; break; } if (ok) for (let q = last + 1; q < c; q++) keep[r * w + q] = 2; }
        last = c;
      }
    }
    for (let c = 0; c < w; c++) {
      let last = -1;
      for (let r = 0; r < h; r++) {
        if (!kv[r * w + c]) continue;
        if (last >= 0 && r - last > 1 && r - last <= G) { let ok = true; for (let q = last + 1; q < r; q++) if (!dark[q * w + c]) { ok = false; break; } if (ok) for (let q = last + 1; q < r; q++) keep[q * w + c] = 2; }
        last = r;
      }
    }
    // corners: where a horizontal and a vertical line meet, both passes skip the joint (it's thick there)
    for (let r = 0; r < h; r++) if (hrow[r]) for (let c = 0; c < w; c++) if (vcol[c] && dark[r * w + c]) {
      // only the joint itself: a line row crossing a line column, next to the lines on both sides
      const i = r * w + c;
      if ((kh[i - 1] || kh[i + 1] || keep[i]) && (kv[i - w] || kv[i + w] || keep[i])) keep[i] = 3;
    }
    // soft edge of a kept line stays too (unless it is part of the mark being removed)
    const keep2 = keep.slice();
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const i = r * w + c;
      if (keep[i] || (dark[i] && !keep[i])) continue;
      if ((c > 0 && keep[i - 1]) || (c < w - 1 && keep[i + 1]) || (r > 0 && keep[i - w]) || (r < h - 1 && keep[i + w])) keep2[i] = 1;
    }
    for (let i = 0; i < n; i++) if (!keep2[i]) { d[i * 4] = P[0]; d[i * 4 + 1] = P[1]; d[i * 4 + 2] = P[2]; d[i * 4 + 3] = 255; }
    const out = document.createElement('canvas'); out.width = w; out.height = h;
    out.getContext('2d').putImageData(img, 0, 0);
    return out.toDataURL('image/png');
  } catch { return null; }
}
/** paper colour just outside a box (what's inside may be the mark being hidden): most common light colour */
function paperAround(pv, vp, rect) {
  const cv = pv.div.querySelector('.canvasWrapper canvas');
  if (!cv) return [1, 1, 1];
  try {
    const k = cv.width / vp.width, v = rectToV(vp, rect), m = Math.max(3, Math.round(4 * k));
    const x = Math.max(0, Math.floor(v[0] * k) - m), y = Math.max(0, Math.floor(v[1] * k) - m);
    const x2 = Math.min(cv.width, Math.ceil(v[2] * k) + m), y2 = Math.min(cv.height, Math.ceil(v[3] * k) + m);
    const d = cv.getContext('2d').getImageData(x, y, x2 - x, y2 - y).data, W = x2 - x;
    const counts = new Map();
    for (let i = 0; i < d.length; i += 4) {
      const px = (i / 4) % W, py = ((i / 4) / W) | 0;
      if (px >= m && px < W - m && py >= m && py < (y2 - y) - m) continue; // inside the box
      if (0.299 * d[i] + 0.587 * d[i + 1] + 0.114 * d[i + 2] < 150) continue; // ink
      const key = ((d[i] >> 2) << 12) | ((d[i + 1] >> 2) << 6) | (d[i + 2] >> 2);
      counts.set(key, (counts.get(key) || 0) + 1);
    }
    let best = -1, bk = 0;
    for (const [key, n] of counts) if (n > bk) { bk = n; best = key; }
    if (best < 0) return [1, 1, 1];
    const c = [(best >> 12) & 63, (best >> 6) & 63, best & 63].map((c) => Math.round(((c * 4 + 2) / 255) * 1000) / 1000);
    return c.every((v) => v > 0.975) ? [1, 1, 1] : c;
  } catch { return [1, 1, 1]; }
}
function sampleColors(pv, vp, rect) {
  const out = { bg: [1, 1, 1], ink: [0, 0, 0] };
  const cv = pv.div.querySelector('.canvasWrapper canvas');
  if (!cv) return out;
  try {
    const k = cv.width / vp.width, v = rectToV(vp, rect);
    const x = Math.max(0, Math.floor(v[0] * k)), y = Math.max(0, Math.floor(v[1] * k));
    const w = Math.min(cv.width - x, Math.ceil((v[2] - v[0]) * k)), h = Math.min(cv.height - y, Math.ceil((v[3] - v[1]) * k));
    if (w < 2 || h < 2) return out;
    const d = cv.getContext('2d').getImageData(x, y, w, h).data;
    const counts = new Map();
    for (let i = 0; i < d.length; i += 4) {
      const key = ((d[i] >> 3) << 10) | ((d[i + 1] >> 3) << 5) | (d[i + 2] >> 3);
      const e = counts.get(key) || [0, 0, 0, 0];
      e[0]++; e[1] += d[i]; e[2] += d[i + 1]; e[3] += d[i + 2]; counts.set(key, e);
    }
    let be = null;
    for (const e of counts.values()) if (!be || e[0] > be[0]) be = e;
    const bg = [be[1], be[2], be[3]].map((v) => v / be[0] / 255).map((v) => (v > 0.985 ? 1 : +v.toFixed(3)));
    let far = -1, ink = out.ink;
    const dists = new Float32Array(d.length / 4);
    for (let i = 0; i < d.length; i += 4) {
      const c = [d[i] / 255, d[i + 1] / 255, d[i + 2] / 255];
      const dist = (c[0] - bg[0]) ** 2 + (c[1] - bg[1]) ** 2 + (c[2] - bg[2]) ** 2;
      dists[i / 4] = dist;
      if (dist > far) { far = dist; ink = c; }
    }
    let n = 0;
    for (const v of dists) if (v > far * 0.25) n++;
    return { bg: bg.map((v) => Math.min(1, v)), ink: ink.map((v) => +v.toFixed(3)), cover: n / dists.length, px: k * vp.scale };
  } catch { return out; }
}

const measureCanvas = document.createElement('canvas').getContext('2d');
function measureHeight(a, text, vp) {
  const fs = a.fontSize || 12;
  measureCanvas.font = `${a.bold ? '700 ' : ''}${fs}px Pretendard, "Apple SD Gothic Neo", "Malgun Gothic", sans-serif`;
  const r = a.rect;
  const lines = wrapText(text, (s) => measureCanvas.measureText(s).width, (r[2] - r[0]) - 4);
  return (lines.length * fs * 1.25 + 4) * vp.scale;
}

// ---------------- signature placing ----------------
let pendingSign = null;
export function setPendingSign(sig) { pendingSign = sig; }
function placeSignature(g) {
  if (!pendingSign) { toast('서명을 먼저 선택하세요'); emit('needsign'); return; }
  const imgId = 'img_' + uid();
  S.images[imgId] = pendingSign.dataUrl;
  const sc = g.vp.scale;
  const w = 130 * sc, h = w * (pendingSign.h / pendingSign.w);
  const r = rectToPdf(g.vp, [g.pt[0] - w / 2, g.pt[1] - h / 2, g.pt[0] + w / 2, g.pt[1] + h / 2]);
  const a = newAnn('stamp', { img: imgId, rect: r, rot: g.vp.rotation });
  commit(() => pageAnns(g.p).push(a), g.p);
  emit('settool', 'hand');
  select(g.p, a.id);
}

// ---------------- stamps: the tool stays on, so a row of check boxes is one tap each ----------------
const stampImg = new Map(); // dataUrl -> imgId, so 20 check marks share one picture
function placeStamp(g) {
  const kind = stampCfg().kind, st = renderStamp(kind);
  let imgId = stampImg.get(st.dataUrl);
  if (!imgId || S.images[imgId] !== st.dataUrl) { imgId = 'img_' + uid(); S.images[imgId] = st.dataUrl; stampImg.set(st.dataUrl, imgId); }
  const sc = g.vp.scale, w = sizeOf(kind) * sc * (st.wide || 1), h = w * (st.h / st.w);
  const r = rectToPdf(g.vp, [g.pt[0] - w / 2, g.pt[1] - h / 2, g.pt[0] + w / 2, g.pt[1] + h / 2]);
  const a = newAnn('stamp', { img: imgId, rect: r, rot: g.vp.rotation, label: '도장' });
  commit(() => pageAnns(g.p).push(a), g.p);
}

// the stamp follows the pointer (mouse / hovering pen) at its real size, so you see where and how it lands
let ghost = null, ghostSrc = '';
function stampGhost(show, e) {
  if (!show) { if (ghost) ghost.hidden = true; container.classList.remove('stamp-hover'); return; }
  const info = pageFromEvent(e);
  if (!info) return stampGhost(false);
  const kind = stampCfg().kind, st = renderStamp(kind);
  if (!ghost) { ghost = document.createElement('img'); ghost.className = 'stamp-ghost'; document.body.append(ghost); }
  if (ghostSrc !== st.dataUrl) { ghost.src = ghostSrc = st.dataUrl; }
  // wrap coordinates are CSS px of the page, same as placeStamp uses
  const k = info.wrap.getBoundingClientRect().width / info.vp.width;
  const w = sizeOf(kind) * info.vp.scale * k * (st.wide || 1), h = w * (st.h / st.w);
  Object.assign(ghost.style, { width: w + 'px', height: h + 'px', left: e.clientX - w / 2 + 'px', top: e.clientY - h / 2 + 'px' });
  ghost.hidden = false;
  container.classList.add('stamp-hover');
}
function stampHover(e) {
  if (S.tool !== 'stamp' || e.pointerType === 'touch' || gesture) return stampGhost(false);
  stampGhost(true, e);
}

// ---------------- list for side panel ----------------
export function allAnnotations() {
  const out = [];
  (S.annots || []).forEach((arr, p) => (arr || []).forEach((a) => out.push({ p, a })));
  return out;
}
export function focusAnnotation(p, id) {
  const a = findAnn(p, id);
  if (!a) return;
  const bb = annBBox(a);
  scrollToPoint(p, bb[0] - 20, bb[3] + 40);
  setTimeout(() => select(p, id), 250);
}

/** Add annotations from outside (e.g. Claude). items: [{page, type, ...props}] */
export function addAnnotations(items) {
  const pages = [...new Set(items.map((i) => i.page))];
  commit(() => {
    for (const { page, type, ...props } of items) pageAnns(page).push(newAnn(type, { author: props.author || S.author, ...props }));
  }, pages);
}
