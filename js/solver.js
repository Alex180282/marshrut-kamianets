// Розв'язувач задачі орієнтування на матриці відстаней.
// Точки задаються глобальними індексами: d[a][b] – довжина найкоротшого шляху в метрах,
// w[a] – вага пам'ятки (0 для старту і точок зчленування).

export const EXACT_LIMIT = 16;

// Рекурентне співвідношення Гелда–Карпа (2.1). Повертає таблиці довжин найкоротших замкнених (gC)
// і відкритих (gO) обходів кожної підмножини pts зі старту start.
export function heldKarp(pts, start, d) {
  const k = pts.length;
  if (k > 20) throw new Error('heldKarp: too many points');
  const N = 1 << k;
  const L = new Float64Array(k * k);
  const s0 = new Float64Array(k);
  const back = new Float64Array(k);
  for (let i = 0; i < k; i++) {
    s0[i] = d[start][pts[i]];
    back[i] = d[pts[i]][start];
    for (let j = 0; j < k; j++) L[i * k + j] = d[pts[i]][pts[j]];
  }
  // 4 байти на довжину (Float32, похибка менша за 1 мм на 5 км) + 1 байт на попередника.
  const D = new Float32Array(N * k).fill(Infinity);
  const P = new Int8Array(N * k).fill(-1);
  for (let i = 0; i < k; i++) D[(1 << i) * k + i] = s0[i];
  for (let S = 1; S < N; S++) {
    const base = S * k;
    for (let i = 0; i < k; i++) {
      if (!((S >> i) & 1)) continue;
      const cur = D[base + i];
      if (cur === Infinity) continue;
      const row = i * k;
      for (let j = 0; j < k; j++) {
        if ((S >> j) & 1) continue;
        const idx = (S | (1 << j)) * k + j;
        const v = cur + L[row + j];
        if (v < D[idx]) { D[idx] = v; P[idx] = i; }
      }
    }
  }
  const gC = new Float64Array(N), gO = new Float64Array(N);
  const eC = new Int8Array(N).fill(-1), eO = new Int8Array(N).fill(-1);
  for (let S = 1; S < N; S++) {
    let bc = Infinity, bo = Infinity, ic = -1, io = -1;
    const base = S * k;
    for (let i = 0; i < k; i++) {
      if (!((S >> i) & 1)) continue;
      const v = D[base + i];
      if (v < bo) { bo = v; io = i; }
      if (v + back[i] < bc) { bc = v + back[i]; ic = i; }
    }
    gC[S] = bc; gO[S] = bo; eC[S] = ic; eO[S] = io;
  }
  function order(S, end) {
    const seq = [];
    let cur = end;
    while (S && cur >= 0) {
      seq.push(pts[cur]);
      const prev = P[S * k + cur];
      S &= ~(1 << cur);
      cur = prev;
    }
    return seq.reverse();
  }
  return { k, N, pts, start, gC, gO, eC, eO, order };
}

// Суми ваг для всіх підмножин.
export function subsetWeights(pts, w) {
  const k = pts.length, N = 1 << k;
  const W = new Float64Array(N);
  for (let S = 1; S < N; S++) {
    const low = S & -S;
    const i = 31 - Math.clz32(low);
    W[S] = W[S ^ low] + w[pts[i]];
  }
  return W;
}

// Найкраща підмножина при бюджеті B (теорема 2.1). seenMask обнуляє ваги вже побачених.
export function bestSubset(hk, W, B, closed = true, seenMask = 0) {
  const g = closed ? hk.gC : hk.gO;
  let best = 0, bestCost = 0, bestS = 0;
  for (let S = 1; S < hk.N; S++) {
    const c = g[S];
    if (c > B + 1e-6) continue;
    const v = W[S & ~seenMask];
    if (v > best + 1e-9 || (Math.abs(v - best) < 1e-9 && v > 0 && c < bestCost)) {
      best = v; bestCost = c; bestS = S;
    }
  }
  const end = closed ? hk.eC[bestS] : hk.eO[bestS];
  return { S: bestS, value: best, cost: bestCost, order: bestS ? hk.order(bestS, end) : [] };
}

// ---------- Парето-списки (довжина, цінність) для розкладу ----------

