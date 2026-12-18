// 글자 수정 (real edit): rewrite the page's own content stream like a desktop PDF editor.
//  1. find the text-showing operators that drew the clicked words and blank them (their advance is kept, so the
//     rest of the line doesn't move),
//  2. draw the new words at the same spot with the same font, size, colour, spacing and render mode,
//  3. characters the original (usually subset) font doesn't have are drawn with the app's font.
// Anything unusual (text inside form XObjects, Type3 / vertical fonts, unknown encodings) throws, and the caller
// falls back to the cover-box edit.
import { loadFontBytes, subsetFont } from './pdfio.js';

const L = () => window.PDFLib;
const latin1 = (u8) => { let s = ''; for (let i = 0; i < u8.length; i += 8192) s += String.fromCharCode.apply(null, u8.subarray(i, i + 8192)); return s; };
const bytesOf = (s) => { const u = new Uint8Array(s.length); for (let i = 0; i < s.length; i++) u[i] = s.charCodeAt(i) & 255; return u; };
const fmt = (n) => (Math.abs(n) < 1e-9 ? '0' : (+n.toFixed(4)).toString());

// ---------------- content stream tokenizer ----------------
const WS = /[\0\t\n\f\r ]/, DELIM = /[()<>[\]{}/%]/;
function tokenize(s) {
  const ops = []; // { op, args: [token], start, end }
  let args = [], argStart = -1, i = 0;
  const n = s.length;
  const push = (t, st) => { if (argStart < 0) argStart = st; args.push(t); };
  const readArray = () => { // returns array token; i at '['
    const items = []; i++;
    for (;;) {
      skipWs();
      if (i >= n) break;
      if (s[i] === ']') { i++; break; }
      items.push(readValue());
    }
    return { t: 'arr', v: items };
  };
  const skipWs = () => {
    while (i < n) {
      if (WS.test(s[i])) i++;
      else if (s[i] === '%') { while (i < n && s[i] !== '\n' && s[i] !== '\r') i++; }
      else break;
    }
  };
  const readValue = () => {
    const c = s[i];
    if (c === '(') {
      let depth = 1, out = ''; i++;
      while (i < n && depth) {
        const ch = s[i];
        if (ch === '\\') {
          const e = s[i + 1]; i += 2;
          const map = { n: '\n', r: '\r', t: '\t', b: '\b', f: '\f', '(': '(', ')': ')', '\\': '\\' };
          if (e in map) out += map[e];
          else if (/[0-7]/.test(e)) { let o = e; while (o.length < 3 && /[0-7]/.test(s[i])) o += s[i++]; out += String.fromCharCode(parseInt(o, 8) & 255); }
          else if (e === '\r') { if (s[i] === '\n') i++; }
          else if (e === '\n') { /* line continuation */ }
          else out += e;
          continue;
        }
        if (ch === '(') depth++;
        else if (ch === ')') { depth--; if (!depth) { i++; break; } }
        out += ch; i++;
      }
      return { t: 'str', v: out };
    }
    if (c === '<' && s[i + 1] === '<') { // dictionary (inline-image params or marked content props)
      let depth = 0; const st = i;
      while (i < n) {
        if (s[i] === '<' && s[i + 1] === '<') { depth++; i += 2; }
        else if (s[i] === '>' && s[i + 1] === '>') { depth--; i += 2; if (!depth) break; }
        else if (s[i] === '(') readValue();
        else i++;
      }
      return { t: 'dict', v: s.slice(st, i) };
    }
    if (c === '<') {
      const e = s.indexOf('>', i); const hex = s.slice(i + 1, e).replace(/\s+/g, ''); i = e + 1;
      let out = ''; const h = hex.length % 2 ? hex + '0' : hex;
      for (let k = 0; k < h.length; k += 2) out += String.fromCharCode(parseInt(h.substr(k, 2), 16));
      return { t: 'str', v: out };
    }
    if (c === '[') return readArray();
    if (c === '/') { const st = i++; while (i < n && !WS.test(s[i]) && !DELIM.test(s[i])) i++; return { t: 'name', v: s.slice(st + 1, i) }; }
    const st = i;
    while (i < n && !WS.test(s[i]) && !DELIM.test(s[i])) i++;
    if (i === st) { i++; return { t: 'junk', v: s[st] }; }
    const w = s.slice(st, i);
    if (/^[+-]?(\d+\.?\d*|\.\d+)$/.test(w)) return { t: 'num', v: parseFloat(w) };
    return { t: 'op', v: w };
  };
  while (i < n) {
    skipWs();
    if (i >= n) break;
    const st = i;
    const v = readValue();
    if (v.t === 'op') {
      ops.push({ op: v.v, args, start: argStart < 0 ? st : argStart, end: i });
      if (v.v === 'ID') { // inline image data: skip to EI
        const m = /\sEI(?=[\s\0]|$)/g; m.lastIndex = i; const r = m.exec(s);
        i = r ? r.index + 3 : n;
        ops[ops.length - 1].end = i;
      }
      args = []; argStart = -1;
    } else push(v, st);
  }
  return ops;
}

