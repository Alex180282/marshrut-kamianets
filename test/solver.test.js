import { heldKarp, subsetWeights, bestSubset, solveDecomposed, solveHeuristic, planPetals, planRoute, planUniversal, kappaOf, eTheta } from '../js/solver.js';
let seed = 12345; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
function dijkstraAll(n, edges) {
  const adj = Array.from({ length: n }, () => []);
  for (const [a, b, l] of edges) { adj[a].push([b, l]); adj[b].push([a, l]); }
  const D = [];
  for (let s = 0; s < n; s++) {
    const d = new Array(n).fill(Infinity); d[s] = 0; const done = new Array(n).fill(false);
    for (;;) { let u = -1; for (let i = 0; i < n; i++) if (!done[i] && d[i] < Infinity && (u < 0 || d[i] < d[u])) u = i; if (u < 0) break; done[u] = true; for (const [v, l] of adj[u]) if (d[u] + l < d[v]) d[v] = d[u] + l; }
    D.push(d);
  }
  return D;
}
function brute(start, pts, d, w, B, closed) {
  let best = 0;
  const perm = (arr, used, cost, prev, val) => {
    const tot = cost + (closed ? d[prev][start] : 0);
    if (tot <= B + 1e-6 && val > best) best = val;
    for (let i = 0; i < arr.length; i++) if (!used[i]) {
      const c = cost + d[prev][arr[i]]; if (c > B + 1e-6) continue;
      used[i] = true; perm(arr, used, c, arr[i], val + w[arr[i]]); used[i] = false;
    }
  };
  perm(pts, pts.map(() => false), 0, start, 0);
  return best;
}
const pathCost = (order, start, d, closed) => { let c = 0, p = start; for (const x of order) { c += d[p][x]; p = x; } return c + (closed ? d[p][start] : 0); };
// 1. HK vs brute
for (let t = 0; t < 150; t++) {
  const n = 3 + Math.floor(rnd() * 6); const edges = [];
  for (let i = 1; i < n; i++) edges.push([i, Math.floor(rnd() * i), 1 + Math.floor(rnd() * 9)]);
  for (let e = 0; e < 3; e++) { const a = Math.floor(rnd() * n), b = Math.floor(rnd() * n); if (a !== b) edges.push([a, b, 1 + Math.floor(rnd() * 9)]); }
  const d = dijkstraAll(n, edges); const w = Array.from({ length: n }, (_, i) => (i ? 1 + Math.floor(rnd() * 3) : 0));
  const pts = [...Array(n - 1).keys()].map((i) => i + 1); const B = Math.floor(rnd() * 50);
  for (const closed of [true, false]) {
    const hk = heldKarp(pts, 0, d); const r = bestSubset(hk, subsetWeights(pts, w), B, closed);
    const b = brute(0, pts, d, w, B, closed);
    if (r.value !== b) throw new Error('HK mismatch ' + t);
    if (pathCost(r.order, 0, d, closed) > B + 1e-6) throw new Error('HK order too long');
    if (r.order.reduce((a, p) => a + w[p], 0) !== r.value) throw new Error('HK order value');
  }
}
console.log('HK ok');
// 2. decomposition vs HK: core graph + parts attached at cut vertices
let maxRatio = 0;
for (let t = 0; t < 200; t++) {
  const edges = []; let n = 0;
  const nc = 3 + Math.floor(rnd() * 5); n = nc;
  for (let i = 1; i < nc; i++) edges.push([i, Math.floor(rnd() * i), 1 + Math.floor(rnd() * 9)]);
  for (let e = 0; e < 2; e++) { const a = Math.floor(rnd() * nc), b = Math.floor(rnd() * nc); if (a !== b) edges.push([a, b, 1 + Math.floor(rnd() * 9)]); }
  const parts = []; const np = 1 + Math.floor(rnd() * 3);
  for (let q = 0; q < np; q++) {
    const c = Math.floor(rnd() * nc); const sz = 1 + Math.floor(rnd() * 4); const verts = [];
    for (let j = 0; j < sz; j++) { const v = n++; const att = j === 0 ? c : (rnd() < 0.5 ? c : verts[Math.floor(rnd() * verts.length)]); edges.push([v, att, 1 + Math.floor(rnd() * 9)]); verts.push(v); }
    if (sz > 2 && rnd() < 0.5) edges.push([verts[0], verts[sz - 1], 1 + Math.floor(rnd() * 9)]);
    parts.push({ cut: c, sights: verts });
  }
  const d = dijkstraAll(n, edges);
  const w = Array.from({ length: n }, (_, i) => (i === 0 ? 0 : 1 + Math.floor(rnd() * 3)));
  // cut vertices that are not sights must have weight 0 – make some core vertices non-sights
  const core = [...Array(nc).keys()].filter((i) => i > 0 && rnd() < 0.7);
  for (let i = 1; i < nc; i++) if (!core.includes(i)) w[i] = 0;
  const all = core.concat(...parts.map((p) => p.sights));
  const B = Math.floor(rnd() * 80);
  const hk = heldKarp(all, 0, d); const r1 = bestSubset(hk, subsetWeights(all, w), B, true);
  const r2 = solveDecomposed(0, core, parts, d, w, B);
  if (r1.value !== r2.value) throw new Error(`decomp mismatch ${t}: ${r1.value} vs ${r2.value}`);
  const c2 = pathCost(r2.order, 0, d, true);
  if (c2 > B + 1e-6) throw new Error(`decomp route too long ${t} ${c2} > ${B}`);
  const seen = new Set(r2.order.filter((p) => w[p] > 0)); const v2 = [...seen].reduce((a, p) => a + w[p], 0);
  if (v2 < r2.value) throw new Error(`decomp order value ${t} ${v2} < ${r2.value}`);
}
console.log('decomposition ok');
// 3. heuristic never exceeds budget, compare with exact
let sumH = 0, sumE = 0;
for (let t = 0; t < 60; t++) {
  const n = 14; const P = Array.from({ length: n }, () => [rnd() * 2000, rnd() * 2000]);
  const d = P.map((a) => P.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1]) * 1.3));
  const w = Array.from({ length: n }, (_, i) => (i ? 1 + Math.floor(rnd() * 3) : 0));
  const pts = [...Array(n - 1).keys()].map((i) => i + 1); const B = 2000 + rnd() * 3000;
  const h = solveHeuristic(0, pts, d, w, B, true); const e = bestSubset(heldKarp(pts, 0, d), subsetWeights(pts, w), B, true);
  if (pathCost(h.order, 0, d, true) > B + 1e-6) throw new Error('heur too long');
  sumH += h.value; sumE += e.value;
}
console.log('heuristic ok, value ratio', (sumH / sumE).toFixed(4));
// 4. petals guarantee R(B) >= OPT(B/4)
for (let t = 0; t < 40; t++) {
  const n = 9; const P = Array.from({ length: n }, () => [rnd() * 3000, rnd() * 3000]);
  const d = P.map((a) => P.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1])));
  const w = Array.from({ length: n }, (_, i) => (i ? 1 + Math.floor(rnd() * 3) : 0));
  const pts = [...Array(n - 1).keys()].map((i) => i + 1);
  const Bmax = 16000; const r = planPetals(0, pts, d, w, Bmax);
  // walk events
  const ev = []; let pos = 0, prev = 0;
  for (const p of r.order) { pos += d[prev][p]; prev = p; ev.push([pos, p]); }
  const hk = heldKarp(pts, 0, d); const W = subsetWeights(pts, w);
  for (let B = 50; B <= Bmax; B += 97) {
    const seen = new Set(); let val = 0, best = 0;
    for (const [x, p] of ev) { if (x + d[p][0] > B + 1e-6) break; if (p !== 0 && !seen.has(p)) { seen.add(p); val += w[p]; } best = Math.max(best, val); }
    const opt = bestSubset(hk, W, B / 4, true).value;
    if (best < opt) throw new Error(`petals guarantee broken t=${t} B=${B} ${best}<${opt}`);
  }
}
console.log('petals ok');
// 4b. open universal route (theta = 0): stopping anywhere after B metres beats OPT_0(kappa_0 * B)
const k0 = kappaOf(0);
for (let t = 0; t < 40; t++) {
  const n = 9; const P = Array.from({ length: n }, () => [rnd() * 3000, rnd() * 3000]);
  const d = P.map((a) => P.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1])));
  const w = Array.from({ length: n }, (_, i) => (i ? 1 + Math.floor(rnd() * 3) : 0));
  const pts = [...Array(n - 1).keys()].map((i) => i + 1);
  const Bmax = 30000; const r = planUniversal(0, pts, d, w, Bmax, { closed: false });
  if (Math.abs(r.r - (1 + Math.SQRT2)) > 1e-9) throw new Error('open ratio');
  const ev = []; let pos = 0, prev = 0;
  for (const p of r.order) { pos += d[prev][p]; prev = p; ev.push([pos, p]); }
  if (pos > Bmax + 1e-6) throw new Error('open universal too long');
  const hk = heldKarp(pts, 0, d); const W = subsetWeights(pts, w);
  for (let B = 50; B <= pos; B += 83) {
    const seen = new Set(); let val = 0;
    for (const [x, p] of ev) { if (x > B + 1e-6) break; if (p !== 0 && !seen.has(p)) { seen.add(p); val += w[p]; } }
    const opt = bestSubset(hk, W, k0 * B, false).value;
    if (val < opt) throw new Error(`open guarantee broken t=${t} B=${B} ${val}<${opt}`);
  }
}
console.log('open universal ok, kappa0 =', k0.toFixed(4));
// 4c. random offset: average over omega of B / beta(B) stays below e_theta (closed and open)
for (const closed of [true, false]) {
  const th = closed ? 1 : 0; const e = eTheta(th);
  let worst = 0;
  for (let t = 0; t < 12; t++) {
    const n = 9; const P = Array.from({ length: n }, () => [rnd() * 3000, rnd() * 3000]);
    const d = P.map((a) => P.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1])));
    const w = Array.from({ length: n }, (_, i) => (i ? 1 + Math.floor(rnd() * 3) : 0));
    const pts = [...Array(n - 1).keys()].map((i) => i + 1);
    const hk = heldKarp(pts, 0, d); const W = subsetWeights(pts, w);
    // OPT as a step function: smallest budget reaching each value
    const g = closed ? hk.gC : hk.gO; const need = new Map();
    for (let S = 1; S < hk.N; S++) { const v = W[S]; if (!need.has(v) || g[S] < need.get(v)) need.set(v, g[S]); }
    const steps = [...need.entries()].sort((x, y) => x[0] - y[0]);
    const beta = (val) => { let b = Infinity; for (const [v, c] of steps) if (v > val + 1e-9) b = Math.min(b, c); return b; };
    for (let B = 400; B <= 12000; B += 450) {
      let sum = 0; const K = 40;
      for (let k = 0; k < K; k++) {
        const r = planUniversal(0, pts, d, w, 60000, { closed, randomized: true, omega: (k + 0.5) / K });
        const seen = new Set(); let val = 0, pos = 0, prev = 0;
        for (const p of r.order) { pos += d[prev][p]; prev = p; if ((closed ? pos + d[p][0] : pos) > B + 1e-6) break; if (p && !seen.has(p)) { seen.add(p); val += w[p]; } }
        const b = beta(val); sum += isFinite(b) ? B / b : 0;
      }
      worst = Math.max(worst, sum / K);
    }
  }
  if (worst > e + 0.05) throw new Error(`random offset expectation ${worst} > ${e}`);
  console.log(closed ? 'closed' : 'open', 'random offset ok, worst mean', worst.toFixed(3), '<=', e.toFixed(3));
}
// 5. timing for k=16
const n = 17; const P = Array.from({ length: n }, () => [rnd() * 2000, rnd() * 2000]);
const d = P.map((a) => P.map((b) => Math.hypot(a[0] - b[0], a[1] - b[1])));
const w = Array.from({ length: n }, (_, i) => (i ? 2 : 0)); const pts = [...Array(16).keys()].map((i) => i + 1);
const t0 = performance.now(); const hk = heldKarp(pts, 0, d); bestSubset(hk, subsetWeights(pts, w), 3000, true); console.log('k=16 ms', Math.round(performance.now() - t0));
console.log(planRoute(0, pts, d, w, { mode: 'closed', B: 3000 }).method);