// З таблиці замкнених обходів частини будуємо східчасту функцію F_H (2.3).
export function paretoFromTable(hk, W) {
  const idx = [];
  for (let S = 0; S < hk.N; S++) if (hk.gC[S] < Infinity) idx.push(S);
  idx.sort((a, b) => hk.gC[a] - hk.gC[b] || W[b] - W[a]);
  const out = [];
  let bestV = -1;
  for (const S of idx) {
    const v = W[S];
    if (v > bestV + 1e-9) {
      out.push({ cost: S ? hk.gC[S] : 0, value: v, picks: [{ hk, S }] });
      bestV = v;
    }
  }
  return out;
}

// Згортка «максимум суми» двох східчастих функцій (2.5).
export function convolve(A, B) {
  const all = [];
  for (const a of A) for (const b of B) all.push({ cost: a.cost + b.cost, value: a.value + b.value, picks: a.picks.concat(b.picks) });
  all.sort((x, y) => x.cost - y.cost || y.value - x.value);
  const out = [];
  let bestV = -1;
  for (const p of all) if (p.value > bestV + 1e-9) { out.push(p); bestV = p.value; }
  return out;
}

export function queryPareto(F, x) {
  let lo = 0, hi = F.length - 1, ans = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (F[mid].cost <= x + 1e-6) { ans = mid; lo = mid + 1; } else hi = mid - 1;
  }
  return ans < 0 ? null : F[ans];
}

// Точний розв'язок через розклад за точками зчленування (теорема 2.2, наслідок 2.1).
// core: пам'ятки основної частини; parts: [{cut, sights}] – cut є глобальним індексом точки зчленування.
export function solveDecomposed(start, core, parts, d, w, B) {
  const cuts = [...new Set(parts.map((p) => p.cut))];
  const Fc = new Map();
  for (const c of cuts) {
    let F = [{ cost: 0, value: 0, picks: [] }];
    for (const p of parts.filter((q) => q.cut === c)) {
      const hk = heldKarp(p.sights, c, d);
      F = convolve(F, paretoFromTable(hk, subsetWeights(p.sights, w)));
    }
    Fc.set(c, F);
  }
  // Якщо точкою зчленування є сам старт, його екскурсії доступні завжди (A_c = A).
  const corePts = core.concat(cuts.filter((c) => c !== start && !core.includes(c)));
  const hk0 = heldKarp(corePts, start, d);
  const W0 = subsetWeights(corePts, w);
  const cutBit = new Map();
  corePts.forEach((p, i) => { if (cuts.includes(p) && p !== start) cutBit.set(p, i); });
  const phi = new Map();
  const getPhi = (mask) => {
    if (phi.has(mask)) return phi.get(mask);
    let F = Fc.has(start) ? Fc.get(start) : [{ cost: 0, value: 0, picks: [] }];
    for (const [c, bit] of cutBit) if ((mask >> bit) & 1) F = convolve(F, Fc.get(c));
    phi.set(mask, F);
    return F;
  };
  let cutMaskAll = 0;
  for (const bit of cutBit.values()) cutMaskAll |= 1 << bit;
  let best = { value: 0, cost: 0, S: 0, ext: null };
  for (let S = 0; S < hk0.N; S++) {
    const c = hk0.gC[S];
    if (c > B + 1e-6) continue;
    const ext = queryPareto(getPhi(S & cutMaskAll), B - c);
    const v = W0[S] + (ext ? ext.value : 0);
    const tot = c + (ext ? ext.cost : 0);
    if (v > best.value + 1e-9 || (Math.abs(v - best.value) < 1e-9 && tot < best.cost)) best = { value: v, cost: tot, S, ext };
  }
  // Відновлення: екскурсії вставляємо в місці проходу через точку зчленування.
  const base = best.S ? hk0.order(best.S, hk0.eC[best.S]) : [];
  const exc = new Map();
  if (best.ext) for (const pk of best.ext.picks) {
    if (!pk.S) continue;
    const seq = pk.hk.order(pk.S, pk.hk.eC[pk.S]);
    const c = pk.hk.start;
    exc.set(c, (exc.get(c) || []).concat(seq, [c]));
  }
  const order = [];
  if (exc.has(start)) order.push(...exc.get(start));
  for (const p of base) {
    order.push(p);
    if (exc.has(p)) order.push(...exc.get(p));
  }
  const cutSet = new Set(cuts);
  // Самі точки зчленування не є пам'ятками: шлях до частини й так проходить через них.
  const cleaned = order.filter((p) => !(cutSet.has(p) && !(w[p] > 0)));
  return { value: best.value, cost: best.cost, order: cleaned, rawOrder: order };
}