// ---------------- fonts ----------------
const N = (x) => L().PDFName.of(x);
function lookup(ctx, v) { return v instanceof L().PDFRef ? ctx.lookup(v) : v; }
function numOf(ctx, v) { v = lookup(ctx, v); return v instanceof L().PDFNumber ? v.asNumber() : null; }
function streamText(ctx, ref) {
  const st = lookup(ctx, ref);
  if (!st) return '';
  const { PDFRawStream, decodePDFRawStream } = L();
  if (st instanceof PDFRawStream) return latin1(decodePDFRawStream(st).decode());
  if (st.getContents) return latin1(st.getContents());
  return '';
}
function parseCMap(txt) { // code(string of bytes) -> unicode string
  const map = new Map();
  const hex = (h) => { let s = ''; for (let k = 0; k < h.length; k += 2) s += String.fromCharCode(parseInt(h.substr(k, 2), 16)); return s; };
  const uni = (h) => { let s = ''; for (let k = 0; k + 3 < h.length + 1; k += 4) s += String.fromCharCode(parseInt(h.substr(k, 4), 16)); return s; };
  for (const blk of txt.matchAll(/beginbfchar([\s\S]*?)endbfchar/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]*)>/g)) map.set(hex(m[1]), uni(m[2]));
  }
  for (const blk of txt.matchAll(/beginbfrange([\s\S]*?)endbfrange/g)) {
    for (const m of blk[1].matchAll(/<([0-9a-fA-F]+)>\s*<([0-9a-fA-F]+)>\s*(<([0-9a-fA-F]*)>|\[([^\]]*)\])/g)) {
      const a = parseInt(m[1], 16), b = parseInt(m[2], 16), len = m[1].length;
      const code = (c) => hex(c.toString(16).padStart(len, '0'));
      if (m[4] !== undefined) {
        const base = m[4], last = parseInt(base.slice(-4) || '0', 16);
        for (let c = a; c <= b && c - a < 65536; c++) map.set(code(c), uni(base.slice(0, -4)) + String.fromCharCode(last + (c - a)));
      } else {
        const arr = [...m[5].matchAll(/<([0-9a-fA-F]*)>/g)].map((x) => x[1]);
        for (let c = a; c <= b; c++) if (arr[c - a] !== undefined) map.set(code(c), uni(arr[c - a]));
      }
    }
  }
  return map;
}
const WIN = { 0x20ac: 128, 0x201a: 130, 0x192: 131, 0x201e: 132, 0x2026: 133, 0x2020: 134, 0x2021: 135, 0x2c6: 136, 0x2030: 137, 0x160: 138, 0x2039: 139, 0x152: 140, 0x17d: 142, 0x2018: 145, 0x2019: 146, 0x201c: 147, 0x201d: 148, 0x2022: 149, 0x2013: 150, 0x2014: 151, 0x2dc: 152, 0x2122: 153, 0x161: 154, 0x203a: 155, 0x153: 156, 0x17e: 158, 0x178: 159 };

