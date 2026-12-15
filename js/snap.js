// Pen stroke auto-correction: straight line, ellipse, arrow. All coordinates are PDF points ([[x,y],...]).
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
const pathLen = (p) => { let l = 0; for (let i = 1; i < p.length; i++) l += dist(p[i - 1], p[i]); return l; };
const distToLine = (q, a, b) => Math.abs((b[0] - a[0]) * (a[1] - q[1]) - (a[0] - q[0]) * (b[1] - a[1])) / (dist(a, b) || 1);
function maxDev(p, a, b) {
  const d = dist(a, b) || 1;
  let m = 0;
  for (const q of p) m = Math.max(m, Math.abs((b[0] - a[0]) * (a[1] - q[1]) - (a[0] - q[0]) * (b[1] - a[1])) / d);
  return m;
}
function isStraight(p, minLen) {
  if (p.length < 2) return false;
  const a = p[0], b = p[p.length - 1], D = dist(a, b);
  return D >= minLen && D / pathLen(p) >= 0.9 && maxDev(p, a, b) <= Math.max(2.5, 0.05 * D);
}
/** snap nearly horizontal / vertical lines to the axis */
function axisSnap(a, b) {
  const dx = Math.abs(b[0] - a[0]), dy = Math.abs(b[1] - a[1]), t = Math.tan((7 * Math.PI) / 180);
  if (dy <= dx * t) { const y = (a[1] + b[1]) / 2; return [[a[0], y], [b[0], y]]; }
  if (dx <= dy * t) { const x = (a[0] + b[0]) / 2; return [[x, a[1]], [x, b[1]]]; }
  return [a, b];
}

export function recognize(p) {
  if (p.length < 2) return null;
  // --- wavy line (물결): goes one way while swinging evenly to both sides ---
  const wave = waveFrom(p);
  if (wave) return wave;
  // --- line ---
  if (isStraight(p, 28)) { const [a, b] = axisSnap(p[0], p[p.length - 1]); return { kind: 'line', a, b }; }
  // --- arrow in one stroke: straight shaft, then the pen comes back to draw the head ---
  let tip = 0, far = 0;
  for (const q of p) far = Math.max(far, dist(p[0], q));
  // the pen may pass the tip again while drawing the head: take the first time it gets there
  tip = p.findIndex((q) => dist(p[0], q) >= far - Math.max(1, 0.02 * far));
  if (tip < p.length - 1 && far >= 24) {
    const shaft = p.slice(0, tip + 1), rest = p.slice(tip);
    const rl = pathLen(rest);
    if (isStraight(shaft, 24) && rl >= Math.max(6, 0.15 * far) && rl <= 1.2 * far
      && rest.every((q) => dist(q, p[tip]) <= Math.max(10, 0.45 * far))
      && maxDev(rest, p[0], p[tip]) >= Math.max(3, 0.06 * far)) {
      const [a, b] = axisSnap(p[0], p[tip]);
      return { kind: 'arrow', a, b };
    }
  }
  // --- check mark (✓): short stroke down, sharp turn at the bottom, longer stroke up ---
  const chk = checkFrom(p);
  if (chk) return chk;
  // --- rectangle: closed stroke with four clear corners (each turning ~90°), so a quickly drawn box with
  //     slightly rounded or uneven corners still counts; a round shape has no corners and stays an ellipse ---
  const box = rectFromCorners(p);
  if (box === false) return null; // four corners but not a level box (diamond, tilted): leave it hand-drawn
  if (box) return box;
  // --- ellipse ---
  const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
  const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
  const w = x2 - x1, h = y2 - y1, big = Math.max(w, h);
  if (big >= 20 && Math.min(w, h) >= 6 && dist(p[0], p[p.length - 1]) <= 0.35 * big && pathLen(p) >= 1.8 * big) {
    const cx = (x1 + x2) / 2, cy = (y1 + y2) / 2, rx = w / 2, ry = h / 2;
    let dev = 0; const sect = new Set();
    for (const q of p) {
      const nx = (q[0] - cx) / rx, ny = (q[1] - cy) / ry;
      dev += Math.abs(Math.hypot(nx, ny) - 1);
      sect.add(Math.floor(((Math.atan2(ny, nx) + Math.PI) / (2 * Math.PI)) * 12) % 12);
    }
    if (dev / p.length < 0.2 && sect.size >= 11) return { kind: 'ellipse', cx, cy, rx, ry };
  }
  return null;
}

