// Page editor: reorder, rotate, delete, insert blank, merge, extract
import { S, emit } from './state.js';
import { el, toast, confirmDialog, busy, uid, icon, modal } from './util.js';
import { pdfjsLib, DOC_OPTS } from './viewer.js';
import { applyPageEdits, buildPdf, prepare } from './pdfio.js';

let open = false;
// page editors in different windows hand pages to each other over this channel (the drag itself only carries an id)
const PAGE_TYPE = 'application/x-wave-pages';
const bus = 'BroadcastChannel' in window ? new BroadcastChannel('wave-pages') : null;
const isPdf = (f) => f.type === 'application/pdf' || /\.pdf$/i.test(f.name);

/** hooks: {pickPdf: () => Promise<{bytes,name}|null>, commitBase: async (newBase, newAnnots), exportBytes(bytes,name), askPassword} */
export async function openPageEditor(hooks, { mergeNow = false } = {}) {
  if (!S.pdfDoc || open) return;
  open = true;
  const srcDocs = { base: S.pdfDoc };
  const merged = {};      // key -> base bytes
  const mergedAnnots = {}; // key -> annots
  let items = Array.from({ length: S.pdfDoc.numPages }, (_, i) => ({ key: uid(), src: 'base', index: i, rot: 0 }));
  const sel = new Set();
  let dirty = false;

  const grid = el('div', { class: 'pe-grid' });
  // pages of the other open tabs: drag one (or tap ＋) to copy it in
  const others = hooks.otherTabs?.() || [];
  const tabDocs = {};   // tab id -> merged key
  const sideList = el('div', { class: 'pe-side-list' });
  const sideSel = el('select', { class: 'pe-side-sel' }, ...others.map((t) => el('option', { value: t.id }, t.name)));
  const side = el('aside', { class: 'pe-side' },
    el('div', { class: 'pe-side-head' }, el('span', {}, '다른 문서에서 가져오기'), sideSel,
      el('button', { class: 'btn small', onclick: () => pickSource() }, 'PDF 파일 열기')),
    el('div', { class: 'pe-side-hint' }, others.length ? '페이지를 끌어서 원하는 자리에 놓거나 ＋로 추가' : '폴더의 PDF 파일이나 다른 창의 페이지 편집 화면에서 페이지를 끌어다 놓아도 돼요'),
    sideList);
  sideSel.hidden = !others.length;
  const count = el('span', { class: 'pe-count' });
  const root = el('div', { class: 'pe' },
    el('header', { class: 'pe-head' },
      el('button', { class: 'icon', title: '닫기', html: icon('back'), onclick: () => close(false) }),
      el('div', { class: 'pe-title' }, '페이지 편집'), count,
      el('button', { class: 'btn small', onclick: () => { if (sel.size === items.length) sel.clear(); else items.forEach((it) => sel.add(it.key)); refreshSel(); } }, '전체선택'),
      el('button', { class: 'btn small primary', onclick: () => close(true) }, '적용')),
    el('div', { class: 'pe-body' }, grid, side),
    el('footer', { class: 'pe-foot' },
      btn('rotL', '왼쪽 회전', () => rotate(-90)),
      btn('rotR', '오른쪽 회전', () => rotate(90)),
      btn('trash', '삭제', del),
      btn('extract', '추출', extract),
      btn('merge', 'PDF 추가', addPdf),
      btn('filePlus', '빈 페이지', addBlank),
      btn('layers', '다른 문서', () => { side.classList.toggle('shut'); })));
  document.body.append(root);
  document.body.classList.add('pe-open');

  function btn(ic, label, fn) { return el('button', { class: 'pe-btn', onclick: fn }, el('span', { class: 'ico', html: icon(ic) }), el('span', {}, label)); }

  const io = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) { io.unobserve(en.target); renderThumb(en.target); }
  }, { root: grid, rootMargin: '300px' });

  function card(it) {
    const c = el('div', { class: 'pe-card', 'data-key': it.key },
      el('div', { class: 'pe-thumb' }, el('canvas')),
      el('div', { class: 'pe-num' }),
      el('div', { class: 'pe-check', html: icon('check') }));
    c.addEventListener('click', () => { sel.has(it.key) ? sel.delete(it.key) : sel.add(it.key); refreshSel(); });
    c._item = it;
    io.observe(c);
    return c;
  }
  async function renderThumb(c) {
    const it = c._item;
    const canvas = c.querySelector('canvas');
    if (it.src === 'blank') { canvas.width = 120; canvas.height = Math.round(120 * it.h / it.w); canvas.getContext('2d').fillStyle = '#fff'; canvas.getContext('2d').fillRect(0, 0, canvas.width, canvas.height); applyRot(c); return; }
    try {
      const page = await srcDocs[it.src].getPage(it.index + 1);
      const vp0 = page.getViewport({ scale: 1 });
      const scale = (150 * Math.min(2, devicePixelRatio || 1)) / Math.max(vp0.width, vp0.height);
      const vp = page.getViewport({ scale });
      canvas.width = Math.round(vp.width); canvas.height = Math.round(vp.height);
      await page.render({ canvasContext: canvas.getContext('2d'), viewport: vp }).promise;
    } catch (e) { console.warn(e); }
    applyRot(c);
  }
  function applyRot(c) { c.querySelector('canvas').style.transform = `rotate(${c._item.rot}deg)`; }
  function renderGrid() {
    grid.replaceChildren(...items.map(card));
    relabel(); refreshSel();
  }
  function relabel() { [...grid.children].forEach((c, i) => (c.querySelector('.pe-num').textContent = i + 1)); }
  function refreshSel() {
    for (const c of grid.children) c.classList.toggle('on', sel.has(c.dataset.key));
    count.textContent = sel.size ? `${sel.size}개 선택` : `${items.length}쪽`;
  }
  const selected = () => items.filter((it) => sel.has(it.key));
  function need() { if (!sel.size) { toast('페이지를 먼저 선택하세요'); return false; } return true; }

  function rotate(d) {
    if (!need()) return;
    for (const it of selected()) it.rot = (it.rot + d + 360) % 360;
    for (const c of grid.children) if (sel.has(c.dataset.key)) applyRot(c);
    dirty = true;
  }
  async function del() {
    if (!need()) return;
    if (sel.size >= items.length) { toast('모든 페이지를 지울 수는 없어요'); return; }
    if (!(await confirmDialog(`${sel.size}개 페이지를 삭제할까요?`, '삭제', true))) return;
    items = items.filter((it) => !sel.has(it.key));
    for (const c of [...grid.children]) if (sel.has(c.dataset.key)) c.remove();
    sel.clear(); relabel(); refreshSel(); dirty = true;
  }
  function insertIndex() { const s = selected(); return s.length ? items.indexOf(s[s.length - 1]) + 1 : items.length; }
  async function addBlank() {
    const at = insertIndex();
    const ref = items[Math.max(0, at - 1)];
    let w = 595.28, h = 841.89;
    if (ref && ref.src !== 'blank') { try { const pg = await srcDocs[ref.src].getPage(ref.index + 1); const [x0, y0, x1, y1] = pg.view; w = x1 - x0; h = y1 - y0; } catch { /* */ } }
    else if (ref) { w = ref.w; h = ref.h; }
    const it = { key: uid(), src: 'blank', w, h, rot: 0 };
    items.splice(at, 0, it);
    grid.insertBefore(card(it), grid.children[at] || null);
    relabel(); refreshSel(); dirty = true;
  }
  /** put every page of an already prepared document in at position `at` */
  async function insertDoc(bytes, annots, at) {
    const key = 'm' + uid();
    merged[key] = bytes; mergedAnnots[key] = annots;
    srcDocs[key] = await pdfjsLib.getDocument({ ...DOC_OPTS, data: bytes.slice() }).promise;
    const add = Array.from({ length: srcDocs[key].numPages }, (_, i) => ({ key: uid(), src: key, index: i, rot: 0 }));
    items.splice(at, 0, ...add);
    const ref = grid.children[at] || null;
    for (const it of add) grid.insertBefore(card(it), ref);
    relabel(); refreshSel(); dirty = true;
    return add.length;
  }
  async function addFile(f, at) {
    let b = busy('PDF 불러오는 중…');
    try {
      const prep = await prepare(f.bytes, (m) => { b.close(); return hooks.askPassword(m); });
      const n = await insertDoc(prep.base, prep.annots, at);
      toast(`${f.name} ${n}쪽을 추가했어요`);
      return n;
    } catch (e) { if (e.message !== 'CANCELLED') toast(`${f.name}을(를) 열지 못했어요: ` + e.message); return 0; }
    finally { b.close(); }
  }
  async function addPdf() {
    const f = await hooks.pickPdf();
    if (f) await addFile(f, insertIndex());
  }

  // ---- dropping in from outside: PDF files from a folder, or pages from another window's page editor ----
  let dragging = false;   // a drag that started in this window (Sortable handles those)
  let leftWindow = false; // …and is now outside of it
  let outgoing = null;    // { id, list } pages being dragged out of this window
  const outside = (e) => !dragging && [...(e.dataTransfer?.types || [])].some((t) => t === 'Files' || t === PAGE_TYPE);
  function dropIndex(e) {
    const cards = [...grid.children];
    if (!grid.contains(e.target)) return cards.length;
    for (let i = 0; i < cards.length; i++) {
      const r = cards[i].getBoundingClientRect();
      if (e.clientY < r.top || (e.clientY <= r.bottom && e.clientX < r.left + r.width / 2)) return i;
    }
    return cards.length;
  }
  function markDrop(at) {
    for (const c of grid.querySelectorAll('.pe-before, .pe-after')) c.classList.remove('pe-before', 'pe-after');
    if (at == null) return;
    if (grid.children[at]) grid.children[at].classList.add('pe-before');
    else grid.lastElementChild?.classList.add('pe-after');
  }
  const onLeave = (e) => { if (!e.relatedTarget) { leftWindow = true; markDrop(null); } };
  const onOver = () => { leftWindow = false; };
  document.addEventListener('dragleave', onLeave);
  document.addEventListener('dragover', onOver, true);
  root.addEventListener('dragenter', (e) => { if (outside(e)) e.preventDefault(); });
  root.addEventListener('dragover', (e) => {
    if (!outside(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = e.dataTransfer.types.includes(PAGE_TYPE) ? 'move' : 'copy';
    markDrop(dropIndex(e));
  });
  root.addEventListener('drop', async (e) => {
    e.preventDefault(); e.stopPropagation(); // never let the main window open it as a tab behind the editor
    markDrop(null);
    if (!outside(e)) return;
    let at = dropIndex(e);
    const id = e.dataTransfer.getData(PAGE_TYPE);
    const files = [...e.dataTransfer.files];
    if (id) { await receivePages(id, at); return; }
    const pdfs = files.filter(isPdf);
    if (!pdfs.length) { toast('PDF 파일만 넣을 수 있어요'); return; }
    for (const f of pdfs) {
      let bytes;
      try { bytes = new Uint8Array(await f.arrayBuffer()); } catch { toast(`${f.name}을(를) 읽지 못했어요`); continue; }
      at += await addFile({ bytes, name: f.name }, at);
    }
  });
  async function receivePages(id, at) {
    const b = busy('페이지 가져오는 중…');
    try {
      const d = await new Promise((res, rej) => {
        const done = (fn, v) => { clearTimeout(tm); bus.removeEventListener('message', on); fn(v); };
        const on = ({ data: m }) => { if (m?.type === 'pages' && m.id === id) m.error ? done(rej, new Error(m.error)) : done(res, m); };
        const tm = setTimeout(() => done(rej, new Error('보낸 창에서 응답이 없어요')), 60000);
        bus.addEventListener('message', on);
        bus.postMessage({ type: 'get', id });
      });
      for (const [k, v] of Object.entries(d.images)) if (!S.images[k]) S.images[k] = v;
      const n = await insertDoc(d.bytes, d.annots, at);
      toast(`다른 창의 ${n}쪽을 ${at + 1}번째 자리에 넣었어요`);
    } catch (e) { toast('페이지를 가져오지 못했어요: ' + e.message); }
    finally { b.close(); }
  }
  async function pagesPdf(list) {
    const forms = await hooks.collectForms();
    const base0 = forms.length ? await buildPdf({ base: S.baseBytes, annots: [], forms }) : S.baseBytes;
    return applyPageEdits(base0, list, merged);
  }
  // another window took pages from here → send just those pages
  const onAsk = async ({ data: m }) => {
    if (m?.type !== 'get' || outgoing?.id !== m.id) return;
    const { id, list } = outgoing;
    try {
      const annots = annotsFor(list), images = {};
      for (const a of annots.flat()) if (a.img && S.images[a.img]) images[a.img] = S.images[a.img];
      bus.postMessage({ type: 'pages', id, bytes: await pagesPdf(list), annots, images });
    } catch (e) { bus.postMessage({ type: 'pages', id, error: e.message }); }
  };
  bus?.addEventListener('message', onAsk);
  /** Sortable: called when a drag starts. A selected page takes the other selected pages along. */
  function setDragData(dt, c) {
    let list;
    if (c.dataset.all) list = Array.from({ length: srcDocs[c.dataset.src].numPages }, (_, i) => ({ src: c.dataset.src, index: i, rot: 0 }));
    else if (c.dataset.src) list = [{ src: c.dataset.src, index: +c.dataset.index, rot: 0 }];
    else list = sel.has(c.dataset.key) ? selected() : [c._item];
    outgoing = { id: uid() + uid(), list: list.map((it) => ({ ...it })) };
    dt.setData(PAGE_TYPE, outgoing.id);
  }
  const dragOpts = {
    setData: setDragData,
    onStart: () => { dragging = true; leftWindow = false; },
  };
  async function tabKey(t) {
    if (tabDocs[t.id]) return tabDocs[t.id];
    const key = 't' + t.id + '_' + uid();
    merged[key] = t.bytes; mergedAnnots[key] = t.annots;
    for (const [id, src] of Object.entries(t.images || {})) if (!S.images[id]) S.images[id] = src;
    srcDocs[key] = await pdfjsLib.getDocument({ ...DOC_OPTS, data: t.bytes.slice() }).promise;
    tabDocs[t.id] = key;
    return key;
  }
  let sideSortable = null;
  const sideIo = new IntersectionObserver((entries) => {
    for (const en of entries) if (en.isIntersecting) { sideIo.unobserve(en.target); renderThumb(en.target); }
  }, { root: sideList, rootMargin: '300px' });
  async function showTab() {
    const t = others.find((o) => String(o.id) === sideSel.value) || others[0];
    if (!t) return;
    sideList.replaceChildren(el('div', { class: 'pe-side-hint' }, '불러오는 중…'));
    let key;
    try { key = await tabKey(t); } catch (e) { sideList.replaceChildren(el('div', { class: 'pe-side-hint' }, '이 탭을 열지 못했어요')); return; }
    const doc = srcDocs[key];
    const cards = Array.from({ length: doc.numPages }, (_, i) => {
      const c = el('div', { class: 'pe-card pe-src', 'data-src': key, 'data-index': i },
        el('div', { class: 'pe-thumb' }, el('canvas')),
        el('div', { class: 'pe-num' }, String(i + 1)),
        el('button', { class: 'pe-add', title: '선택한 페이지 뒤에 추가 (없으면 맨 뒤)', onclick: (e) => { e.stopPropagation(); insertFrom(key, i, insertIndex()); } }, '＋'));
      c._item = { src: key, index: i, rot: 0 };
      sideIo.observe(c);
      return c;
    });
    // the whole document as one card: drag it in (or ＋) to put every page at that spot
    const all = el('div', { class: 'pe-card pe-src pe-all', 'data-src': key, 'data-all': '1', 'data-index': 0 },
      el('div', { class: 'pe-thumb' }, el('canvas')),
      el('div', { class: 'pe-all-badge' }, `전체 ${doc.numPages}쪽`),
      el('div', { class: 'pe-num' }, '문서 통째로'),
      el('button', { class: 'pe-add', title: '전체를 선택한 페이지 뒤에 추가 (없으면 맨 뒤)', onclick: (e) => { e.stopPropagation(); insertAll(key, insertIndex()); } }, '＋'));
    all._item = { src: key, index: 0, rot: 0 };
    sideIo.observe(all);
    sideList.replaceChildren(all, ...cards);
    sideSortable?.destroy();
    sideSortable = window.Sortable?.create(sideList, {
      ...dragOpts, onEnd: () => { dragging = false; },
      group: { name: 'pe', pull: 'clone', put: false }, sort: false, animation: 150, delay: 180, delayOnTouchOnly: true,
      ghostClass: 'pe-ghost', chosenClass: 'pe-chosen',
    });
  }
  sideSel.addEventListener('change', showTab);
  async function pickSource() {
    const f = await hooks.pickPdf();
    if (!f) return;
    const b = busy('PDF 불러오는 중…');
    try {
      const prep = await prepare(f.bytes, (m) => { b.close(); return hooks.askPassword(m); });
      const t = { id: 'f' + uid(), name: f.name, bytes: prep.base, annots: prep.annots, images: {} };
      others.push(t);
      sideSel.append(el('option', { value: t.id }, t.name));
      sideSel.hidden = false; sideSel.value = t.id;
      side.querySelector('.pe-side-hint').textContent = '페이지를 끌어서 원하는 자리에 놓거나 ＋로 추가';
      await showTab();
    } catch (e) { if (e.message !== 'CANCELLED') toast('PDF를 열지 못했어요: ' + e.message); }
    finally { b.close(); }
  }
  function insertAll(key, at) {
    const n = srcDocs[key].numPages, add = Array.from({ length: n }, (_, i) => ({ key: uid(), src: key, index: i, rot: 0 }));
    items.splice(at, 0, ...add);
    const ref = grid.children[at] || null;
    for (const it of add) grid.insertBefore(card(it), ref);
    relabel(); refreshSel(); dirty = true;
    toast(`${n}쪽을 ${at + 1}번째 자리부터 넣었어요`);
  }
  function insertFrom(key, index, at) {
    const it = { key: uid(), src: key, index, rot: 0 };
    items.splice(at, 0, it);
    grid.insertBefore(card(it), grid.children[at] || null);
    relabel(); refreshSel(); dirty = true;
  }
  function annotsFor(list) {
    return list.map((it) => {
      const src = it.src === 'base' ? S.annots[it.index] : it.src === 'blank' ? [] : mergedAnnots[it.src]?.[it.index];
      return JSON.parse(JSON.stringify(src || []));
    });
  }
  async function extract() {
    if (!need()) return;
    const list = selected();
    const b = busy('추출하는 중…');
    try {
      const part = await pagesPdf(list);
      const bytes = await buildPdf({ base: part, annots: annotsFor(list), images: S.images });
      b.close();
      await hooks.exportBytes(bytes, `${(S.fileName || 'document').replace(/\.pdf$/i, '')}_추출.pdf`);
    } catch (e) { toast('추출 실패: ' + e.message); }
    finally { b.close(); }
  }

  async function close(apply) {
    if (!apply && dirty && !(await confirmDialog('변경사항을 버리고 닫을까요?', '버리기', true))) return;
    if (apply && dirty) {
      const b = busy('페이지 적용 중…');
      try {
        const forms = await hooks.collectForms();
        const base0 = forms.length ? await buildPdf({ base: S.baseBytes, annots: [], forms }) : S.baseBytes;
        const newBase = await applyPageEdits(base0, items, merged);
        await hooks.commitBase(newBase, annotsFor(items), items);
      } catch (e) { b.close(); toast('적용 실패: ' + e.message); console.error(e); return; }
      b.close();
    }
    document.removeEventListener('dragleave', onLeave);
    document.removeEventListener('dragover', onOver, true);
    bus?.removeEventListener('message', onAsk);
    io.disconnect(); sideIo.disconnect(); sideSortable?.destroy();
    sortable?.destroy();
    for (const [k, d] of Object.entries(srcDocs)) if (k !== 'base') d.destroy();
    root.remove();
    document.body.classList.remove('pe-open');
    open = false;
  }

  renderGrid();
  const sortable = window.Sortable?.create(grid, {
    ...dragOpts,
    group: { name: 'pe', pull: false, put: true },
    animation: 150, delay: 180, delayOnTouchOnly: true, ghostClass: 'pe-ghost', chosenClass: 'pe-chosen',
    onAdd: (ev) => {
      // a page dropped in from another tab: swap the dragged copy for a real card at that spot
      const src = ev.item.dataset.src, index = +ev.item.dataset.index, at = ev.newIndex;
      // put the original card back in the side list (the copy Sortable left there has no picture or buttons)
      if (ev.clone?.parentNode) ev.clone.replaceWith(ev.item); else ev.item.remove();
      if (leftWindow) return; // let go outside this window
      if (src && ev.item.dataset.all) insertAll(src, at);
      else if (src) { insertFrom(src, index, at); toast(`${at + 1}번째 자리에 넣었어요`); }
    },
    onEnd: (ev) => {
      dragging = false;
      if (ev.from !== grid || ev.oldIndex === ev.newIndex) return;
      if (leftWindow) { // dragged out to another window: this document keeps its order
        ev.item.remove();
        grid.insertBefore(ev.item, grid.children[ev.oldIndex] || null);
        return;
      }
      const [m] = items.splice(ev.oldIndex, 1);
      items.splice(ev.newIndex, 0, m);
      relabel(); dirty = true;
    },
  });
  if (others.length) showTab();
  if (mergeNow) addPdf();
  void modal; void emit;
}