/** what we need to know about a font to measure its strings and write new ones */
async function fontInfo(doc, fontDict) {
  const ctx = doc.context, { PDFArray, PDFDict } = L();
  const sub = lookup(ctx, fontDict.get(N('Subtype')))?.asString?.() || '';
  const info = { dict: fontDict, type: sub, cid: sub === '/Type0', widthOf: null, encode: null, toUni: new Map(), added: new Map() };
  const tu = fontDict.get(N('ToUnicode'));
  if (tu) try { info.toUni = parseCMap(streamText(ctx, tu)); } catch {}
  if (sub === '/Type3') throw new Error('type3');
  let fontProgram = null, desc = null;
  if (info.cid) {
    const enc = lookup(ctx, fontDict.get(N('Encoding')))?.asString?.() || '';
    if (/-V$/.test(enc)) throw new Error('vertical');
    if (!/^\/(Identity-H|UniKS-UCS2-H|UniGB-UCS2-H|UniCNS-UCS2-H|UniJIS-UCS2-H|UniKS-UTF16-H|UniGB-UTF16-H|UniCNS-UTF16-H|UniJIS-UTF16-H)$/.test(enc)) throw new Error('encoding ' + enc);
    info.identity = enc === '/Identity-H';
    const dfs = lookup(ctx, fontDict.get(N('DescendantFonts')));
    const df = lookup(ctx, dfs instanceof PDFArray ? dfs.get(0) : null);
    if (!(df instanceof PDFDict)) throw new Error('no descendant');
    info.df = df;
    const dw = numOf(ctx, df.get(N('DW'))) ?? 1000;
    const w = new Map();
    const W = lookup(ctx, df.get(N('W')));
    if (W instanceof PDFArray) {
      const a = W.asArray().map((x) => lookup(ctx, x));
      for (let k = 0; k < a.length;) {
        const c0 = numOf(ctx, a[k]);
        if (a[k + 1] instanceof PDFArray) { a[k + 1].asArray().forEach((x, j) => w.set(c0 + j, numOf(ctx, x))); k += 2; }
        else { const c1 = numOf(ctx, a[k + 1]), ww = numOf(ctx, a[k + 2]); for (let c = c0; c <= c1; c++) w.set(c, ww); k += 3; }
      }
    }
    info.widths = w;
    info.widthOf = (code) => { const c = (code.charCodeAt(0) << 8) | code.charCodeAt(1); return (w.get(c) ?? dw) / 1000; };
    info.codes = (str) => { const out = []; for (let k = 0; k + 1 < str.length; k += 2) out.push(str.substr(k, 2)); return out; };
    desc = lookup(ctx, df.get(N('FontDescriptor')));
    fontProgram = desc?.get(N('FontFile2')) || desc?.get(N('FontFile3')) || desc?.get(N('FontFile'));
    const c2g = lookup(ctx, df.get(N('CIDToGIDMap')));
    info.cidToGidIdentity = !c2g || c2g?.asString?.() === '/Identity';
  } else {
    const first = numOf(ctx, fontDict.get(N('FirstChar'))) ?? 0;
    const Wd = lookup(ctx, fontDict.get(N('Widths')));
    desc = lookup(ctx, fontDict.get(N('FontDescriptor')));
    const missing = numOf(ctx, desc?.get?.(N('MissingWidth'))) ?? 0;
    if (!(Wd instanceof PDFArray)) throw new Error('no widths');
    const ws = Wd.asArray().map((x) => numOf(ctx, x) ?? 0);
    info.widthOf = (code) => { const c = code.charCodeAt(0); const v = ws[c - first]; return (v ?? missing) / 1000; };
    info.codes = (str) => str.split('');
    info.simpleWidths = { first, ws };
    const enc = lookup(ctx, fontDict.get(N('Encoding')));
    const encName = enc?.asString?.() || (enc instanceof PDFDict && !enc.get(N('Differences')) ? lookup(ctx, enc.get(N('BaseEncoding')))?.asString?.() : '') || '';
    info.winAnsi = encName === '/WinAnsiEncoding' || (!enc && sub === '/TrueType' && !info.toUni.size);
    fontProgram = desc?.get?.(N('FontFile2')) || desc?.get?.(N('FontFile3')) || desc?.get?.(N('FontFile'));
  }
  // unicode -> code, from ToUnicode (only characters this document already used)
  info.fromUni = new Map();
  for (const [code, u] of info.toUni) if (u && !info.fromUni.has(u)) info.fromUni.set(u, code);
  if (fontProgram) {
    try {
      const bytes = bytesOf(streamText(ctx, fontProgram));
      info.fk = window.fontkit.create(bytes);
    } catch {}
  }
  const subset = /^\/?[A-Z]{6}\+/.test(lookup(ctx, fontDict.get(N('BaseFont')))?.asString?.() || '');
  /** code for one character in this font, or null if the font can't draw it */
  info.encode = (ch) => {
    if (info.fromUni.has(ch)) return info.fromUni.get(ch);
    if (info.cid) {
      if (info.identity && info.cidToGidIdentity && info.fk) {
        const g = info.fk.glyphForCodePoint(ch.codePointAt(0));
        if (g && g.id > 0 && g.path?.commands?.length !== 0) {
          const code = String.fromCharCode(g.id >> 8, g.id & 255);
          if (!info.widths.has(g.id)) info.added.set(g.id, Math.round((g.advanceWidth * 1000) / info.fk.unitsPerEm));
          info.newUni = info.newUni || new Map(); info.newUni.set(code, ch);
          return code;
        }
      }
      return null;
    }
    // simple font: only when its encoding is plain WinAnsi (a "Builtin"/custom encoding means bytes aren't letters)
    if (!info.winAnsi) return null;
    const cp = ch.codePointAt(0), c = cp < 128 ? cp : WIN[cp] ?? (cp >= 160 && cp < 256 ? cp : null);
    if (c == null) return null;
    const w = info.simpleWidths.ws[c - info.simpleWidths.first];
    if (!w) return null;
    if (subset && info.fk) { const g = info.fk.glyphForCodePoint(cp); if (!g || g.id === 0) return null; }
    return String.fromCharCode(c);
  };
  return info;
}
function hexStr(codes) { return '<' + [...codes].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('') + '>'; }