function checkFrom(p) {
  const n = p.length - 1;
  if (n < 4 || pathLen(p) < 16) return null;
  let k = 0, best = -1;
  for (let i = 1; i < n; i++) { const d = distToLine(p[i], p[0], p[n]); if (d > best) { best = d; k = i; } }
  const A = p[0], V = p[k], B = p[n];
  const l1 = dist(A, V), l2 = dist(V, B);
  if (l1 < 5 || l2 < 10 || l1 > l2 * 0.9 || l1 < l2 * 0.15) return null;   // first arm the shorter one
  if (!(V[1] < A[1] && V[1] < B[1] + 2)) return null;                       // turn at the bottom (PDF y grows up)
  const legOk = (q, a, b) => { const D = dist(a, b); return D / pathLen(q) >= 0.85 && maxDev(q, a, b) <= Math.max(2.5, 0.12 * D); };
  if (!legOk(p.slice(0, k + 1), A, V) || !legOk(p.slice(k), V, B)) return null;
  const ang = Math.acos(((A[0] - V[0]) * (B[0] - V[0]) + (A[1] - V[1]) * (B[1] - V[1])) / (l1 * l2)) * 180 / Math.PI;
  if (ang < 35 || ang > 130) return null;
  return { kind: 'check', pts: [A, V, B] };
}

function waveFrom(p) {
  const A0 = p[0], B0 = p[p.length - 1], L = dist(A0, B0);
  if (L < 30 || p.length < 12) return null;
  const ux = (B0[0] - A0[0]) / L, uy = (B0[1] - A0[1]) / L;
  if (Math.abs(ux) < 0.82) return null;                // only roughly horizontal waves (a vertical squiggle stays hand-drawn)
  const ts = [], ns = [];
  let back = 0, runMax = -Infinity;
  for (const q of p) {
    const dx = q[0] - A0[0], dy = q[1] - A0[1], t = dx * ux + dy * uy;
    if (t < runMax) back = Math.max(back, runMax - t); else runMax = t;
    ts.push(t); ns.push(dx * -uy + dy * ux);
  }
  if (back > 0.1 * L) return null;                     // it goes back on itself: not a wave
  const span = Math.max(...ns) - Math.min(...ns);
  if (span < 3 || span > 0.45 * L) return null;
  // turning points with hysteresis, so pen jitter doesn't count as a swing
  const thr = 0.3 * span, ext = [];
  let dir = 0, lo = 0, hi = 0;
  for (let i = 1; i < ns.length; i++) {
    if (ns[i] > ns[hi]) hi = i;
    if (ns[i] < ns[lo]) lo = i;
    if (dir >= 0 && ns[hi] - ns[i] > thr) { ext.push(hi); dir = -1; lo = i; }
    else if (dir <= 0 && ns[i] - ns[lo] > thr) { ext.push(lo); dir = 1; hi = i; }
  }
  // the last swing has no turn after it: count it if it went far enough
  if (dir > 0 && ns[hi] - ns[ext[ext.length - 1]] > thr) ext.push(hi);
  else if (dir < 0 && ns[ext[ext.length - 1]] - ns[lo] > thr) ext.push(lo);
  if (ext.length < 3) return null;                     // at least one and a half swings
  const gaps = ext.slice(1).map((e, i) => ts[e] - ts[ext[i]]);
  const mg = gaps.reduce((s, g) => s + g, 0) / gaps.length;
  if (mg <= 0 || Math.sqrt(gaps.reduce((s, g) => s + (g - mg) ** 2, 0) / gaps.length) / mg > 0.6) return null;
  const amps = ext.slice(1).map((e, i) => Math.abs(ns[e] - ns[ext[i]]) / 2).sort((a, b) => a - b);
  const amp = amps[amps.length >> 1];
  if (2 * amp < 0.2 * mg) return null;               // long lazy swell: a wobbly straight line, not a wave
  const mid = ext.reduce((s, e) => s + ns[e], 0) / ext.length;
  const sign = ns[ext[0]] > mid ? 1 : -1;
  // a level baseline for near-horizontal / vertical waves
  const [a, b] = axisSnap([A0[0] + -uy * mid, A0[1] + ux * mid], [B0[0] + -uy * mid, B0[1] + ux * mid]);
  const Lb = dist(a, b), vx = (b[0] - a[0]) / Lb, vy = (b[1] - a[1]) / Lb;
  const halves = Math.max(3, Math.round(Lb / mg)), per = (2 * Lb) / halves;
  const n = halves * 8, pts = [];
  for (let i = 0; i <= n; i++) {
    const t = (Lb * i) / n, o = sign * amp * Math.sin((2 * Math.PI * t) / per);
    pts.push([a[0] + vx * t - vy * o, a[1] + vy * t + vx * o]);
  }
  return { kind: 'wave', pts };
}