// ---------- Евристика (підрозділ 1.7) ----------

function mulberry32(a) {
  return function () {
    a |= 0; a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function tourCost(seq, start, d, closed) {
  let c = 0, prev = start;
  for (const p of seq) { c += d[prev][p]; prev = p; }
  if (closed) c += d[prev][start];
  return c;
}

function greedyInsert(seq, cand, start, d, w, B, closed) {
  let cost = tourCost(seq, start, d, closed);
  const inTour = new Set(seq);
  for (;;) {
    let best = null;
    for (const p of cand) {
      if (inTour.has(p) || !(w[p] > 0)) continue;
      const m = seq.length;
      for (let pos = 0; pos <= m; pos++) {
        const u = pos === 0 ? start : seq[pos - 1];
        let delta;
        if (pos === m && !closed) delta = d[u][p];
        else {
          const v = pos === m ? start : seq[pos];
          delta = d[u][p] + d[p][v] - d[u][v];
        }
        if (cost + delta > B + 1e-6) continue;
        const ratio = w[p] / (delta + 1); // +1 м: delta = 0, коли p лежить на шляху
        if (!best || ratio > best.ratio) best = { p, pos, delta, ratio };
      }
    }
    if (!best) break;
    seq.splice(best.pos, 0, best.p);
    inTour.add(best.p);
    cost += best.delta;
  }
  return seq;
}

function twoOpt(seq, start, d, closed) {
  let improved = true;
  let cost = tourCost(seq, start, d, closed);
  while (improved) {
    improved = false;
    for (let i = 0; i < seq.length - 1; i++) {
      for (let j = i + 1; j < seq.length; j++) {
        const cand = seq.slice(0, i).concat(seq.slice(i, j + 1).reverse(), seq.slice(j + 1));
        const c = tourCost(cand, start, d, closed);
        if (c < cost - 1e-6) { seq = cand; cost = c; improved = true; }
      }
    }
  }
  return seq;
}

export function solveHeuristic(start, pts, d, w, B, closed = true, iters = 300, seed = 7) {
  const rnd = mulberry32(seed);
  const val = (s) => s.reduce((a, p) => a + w[p], 0);
  let cur = twoOpt(greedyInsert([], pts, start, d, w, B, closed), start, d, closed);
  cur = greedyInsert(cur, pts, start, d, w, B, closed);
  let best = cur.slice(), bestV = val(best), bestC = tourCost(best, start, d, closed);
  for (let it = 0; it < iters; it++) {
    let s = best.slice();
    const kRemove = 1 + Math.floor(rnd() * 2);
    for (let r = 0; r < kRemove && s.length; r++) s.splice(Math.floor(rnd() * s.length), 1);
    s = twoOpt(greedyInsert(s, pts, start, d, w, B, closed), start, d, closed);
    s = greedyInsert(s, pts, start, d, w, B, closed);
    const v = val(s), c = tourCost(s, start, d, closed);
    if (c <= B + 1e-6 && (v > bestV + 1e-9 || (Math.abs(v - bestV) < 1e-9 && c < bestC - 1e-6))) {
      best = s; bestV = v; bestC = c;
    }
  }
  return { value: bestV, cost: bestC, order: best };
}

// Верхня межа (1.10).
export function upperBound(start, pts, d, w, B, closed = true) {
  return pts.reduce((a, p) => a + ((closed ? 2 * d[start][p] : d[start][p]) <= B + 1e-6 ? w[p] : 0), 0);
}

// ---------- Сталі зі статті про універсальні маршрути ----------
// theta = 1 – треба повернутися на старт, theta = 0 – можна закінчити де завгодно; a = 2/(1+theta).
export const aOf = (theta) => 2 / (1 + theta);
// Найкраща гарантія детермінованого маршруту: kappa = (1 + sqrt(a))^(-2) (1/4 і 3 - 2*sqrt(2)).
export const kappaOf = (theta) => 1 / (1 + Math.sqrt(aOf(theta))) ** 2;
// Оптимальне відношення фаз з випадковим зсувом: корінь r ln r = r - 1 + a (e і 3,591).
export function eTheta(theta) {
  const a = aOf(theta);
  let r = 3;
  for (let i = 0; i < 50; i++) r -= (r * Math.log(r) - r + 1 - a) / Math.log(r);
  return r;
}
// Гарантія фазового маршруту з відношенням r: phi = (r - 1)/(r (r - 1 + a)).
export const phiOf = (theta, r) => (r - 1) / (r * (r - 1 + aOf(theta)));

// ---------- Головна функція ----------
// opts: {mode: 'closed'|'open'|'universal', B, decomposition: {core, parts} | null, closed, randomized, omega}
export function planRoute(start, pts, d, w, opts) {
  const closed = opts.mode === 'universal' ? opts.closed !== false : opts.mode !== 'open';
  const B = opts.B;
  const reach = pts.filter((p) => (closed ? 2 : 1) * d[start][p] <= B + 1e-6 && w[p] > 0);
  const ub = upperBound(start, reach, d, w, B, closed);
  if (opts.mode === 'universal' || opts.mode === 'petals') {
    return planUniversal(start, reach, d, w, B, { closed, randomized: !!opts.randomized, omega: opts.omega ?? 0 });
  }
  if (reach.length === 0) return { method: 'empty', order: [], value: 0, cost: 0, ub };
  if (reach.length <= EXACT_LIMIT) {
    const hk = heldKarp(reach, start, d);
    const r = bestSubset(hk, subsetWeights(reach, w), B, closed);
    return { method: 'exact', ...r, ub };
  }
  if (closed && opts.decomposition) {
    const set = new Set(reach);
    const core = opts.decomposition.core.filter((p) => set.has(p));
    const parts = opts.decomposition.parts
      .map((p) => ({ cut: p.cut, sights: p.sights.filter((q) => set.has(q)) }))
      .filter((p) => p.sights.length > 0);
    const cuts = new Set(parts.map((p) => p.cut));
    const coreSize = core.length + [...cuts].filter((c) => !core.includes(c)).length;
    if (parts.length && coreSize <= EXACT_LIMIT && parts.every((p) => p.sights.length <= EXACT_LIMIT)) {
      const r = solveDecomposed(start, core, parts, d, w, B);
      return { method: 'decomposed', ...r, ub };
    }
  }
  const r = solveHeuristic(start, reach, d, w, B, closed);
  return { method: 'heuristic', ...r, ub };
}

// Універсальний фазовий маршрут (теорема 2.4 роботи для петель і її узагальнення на будь-яке завершення).
// Фаза i – найкращий обхід свіжих пам'яток з бюджетом B_i = B0 * r^(i + omega): замкнений, якщо треба
// повертатися (theta = 1), або відкритий з поверненням на старт перед наступною фазою (theta = 0).
// Детерміновано r = 1 + sqrt(a) і omega = 0: хоч би де турист зупинився, пройшовши B, він бачить не менше
// за найкращий маршрут довжини kappa * B. З випадковим omega і r = e_theta середнє відношення
// пройденого до відстані, яку покриває побачене, не більше e_theta.
export function planUniversal(start, pts, d, w, Bmax, { closed = true, randomized = false, omega = 0 } = {}) {
  const theta = closed ? 1 : 0;
  const a = aOf(theta);
  const r = randomized ? eTheta(theta) : 1 + Math.sqrt(a);
  const om = randomized ? omega : 0;
  const near = pts.filter((p) => w[p] > 0 && d[start][p] > 10).map((p) => d[start][p]);
  const delta = near.length ? Math.max(20, Math.min(...near)) : 20;
  const Cr = (r - 1 + a) / (r - 1);
  const B0 = randomized ? (1 + theta) * delta / Cr : (1 + theta) * delta;
  const phases = [];
  const seen = new Set();
  let total = 0;
  const useExact = pts.length > 0 && pts.length <= EXACT_LIMIT;
  const hk = useExact ? heldKarp(pts, start, d) : null;
  const W = hk ? subsetWeights(pts, w) : null;
  const solvePhase = (Bi) => {
    if (hk) {
      let mask = 0;
      pts.forEach((p, i) => { if (seen.has(p)) mask |= 1 << i; });
      return bestSubset(hk, W, Bi, closed, mask);
    }
    const w2 = w.map((x, i) => (seen.has(i) ? 0 : x));
    return solveHeuristic(start, pts.filter((p) => !seen.has(p)), d, w2, Bi, closed, 150);
  };
  const walkCost = (res, last) => {
    if (closed || !res.order.length || last) return res.cost;
    return res.cost + d[res.order[res.order.length - 1]][start];
  };
  for (let i = 0; i < 60 && seen.size < pts.length; i++) {
    const Bi = B0 * r ** (i + om);
    if (Bi > Bmax * r + 1) break;
    const res = solvePhase(Bi);
    const fresh = res.order.filter((p) => !seen.has(p));
    if (!fresh.length) continue;
    const gainedAll = fresh.reduce((s, p) => s + w[p], 0);
    const isLast = seen.size + fresh.length >= pts.length;
    const c = walkCost(res, isLast);
    if (total + c > Bmax + 1e-6) break;
    phases.push({ budget: Bi, order: res.order, cost: c, gained: gainedAll });
    total += c;
    fresh.forEach((p) => seen.add(p));
  }
  // Відкритий маршрут: після останньої фази не повертаємося на старт, а йдемо далі від останньої пам'ятки
  // до вичерпання бюджету. Це хвіст у межах вікна наступної фази, тож гарантія для зупинок не слабшає.
  if (!closed && phases.length) {
    const lp = phases[phases.length - 1];
    const last = lp.order.length ? lp.order[lp.order.length - 1] : start;
    const back = last === start ? 0 : d[last][start];
    lp.cost -= back; total -= back; lp.noReturn = true;
    const tailB = Bmax - total;
    const unseen = pts.filter((p) => !seen.has(p) && p !== last);
    if (tailB >= 60 && unseen.length) {
      let res;
      if (unseen.length <= EXACT_LIMIT) {
        const hk2 = heldKarp(unseen, last, d);
        res = bestSubset(hk2, subsetWeights(unseen, w), tailB, false);
      } else {
        res = solveHeuristic(last, unseen, d, w, tailB, false, 150);
      }
      const fresh = res.order.filter((p) => !seen.has(p));
      if (fresh.length && total + res.cost <= Bmax + 1e-6) {
        phases.push({ budget: tailB, order: res.order, cost: res.cost, gained: fresh.reduce((s2, p) => s2 + w[p], 0), last: true, cont: true });
        total += res.cost;
        fresh.forEach((p) => seen.add(p));
      }
    }
  }
  // Замкнений маршрут: залишок до верхньої межі віддаємо ще одній, коротшій петлі.
  const rest = Bmax - total;
  if (closed && rest >= 100 && seen.size < pts.length) {
    const res = solvePhase(rest);
    const fresh = res.order.filter((p) => !seen.has(p));
    if (fresh.length && total + res.cost <= Bmax + 1e-6) {
      phases.push({ budget: rest, order: res.order, cost: res.cost, gained: fresh.reduce((s, p) => s + w[p], 0), last: true });
      total += res.cost;
      fresh.forEach((p) => seen.add(p));
    }
  }
  const order = [];
  phases.forEach((ph) => { if (ph.cont && order[order.length - 1] === start) order.pop(); order.push(...ph.order, start); });
  if (order.length && order[order.length - 1] === start) order.pop();
  const value = [...seen].reduce((s, p) => s + w[p], 0);
  return {
    method: hk ? 'universal-exact' : 'universal-heuristic',
    order, phases, petals: phases, value, cost: total,
    ub: upperBound(start, pts, d, w, Bmax, closed),
    r, B0, omega: om, theta, randomized,
    guarantee: randomized ? r : 1 / phiOf(theta, r),
  };
}

// Сумісність зі старими тестами: квітка з петель з поверненням (theta = 1).
export function planPetals(start, pts, d, w, Bmax) {
  return planUniversal(start, pts, d, w, Bmax, { closed: true });
}