// ---------------- the edit ----------------
const mul = (a, b) => [a[0] * b[0] + a[1] * b[2], a[0] * b[1] + a[1] * b[3], a[2] * b[0] + a[3] * b[2], a[2] * b[1] + a[3] * b[3], a[4] * b[0] + a[5] * b[2] + b[4], a[4] * b[1] + a[5] * b[3] + b[5]];
const apply = (m, x, y) => [m[0] * x + m[2] * y + m[4], m[1] * x + m[3] * y + m[5]];

/**
 * @param base PDF bytes  @param pageIndex 0-based
 * @param box {x0, x1, y, fs} the clicked words in PDF user space (baseline y)
 * @param text the new words
 * @returns new PDF bytes
 */
export async function editPageText(base, pageIndex, box, text) {
  const { PDFDocument, PDFArray, PDFDict, PDFStream } = L();
  const doc = await PDFDocument.load(base, { updateMetadata: false });
  doc.registerFontkit(window.fontkit);
  const ctx = doc.context;
  const page = doc.getPage(pageIndex);
  const node = page.node;
  let res = node.Resources?.() || lookup(ctx, node.getInheritableAttribute?.(N('Resources')));
  if (!(res instanceof PDFDict)) throw new Error('no resources');
  const fontsDict = lookup(ctx, res.get(N('Font')));
  const contents = node.Contents();
  const parts = contents instanceof PDFArray ? contents.asArray() : [node.get(N('Contents'))];
  const src = parts.map((r) => streamText(ctx, r)).join('\n');
  const ops = tokenize(src);

  // run the graphics / text state machine, find the show operators inside the box
  const fontCache = new Map();
  const getFont = async (name) => {
    if (!fontCache.has(name)) {
      const fd = lookup(ctx, fontsDict?.get(N(name)));
      fontCache.set(name, fd instanceof PDFDict ? await fontInfo(doc, fd).catch((e) => ({ error: e })) : { error: new Error('no font') });
    }
    return fontCache.get(name);
  };
  let gs = { ctm: [1, 0, 0, 1, 0, 0], fill: [], stroke: [], lw: null, tc: 0, tw: 0, tz: 100, tl: 0, ts: 0, tr: 0, font: null, fs: 0 };
  const stack = [];
  let tm = [1, 0, 0, 1, 0, 0], tlm = [1, 0, 0, 1, 0, 0];
  const hits = []; // { op, adv(text-space units), state }
  let first = null;
  for (const o of ops) {
    const a = o.args.map((t) => t.v);
    switch (o.op) {
      case 'q': stack.push({ ...gs, fill: [...gs.fill], stroke: [...gs.stroke] }); break;
      case 'Q': if (stack.length) gs = stack.pop(); break;
      case 'cm': gs.ctm = mul(a.slice(0, 6), gs.ctm); break;
      case 'w': gs.lw = a[0]; break;
      case 'cs': gs.fill = [`/${a[0]} cs`]; break;
      case 'CS': gs.stroke = [`/${a[0]} CS`]; break;
      case 'g': case 'rg': case 'k': gs.fill = [o.args.map((t) => fmt(t.v)).join(' ') + ' ' + o.op]; break;
      case 'G': case 'RG': case 'K': gs.stroke = [o.args.map((t) => fmt(t.v)).join(' ') + ' ' + o.op]; break;
      case 'sc': case 'scn': gs.fill = [gs.fill.find((x) => / cs$/.test(x)) || '', o.args.map((t) => (t.t === 'name' ? '/' + t.v : fmt(t.v))).join(' ') + ' ' + o.op].filter(Boolean); break;
      case 'SC': case 'SCN': gs.stroke = [gs.stroke.find((x) => / CS$/.test(x)) || '', o.args.map((t) => (t.t === 'name' ? '/' + t.v : fmt(t.v))).join(' ') + ' ' + o.op].filter(Boolean); break;
      case 'BT': tm = [1, 0, 0, 1, 0, 0]; tlm = [1, 0, 0, 1, 0, 0]; break;
      case 'Tf': gs.font = a[0]; gs.fs = a[1]; break;
      case 'Tc': gs.tc = a[0]; break;
      case 'Tw': gs.tw = a[0]; break;
      case 'Tz': gs.tz = a[0]; break;
      case 'TL': gs.tl = a[0]; break;
      case 'Ts': gs.ts = a[0]; break;
      case 'Tr': gs.tr = a[0]; break;
      case 'Td': tlm = mul([1, 0, 0, 1, a[0], a[1]], tlm); tm = [...tlm]; break;
      case 'TD': gs.tl = -a[1]; tlm = mul([1, 0, 0, 1, a[0], a[1]], tlm); tm = [...tlm]; break;
      case 'Tm': tlm = a.slice(0, 6); tm = [...tlm]; break;
      case 'T*': tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm); tm = [...tlm]; break;
      case 'Tj': case 'TJ': case "'": case '"': {
        if (o.op === "'" || o.op === '"') {
          if (o.op === '"') { gs.tw = a[0]; gs.tc = a[1]; }
          tlm = mul([1, 0, 0, 1, 0, -gs.tl], tlm); tm = [...tlm];
        }
        const f = await getFont(gs.font);
        const th = gs.tz / 100;
        const items = o.op === 'TJ' ? a[0].map((t) => t.v) : [a[a.length - 1]];
        let adv = 0;
        const startTm = [...tm];
        const fail = !f || f.error;
        for (const it of items) {
          if (typeof it === 'number') { adv += (-it / 1000) * gs.fs * th; continue; }
          if (fail) continue;
          for (const code of f.codes(it)) {
            const w0 = f.widthOf(code);
            const space = code.length === 1 && code === ' ' ? gs.tw : 0;
            adv += (w0 * gs.fs + gs.tc + space) * th;
          }
        }
        // where this run sits on the page (baseline start and end)
        const trm = mul([1, 0, 0, 1, 0, gs.ts], mul(startTm, gs.ctm));
        const [sx, sy] = apply(trm, 0, 0), [ex, ey] = apply(mul([1, 0, 0, 1, adv, gs.ts], mul(startTm, gs.ctm)), 0, 0);
        const scaleY = Math.hypot(trm[2], trm[3]) * gs.fs;
        const mid = (sx + ex) / 2;
        const flat = Math.abs(trm[1]) < 1e-6 && Math.abs(trm[2]) < 1e-6;
        if (flat && Math.abs(sy - box.y) < box.fs * 0.35 && Math.abs(scaleY - box.fs) < box.fs * 0.3 && mid >= box.x0 - 0.5 && mid <= box.x1 + 0.5 && ex > sx) {
          if (fail) throw f?.error || new Error('font');
          hits.push({ o, adv, th, fs: gs.fs, font: gs.font, f });
          if (!first || sx < first.x) first = { x: sx, tm: startTm, gs: { ...gs, fill: [...gs.fill], stroke: [...gs.stroke], ctm: [...gs.ctm] }, f };
        }
        tm = mul([1, 0, 0, 1, adv, 0], tm);
        break;
      }
    }
  }
  if (!hits.length || !first) throw new Error('not found');

  // 1) blank the old words but keep their advance, so later text on the line stays put
  let out = '', pos = 0;
  hits.sort((a, b) => a.o.start - b.o.start);
  for (const h of hits) {
    out += src.slice(pos, h.o.start);
    const keep = h.o.op === "'" ? 'T* ' : h.o.op === '"' ? `${fmt(h.o.args[0].v)} Tw ${fmt(h.o.args[1].v)} Tc T* ` : '';
    const n = h.fs && h.th ? (-h.adv / (h.fs * h.th)) * 1000 : 0;
    out += `${keep}[${fmt(n)}] TJ`;
    pos = h.o.end;
  }
  out += src.slice(pos);

  // 2) the new words: original font where it has the glyphs, our font for the rest
  const f = first.f, g = first.gs;
  // the words may have used several fonts (PDFs made by browsers split Korean over many small fonts): try each
  const cands = [{ name: g.font, f }];
  for (const h of hits) if (!cands.some((c) => c.name === h.font)) cands.push({ name: h.font, f: h.f });
  // a subset font only holds the characters the document used: "2025" → "2026" may need a "6" it never had.
  // Before falling back to our own font, borrow the glyph from the same font elsewhere (another subset of it on
  // this page or another page), then from a font of the same kind on this page (same family / weight / serif).
  const baseOf = (fd) => (lookup(ctx, fd?.get?.(N('BaseFont')))?.asString?.() || '').replace(/^\//, '').replace(/^[A-Z]{6}\+/, '');
  // what the font really is: Hancom / browser PDFs name fonts "CIDFont+F3", so read the embedded font's own name
  const meta = (fi) => {
    const base = baseOf(fi.dict), fam = fi.fk?.familyName || base.replace(/[,-]?(Bold|Regular|Medium|Light|Italic|Black|Heavy|SemiBold|ExtraBold|Book)+$/i, '');
    const all = `${fam} ${fi.fk?.fullName || ''} ${base}`;
    let weight = fi.fk?.['OS/2']?.usWeightClass;
    if (!weight) weight = /bold|black|heavy/i.test(all) ? 700 : 400;
    const serif = !/sans|gothic|dotum|gulim|돋움|굴림|고딕/i.test(all) && /batang|myeong|myungjo|serif|times|garamond|명조|바탕|궁서/i.test(all);
    return { base, fam: fam.toLowerCase(), weight, serif, symbol: /wingding|webding|symbol|dingbat/i.test(all) };
  };
  const om = meta(f);
  const scoreOf = (fi) => {
    const m = meta(fi);
    if (m.symbol) return -1;
    if (m.base === om.base) return 0;
    const near = Math.abs(m.weight - om.weight) < 150;
    if (m.fam === om.fam && near) return 1;
    if (m.serif === om.serif && near) return 2;
    return -1;
  };
  const extras = [];
  if (fontsDict instanceof PDFDict) {
    for (const [k] of fontsDict.entries()) {
      const name = k.asString().slice(1);
      if (cands.some((c) => c.name === name)) continue;
      const fi = await getFont(name);
      if (!fi || fi.error) continue;
      const score = scoreOf(fi);
      if (score >= 0) extras.push({ name, f: fi, score });
    }
  }
  if (!extras.some((e) => e.score === 0)) {
    // the same font on other pages
    const seen = new Set();
    let wk = 1;
    for (const pg of doc.getPages()) {
      if (pg === page) continue;
      const r = pg.node.Resources?.(), fd = r && lookup(ctx, r.get(N('Font')));
      if (!(fd instanceof PDFDict)) continue;
      for (const [, v] of fd.entries()) {
        const d = lookup(ctx, v);
        if (!(d instanceof PDFDict) || baseOf(d) !== om.base || seen.has(d)) continue;
        seen.add(d);
        const fi = await fontInfo(doc, d).catch(() => null);
        if (!fi) continue;
        while (fontsDict?.get(N('WaveO' + wk))) wk++;
        const name = 'WaveO' + wk++;
        extras.push({ name, f: fi, score: 0.5, ref: v });
        if (extras.length > 40) break;
      }
    }
  }
  extras.sort((a, b) => a.score - b.score);
  cands.push(...extras);
  const segs = [];
  for (const ch of text) {
    let code = null, c = null;
    for (const cand of cands) { code = cand.f.encode(ch); if (code != null) { c = cand; break; } }
    const kind = c ? 'orig:' + c.name : 'ours';
    const last = segs[segs.length - 1];
    if (last && last.kind === kind) last.chars.push(code ?? ch); else segs.push({ kind, c, chars: [code ?? ch] });
  }
  for (const sg of segs) if (sg.c?.ref && !fontsDict.get(N(sg.c.name))) fontsDict.set(N(sg.c.name), sg.c.ref);
  let ours = null, oursName = null, oursScale = 1;
  if (segs.some((s) => s.kind === 'ours')) {
    const chars = new Set(text);
    let bytes = await loadFontBytes();
    try { bytes = await subsetFont(bytes, chars); } catch {}
    ours = await doc.embedFont(bytes, { subset: false });
    // our font's letters can stand taller than the document's: size them so the same character is the same height
    try {
      const fo = window.fontkit.create(bytes);
      const ref = [...text, ...(box.orig || '')].find((ch) => /[0-9A-Za-z가-힣]/.test(ch) && cands.some((c) => c.f.fk?.glyphForCodePoint(ch.codePointAt(0))?.id > 0));
      const rc = ref && cands.find((c) => c.f.fk?.glyphForCodePoint(ref.codePointAt(0))?.id > 0);
      if (rc) {
        const h1 = rc.f.fk.glyphForCodePoint(ref.codePointAt(0)).bbox.maxY / rc.f.fk.unitsPerEm;
        const h2 = fo.glyphForCodePoint(ref.codePointAt(0)).bbox.maxY / fo.unitsPerEm;
        if (h1 > 0 && h2 > 0) oursScale = Math.min(1.25, Math.max(0.75, h1 / h2));
      }
    } catch {}
    let k = 1; while (fontsDict?.get(N('WaveF' + k))) k++;
    oursName = 'WaveF' + k;
    let fd = fontsDict;
    if (!(fd instanceof PDFDict)) { fd = ctx.obj({}); res.set(N('Font'), fd); }
    fd.set(N(oursName), ours.ref);
  }
  // numbers in a table are right-aligned: keep the right edge where it was
  let startTm = first.tm;
  if (/^[\s\d.,()%+\-−]+$/.test(text) && /^[\s\d.,()%+\-−]+$/.test(box.orig || '')) {
    const th = g.tz / 100;
    let newAdv = 0;
    for (const s of segs) {
      if (s.c) for (const code of s.chars) newAdv += (s.c.f.widthOf(code) * g.fs + g.tc) * th;
      else newAdv += (ours.widthOfTextAtSize(s.chars.join(''), g.fs * oursScale) + g.tc * s.chars.length) * th;
    }
    const oldAdv = hits.reduce((t, h) => t + h.adv, 0);
    startTm = mul([1, 0, 0, 1, oldAdv - newAdv, 0], first.tm);
  }
  let block = `\nQ q ${g.ctm.map(fmt).join(' ')} cm`;
  if (g.fill.length) block += ' ' + g.fill.join(' ');
  if (g.stroke.length) block += ' ' + g.stroke.join(' ');
  if (g.lw != null) block += ` ${fmt(g.lw)} w`;
  block += ` BT ${fmt(g.tc)} Tc ${fmt(g.tw)} Tw ${fmt(g.tz)} Tz ${fmt(g.ts)} Ts ${g.tr} Tr ${startTm.map(fmt).join(' ')} Tm`;
  for (const s of segs) {
    if (s.c) block += ` /${s.c.name} ${fmt(g.fs)} Tf ${hexStr(s.chars.join(''))} Tj`;
    else block += ` /${oursName} ${fmt(g.fs * oursScale)} Tf ${ours.encodeText(s.chars.join('')).toString()} Tj`;
  }
  block += ' ET Q\n';
  // wrap the original content in q … Q so our block starts from the page's own default state
  const finalContent = 'q\n' + out + block;

  // 3) glyphs we used that the font's width table / ToUnicode didn't list
  for (const { f } of cands) {
  if (f.cid && f.added.size) {
    let W = lookup(ctx, f.df.get(N('W')));
    if (!(W instanceof PDFArray)) { W = ctx.obj([]); f.df.set(N('W'), W); }
    for (const [cid, w] of f.added) { W.push(ctx.obj(cid)); W.push(ctx.obj([w])); }
  }
  if (f.newUni?.size) {
    const all = new Map([...f.toUni, ...f.newUni]);
    const hex = (str) => [...str].map((c) => c.charCodeAt(0).toString(16).padStart(2, '0')).join('').toUpperCase();
    const u16 = (str) => [...str].map((c) => c.charCodeAt(0).toString(16).padStart(4, '0')).join('').toUpperCase();
    const entries = [...all].map(([c, u]) => `<${hex(c)}> <${u16(u)}>`);
    let body = '/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo << /Registry (Adobe) /Ordering (UCS) /Supplement 0 >> def\n/CMapName /Adobe-Identity-UCS def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n';
    for (let k = 0; k < entries.length; k += 100) { const ch = entries.slice(k, k + 100); body += `${ch.length} beginbfchar\n${ch.join('\n')}\nendbfchar\n`; }
    body += 'endcmap\nCMapName currentdict /CMap defineresource pop\nend\nend';
    f.dict.set(N('ToUnicode'), ctx.register(ctx.flateStream(body)));
  }
  }

  node.set(N('Contents'), ctx.register(ctx.flateStream(bytesOf(finalContent))));
  void PDFStream;
  return doc.save({ updateFieldAppearances: false });
}