export function ellipsePoints({ cx, cy, rx, ry }, n = 48) {
  const out = [];
  for (let i = 0; i <= n; i++) { const t = (i / n) * 2 * Math.PI; out.push([cx + rx * Math.cos(t), cy + ry * Math.sin(t)]); }
  return out;
}

/** a small stroke drawn right at one end of a line just drawn → which end gets the arrow head ('a' | 'b' | null) */
export function headAt(p, line) {
  const len = dist(line.a, line.b);
  const r = Math.max(8, Math.min(0.35 * len, 30));
  if (pathLen(p) > Math.max(0.6 * len, 14)) return null;
  for (const k of ['b', 'a']) if (p.every((q) => dist(q, line[k]) <= r)) return k;
  return null;
}

/**
 * Hand-shake smoothing for a pen stroke (screen px). Looks at both sides of every point, so the line doesn't lag
 * behind the pen, and it never smooths across a sharp corner, so small handwriting keeps its shape.
 */
export function stabilize(pts, sigma) {
  if (!sigma || pts.length < 4) return pts;
  // 1) resample at 1px steps
  const P = [pts[0]];
  let carry = 0;
  for (let i = 1; i < pts.length; i++) {
    const a = pts[i - 1], b = pts[i], d = dist(a, b);
    if (!d) continue;
    let t = 1 - carry;
    for (; t <= d; t += 1) P.push([a[0] + ((b[0] - a[0]) * t) / d, a[1] + ((b[1] - a[1]) * t) / d]);
    carry = d - (t - 1);
  }
  const n = P.length;
  if (n < 6) return pts;
  // 2) corners: direction change over ±W px
  const W = 6, turn = new Float32Array(n);
  for (let i = W; i < n - W; i++) {
    const ax = P[i][0] - P[i - W][0], ay = P[i][1] - P[i - W][1], bx = P[i + W][0] - P[i][0], by = P[i + W][1] - P[i][1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    if (la > 1 && lb > 1) turn[i] = Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb))));
  }
  const cuts = [0];
  for (let i = W; i < n - W; i++) {
    if (turn[i] < 1.2) continue; // ~70°
    let peak = true;
    for (let j = i - W; j <= i + W; j++) if (turn[j] > turn[i] || (turn[j] === turn[i] && j < i)) { peak = false; break; }
    if (peak) cuts.push(i);
  }
  cuts.push(n - 1);
  // 3) gaussian average inside each piece; the ends of a piece stay where they are
  const out = [];
  for (let c = 0; c < cuts.length - 1; c++) {
    const s = cuts[c], e = cuts[c + 1];
    for (let i = s; i <= e; i++) {
      if (i === s && c > 0) continue; // shared corner point already added
      const sg = Math.min(sigma, Math.min(i - s, e - i) / 1.3);
      if (sg < 0.4) { out.push(P[i]); continue; }
      const r = Math.ceil(sg * 2.5);
      let x = 0, y = 0, w = 0;
      for (let j = Math.max(s, i - r); j <= Math.min(e, i + r); j++) {
        const k = Math.exp(-((j - i) * (j - i)) / (2 * sg * sg));
        x += P[j][0] * k; y += P[j][1] * k; w += k;
      }
      out.push([x / w, y / w]);
    }
  }
  // 4) thin out to ~2px, always keeping corners and ends
  const keep = new Set(cuts), res = [];
  let idx = 0;
  for (let c = 0; c < cuts.length - 1; c++) for (let i = cuts[c] + (c ? 1 : 0); i <= cuts[c + 1]; i++, idx++) if (keep.has(i) || i % 2 === 0) res.push(out[idx]);
  return res;
}

/** closed stroke → 4 corner peaks in turning angle → axis-aligned box (null if it isn't box-like) */
function rectFromCorners(p) {
  // the pen often runs a bit past the start when closing: cut that overlap
  const half = Math.floor(p.length / 2);
  let k = p.length - 1, kd = dist(p[0], p[k]);
  for (let i = half; i < p.length; i++) { const d = dist(p[0], p[i]); if (d < kd) { kd = d; k = i; } }
  p = p.slice(0, k + 1);
  const L = pathLen(p);
  const xs = p.map((q) => q[0]), ys = p.map((q) => q[1]);
  const x1 = Math.min(...xs), x2 = Math.max(...xs), y1 = Math.min(...ys), y2 = Math.max(...ys);
  const w = x2 - x1, h = y2 - y1;
  if (Math.max(w, h) < 20 || Math.min(w, h) < 8 || dist(p[0], p[p.length - 1]) > 0.3 * Math.max(w, h)) return null;
  if (L < 0.8 * 2 * (w + h) || L > 1.4 * 2 * (w + h)) return null;
  // resample the closed loop into N even steps
  const N = 96, step = L / N, R = [p[0]];
  let acc = 0;
  for (let i = 1; i < p.length && R.length < N; i++) {
    let a = p[i - 1];
    const b = p[i];
    let d = dist(a, b);
    while (acc + d >= step && R.length < N) {
      const t = (step - acc) / d;
      a = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t];
      R.push(a); d = dist(a, b); acc = 0;
    }
    acc += d;
  }
  // window scales with the short side so the two corners of a flat box don't blur into one
  const n = R.length, W = Math.max(2, Math.min(6, Math.round(Math.min(w, h) / step / 3))), at = (i) => R[((i % n) + n) % n];
  const turn = [], sign = [];
  for (let i = 0; i < n; i++) {
    const a = at(i - W), b = at(i), c = at(i + W);
    const ax = b[0] - a[0], ay = b[1] - a[1], bx = c[0] - b[0], by = c[1] - b[1];
    const la = Math.hypot(ax, ay), lb = Math.hypot(bx, by);
    turn.push(la && lb ? Math.acos(Math.max(-1, Math.min(1, (ax * bx + ay * by) / (la * lb)))) : 0);
    sign.push(Math.sign(ax * by - ay * bx));
  }
  // corner = local max of turning above ~45°, at least 1/12 of the loop apart
  const peaks = [];
  for (let i = 0; i < n; i++) {
    if (turn[i] < 0.8) continue;
    let top = true;
    for (let k = -W; k <= W; k++) if (k && (turn[(i + k + n) % n] > turn[i] || (turn[(i + k + n) % n] === turn[i] && k < 0))) { top = false; break; }
    if (top) peaks.push(i);
  }
  if (peaks.length !== 4 || new Set(peaks.map((i) => sign[i])).size !== 1) return null;
  // a level box passes close by all four of its bounding-box corners (a rounded corner by ~0.4·radius);
  // a diamond or tilted box leaves at least one of them far away
  const lim = 0.15 * Math.min(w, h) + 4;
  const level = [[x1, y1], [x2, y1], [x2, y2], [x1, y2]].every((c) => R.some((q) => dist(q, c) <= lim));
  // the 4 sides between corners must be fairly straight
  for (let k = 0; k < 4; k++) {
    const s0 = peaks[k], s1 = peaks[(k + 1) % 4];
    const side = [];
    for (let i = s0; i !== s1; i = (i + 1) % n) side.push(R[i]);
    side.push(R[s1]);
    const D = dist(R[s0], R[s1]);
    if (D < 6 || maxDev(side, R[s0], R[s1]) > Math.max(4, 0.2 * D)) return null;
  }
  // the corners should sit near the box corners (rules out diamonds and tilted boxes)
  if (!level) return false;
  return { kind: 'rect', x1, y1, x2, y2 };
}

/**
 * "자연스럽게" auto-correction: keep the hand-drawn stroke but pull it most of the way onto the recognised shape,
 * smooth the wobble away and join the ends — like a careful pencil drawing instead of a perfect geometric figure.
 * p = the raw stroke (PDF points), sh = recognize(p) result (line / ellipse / rect). Returns ink points or null.
 */
export function naturalShape(p, sh, pull = 0.7) {
  let closed = sh.kind === 'ellipse' || sh.kind === 'rect';
  let ideal;
  if (sh.kind === 'line') {
    const { a, b } = sh, vx = b[0] - a[0], vy = b[1] - a[1], L2 = vx * vx + vy * vy || 1;
    ideal = (q) => { const t = Math.max(0, Math.min(1, ((q[0] - a[0]) * vx + (q[1] - a[1]) * vy) / L2)); return [a[0] + vx * t, a[1] + vy * t]; };
  } else if (sh.kind === 'ellipse') {
    const { cx, cy, rx, ry } = sh;
    ideal = (q) => { const t = Math.atan2((q[1] - cy) / ry, (q[0] - cx) / rx); return [cx + rx * Math.cos(t), cy + ry * Math.sin(t)]; };
  } else if (sh.kind === 'rect') {
    const { x1, y1, x2, y2 } = sh;
    ideal = (q) => {
      const x = Math.max(x1, Math.min(x2, q[0])), y = Math.max(y1, Math.min(y2, q[1]));
      const c = [[x1, y, Math.abs(q[0] - x1)], [x2, y, Math.abs(q[0] - x2)], [x, y1, Math.abs(q[1] - y1)], [x, y2, Math.abs(q[1] - y2)]];
      c.sort((m, n) => m[2] - n[2]);
      return [c[0][0], c[0][1]];
    };
  } else return null;
  // closed: the pen usually runs past the start — cut there
  if (closed) {
    let k = p.length - 1, kd = dist(p[0], p[k]);
    for (let i = Math.floor(p.length / 2); i < p.length; i++) { const d = dist(p[0], p[i]); if (d < kd) { kd = d; k = i; } }
    p = p.slice(0, k + 1);
  }
  // resample at even steps (fine enough for a small circle around one number)
  const L = pathLen(p), N = Math.max(48, Math.min(200, Math.round(L / 1.5))), step = L / N, R = [p[0]];
  let acc = 0;
  for (let i = 1; i < p.length; i++) {
    let a = p[i - 1]; const b = p[i]; let d = dist(a, b);
    while (acc + d >= step && R.length < N) { const t = (step - acc) / d; a = [a[0] + (b[0] - a[0]) * t, a[1] + (b[1] - a[1]) * t]; R.push(a); d = dist(a, b); acc = 0; }
    acc += d;
  }
  if (!closed) R.push(p[p.length - 1]);
  const n = R.length;
  // each point = its spot on the shape + what is left of the hand-drawn offset (pulled in harder near the ends,
  // so a loop closes and a line ends on its snapped endpoints). Only the offset gets smoothed, never the shape
  // itself, so the result keeps the size that was drawn instead of shrinking toward the middle.
  const G = R.map(ideal);
  const off = R.map((q, i) => {
    const e = Math.min(i, n - 1 - i) / n, f = closed || e >= 0.12 ? pull : pull + (1 - pull) * (1 - e / 0.12);
    return [(q[0] - G[i][0]) * (1 - f), (q[1] - G[i][1]) * (1 - f)];
  });
  if (closed) { // let the offset fade to zero where the ends meet, so the loop closes without a step
    const k = Math.max(2, Math.round(n * 0.1));
    for (let i = 0; i < k; i++) { const w = i / k; off[i] = [off[i][0] * w, off[i][1] * w]; off[n - 1 - i] = [off[n - 1 - i][0] * w, off[n - 1 - i][1] * w]; }
  }
  const sg = Math.max(2, n / 24), r = Math.ceil(sg * 2.5), S = [];
  for (let i = 0; i < n; i++) {
    let x = 0, y = 0, w = 0;
    for (let j = -r; j <= r; j++) {
      let k = i + j;
      if (closed) k = ((k % n) + n) % n; else if (k < 0 || k >= n) continue;
      const wt = Math.exp(-(j * j) / (2 * sg * sg));
      x += off[k][0] * wt; y += off[k][1] * wt; w += wt;
    }
    S.push(!closed && (i === 0 || i === n - 1) ? G[i] : [G[i][0] + x / w, G[i][1] + y / w]);
  }
  if (closed) {
    // close the loop with a short pencil-like overlap past the start
    const over = Math.max(2, Math.round(n * 0.04));
    for (let i = 0; i <= over; i++) S.push(S[i]);
  }
  return S;
}
