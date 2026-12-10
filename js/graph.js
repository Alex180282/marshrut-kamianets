// Граф пішохідних доріг з OpenStreetMap: завантаження, кеш, Дейкстра, точки зчленування.
import { haversine, makeProjection } from './geo.js';

const OVERPASS = [
  'https://overpass-api.de/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter',
];
const HIGHWAYS = 'footway|path|pedestrian|steps|residential|living_street|service|unclassified|tertiary|secondary|primary|trunk|track|cycleway|corridor|bridleway|road|tertiary_link|secondary_link|primary_link';

export function bboxOf(points, marginM = 400) {
  let s = 90, n = -90, w = 180, e = -180;
  for (const p of points) { s = Math.min(s, p.lat); n = Math.max(n, p.lat); w = Math.min(w, p.lon); e = Math.max(e, p.lon); }
  const dLat = marginM / 111320, dLon = marginM / (111320 * Math.cos(((s + n) / 2) * Math.PI / 180));
  return [s - dLat, w - dLon, n + dLat, e + dLon].map((x) => +x.toFixed(5));
}

export function overpassQuery(bbox) {
  const b = bbox.join(',');
  return `[out:json][timeout:120];way["highway"~"^(${HIGHWAYS})$"]["access"!~"^(private|no)$"]["foot"!~"^no$"](${b});out geom qt;`;
}

// Перетворення відповіді Overpass (out geom) у компактний граф.
export function buildFromOverpass(json, bbox) {
  const idx = new Map();
  const lat = [], lon = [], edges = [], steps = [];
  const node = (id, la, lo) => {
    let i = idx.get(id);
    if (i === undefined) { i = lat.length; idx.set(id, i); lat.push(+la.toFixed(6)); lon.push(+lo.toFixed(6)); }
    return i;
  };
  for (const el of json.elements || []) {
    if (el.type !== 'way' || !el.geometry || !el.nodes) continue;
    const isSteps = el.tags && el.tags.highway === 'steps' ? 1 : 0;
    let prev = -1;
    for (let k = 0; k < el.nodes.length; k++) {
      const g = el.geometry[k];
      if (!g) { prev = -1; continue; }
      const cur = node(el.nodes[k], g.lat, g.lon);
      if (prev >= 0 && prev !== cur) {
        const len = haversine(lat[prev], lon[prev], lat[cur], lon[cur]);
        edges.push(prev, cur, Math.max(1, Math.round(len * 10)));
        steps.push(isSteps);
      }
      prev = cur;
    }
  }
  return { v: 1, bbox, created: new Date().toISOString(), lat, lon, edges, steps };
}

export async function fetchOverpass(bbox, onStatus = () => {}) {
  const q = overpassQuery(bbox);
  let lastErr;
  for (const url of OVERPASS) {
    try {
      onStatus(`Завантажую вулиці з OpenStreetMap (${new URL(url).host})…`);
      const res = await fetch(url, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const json = await res.json();
      return buildFromOverpass(json, bbox);
    } catch (e) { lastErr = e; }
  }
  // запасний шлях, коли сервери Overpass перевантажені: основний API OpenStreetMap, частинами 4 × 4
  try { return await fetchOsmApi(bbox, onStatus); } catch (e) { lastErr = e; }
  throw lastErr || new Error('Overpass недоступний');
}

const HW_RE = new RegExp(`^(${HIGHWAYS})$`);
export async function fetchOsmApi(bbox, onStatus = () => {}, tiles = 4) {
  const [S, W, N, E] = bbox;
  const nodes = new Map(), ways = new Map();
  for (let iy = 0; iy < tiles; iy++) {
    for (let ix = 0; ix < tiles; ix++) {
      onStatus(`Завантажую вулиці з OpenStreetMap (api.openstreetmap.org, ${iy * tiles + ix + 1} з ${tiles * tiles})…`);
      const s = S + (N - S) * iy / tiles, n = S + (N - S) * (iy + 1) / tiles;
      const w = W + (E - W) * ix / tiles, e = W + (E - W) * (ix + 1) / tiles;
      const res = await fetch(`https://api.openstreetmap.org/api/0.6/map?bbox=${w.toFixed(5)},${s.toFixed(5)},${e.toFixed(5)},${n.toFixed(5)}`);
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const doc = new DOMParser().parseFromString(await res.text(), 'text/xml');
      for (const nd of doc.getElementsByTagName('node')) {
        const id = nd.getAttribute('id');
        if (!nodes.has(id)) nodes.set(id, [+nd.getAttribute('lat'), +nd.getAttribute('lon')]);
      }
      for (const wy of doc.getElementsByTagName('way')) {
        const id = wy.getAttribute('id'); if (ways.has(id)) continue;
        const tags = {}; for (const t of wy.getElementsByTagName('tag')) tags[t.getAttribute('k')] = t.getAttribute('v');
        if (!tags.highway || !HW_RE.test(tags.highway) || /^(private|no)$/.test(tags.access || '') || tags.foot === 'no') continue;
        ways.set(id, { refs: [...wy.getElementsByTagName('nd')].map((x) => x.getAttribute('ref')), steps: tags.highway === 'steps' ? 1 : 0 });
      }
    }
  }
  const idx = new Map(), lat = [], lon = [], edges = [], steps = [];
  const node = (id) => {
    let i = idx.get(id);
    if (i === undefined) { const p = nodes.get(id); if (!p) return -1; i = lat.length; idx.set(id, i); lat.push(+p[0].toFixed(6)); lon.push(+p[1].toFixed(6)); }
    return i;
  };
  for (const w of ways.values()) {
    let prev = -1;
    for (const r of w.refs) {
      const cur = node(r);
      if (cur < 0) { prev = -1; continue; }
      if (prev >= 0 && prev !== cur) { edges.push(prev, cur, Math.max(1, Math.round(haversine(lat[prev], lon[prev], lat[cur], lon[cur]) * 10))); steps.push(w.steps); }
      prev = cur;
    }
  }
  if (!edges.length) throw new Error('порожній граф');
  return { v: 1, bbox, created: new Date().toISOString(), source: 'OpenStreetMap API 0.6', lat, lon, edges, steps };
}

// ---------- Кеш у IndexedDB ----------
function idb() {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open('kp-routes', 1);
    r.onupgradeneeded = () => r.result.createObjectStore('kv');
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
}
export async function cacheGet(key) {
  try {
    const db = await idb();
    return await new Promise((res) => { const t = db.transaction('kv').objectStore('kv').get(key); t.onsuccess = () => res(t.result); t.onerror = () => res(undefined); });
  } catch { return undefined; }
}
export async function cacheSet(key, val) {
  try {
    const db = await idb();
    await new Promise((res) => { const t = db.transaction('kv', 'readwrite'); t.objectStore('kv').put(val, key); t.oncomplete = res; t.onerror = res; });
  } catch { /* кеш необов'язковий */ }
}

export function bboxContains(bbox, points) {
  return points.every((p) => p.lat >= bbox[0] && p.lat <= bbox[2] && p.lon >= bbox[1] && p.lon <= bbox[3]);
}

// ---------- Робочий граф ----------
export class StreetGraph {
  constructor(raw) {
    this.raw = raw;
    const n = raw.lat.length;
    this.n = n;
    this.lat = Float64Array.from(raw.lat);
    this.lon = Float64Array.from(raw.lon);
    const m = raw.edges.length / 3;
    const deg = new Int32Array(n + 1);
    for (let e = 0; e < m; e++) { deg[raw.edges[3 * e]]++; deg[raw.edges[3 * e + 1]]++; }
    this.off = new Int32Array(n + 1);
    for (let i = 0; i < n; i++) this.off[i + 1] = this.off[i] + deg[i];
    this.adj = new Int32Array(2 * m);
    this.len = new Float64Array(2 * m);
    const fill = this.off.slice(0, n);
    for (let e = 0; e < m; e++) {
      const a = raw.edges[3 * e], b = raw.edges[3 * e + 1], l = raw.edges[3 * e + 2] / 10;
      this.adj[fill[a]] = b; this.len[fill[a]++] = l;
      this.adj[fill[b]] = a; this.len[fill[b]++] = l;
    }
    this.mainComponent();
    const c = this.center();
    this.proj = makeProjection(c[0], c[1]);
    this.buildGrid();
  }

  center() {
    let a = 0, b = 0;
    for (let i = 0; i < this.n; i++) { a += this.lat[i]; b += this.lon[i]; }
    return [a / Math.max(1, this.n), b / Math.max(1, this.n)];
  }

  // Найбільша компонента зв'язності: прив'язуємо точки лише до неї.
  mainComponent() {
    const comp = new Int32Array(this.n).fill(-1);
    let best = -1, bestSize = 0, cid = 0;
    const stack = new Int32Array(this.n);
    for (let s = 0; s < this.n; s++) {
      if (comp[s] >= 0) continue;
      let top = 0, size = 0; stack[top++] = s; comp[s] = cid;
      while (top) {
        const u = stack[--top]; size++;
        for (let k = this.off[u]; k < this.off[u + 1]; k++) { const v = this.adj[k]; if (comp[v] < 0) { comp[v] = cid; stack[top++] = v; } }
      }
      if (size > bestSize) { bestSize = size; best = cid; }
      cid++;
    }
    this.inMain = new Uint8Array(this.n);
    for (let i = 0; i < this.n; i++) this.inMain[i] = comp[i] === best ? 1 : 0;
    this.mainSize = bestSize;
  }

  buildGrid() {
    this.cell = 60;
    this.grid = new Map();
    this.xy = new Float64Array(2 * this.n);
    for (let i = 0; i < this.n; i++) {
      const [x, y] = this.proj.toXY(this.lat[i], this.lon[i]);
      this.xy[2 * i] = x; this.xy[2 * i + 1] = y;
      if (!this.inMain[i]) continue;
      const key = Math.floor(x / this.cell) + ':' + Math.floor(y / this.cell);
      if (!this.grid.has(key)) this.grid.set(key, []);
      this.grid.get(key).push(i);
    }
  }

  // Найближча вершина головної компоненти.
  snap(lat, lon, maxR = 600) {
    const [x, y] = this.proj.toXY(lat, lon);
    const cx = Math.floor(x / this.cell), cy = Math.floor(y / this.cell);
    let best = -1, bd = Infinity;
    for (let r = 0; r * this.cell <= maxR + this.cell; r++) {
      for (let dx = -r; dx <= r; dx++) for (let dy = -r; dy <= r; dy++) {
        if (Math.max(Math.abs(dx), Math.abs(dy)) !== r) continue;
        const list = this.grid.get((cx + dx) + ':' + (cy + dy));
        if (!list) continue;
        for (const i of list) { const d = Math.hypot(this.xy[2 * i] - x, this.xy[2 * i + 1] - y); if (d < bd) { bd = d; best = i; } }
      }
      if (best >= 0 && bd <= r * this.cell) break;
    }
    return best >= 0 && bd <= maxR ? { node: best, dist: bd } : null;
  }

  // Алгоритм Дейкстри з бінарною купою; prev дає найкоротші шляхи.
  dijkstra(src) {
    const n = this.n;
    const dist = new Float64Array(n).fill(Infinity);
    const prev = new Int32Array(n).fill(-1);
    const heapN = new Int32Array(this.adj.length + 1);
    const heapD = new Float64Array(this.adj.length + 1);
    let size = 0;
    const push = (v, d) => {
      let i = size++;
      while (i > 0) { const p = (i - 1) >> 1; if (heapD[p] <= d) break; heapN[i] = heapN[p]; heapD[i] = heapD[p]; i = p; }
      heapN[i] = v; heapD[i] = d;
    };
    const pop = () => {
      const v = heapN[0], d = heapD[0];
      const ln = heapN[--size], ld = heapD[size];
      let i = 0;
      for (;;) {
        let c = 2 * i + 1; if (c >= size) break;
        if (c + 1 < size && heapD[c + 1] < heapD[c]) c++;
        if (heapD[c] >= ld) break;
        heapN[i] = heapN[c]; heapD[i] = heapD[c]; i = c;
      }
      heapN[i] = ln; heapD[i] = ld;
      return [v, d];
    };
    dist[src] = 0; push(src, 0);
    while (size) {
      const [u, du] = pop();
      if (du > dist[u]) continue;
      for (let k = this.off[u]; k < this.off[u + 1]; k++) {
        const v = this.adj[k], nd = du + this.len[k];
        if (nd < dist[v]) { dist[v] = nd; prev[v] = u; push(v, nd); }
      }
    }
    return { dist, prev };
  }

  path(prev, target) {
    const out = [];
    for (let v = target; v >= 0; v = prev[v]) out.push(v);
    return out.reverse();
  }

  latlon(i) { return [this.lat[i], this.lon[i]]; }

  // Точки зчленування відносно кореня root (ітеративний пошук у глибину, Гопкрофт–Тарджан).
  // Для кожної вершини повертає корінь найвищого «підвішеного» піддерева, що її містить (або -1).
  hangingRoots(root) {
    const n = this.n;
    const disc = new Int32Array(n).fill(-1), low = new Int32Array(n), parent = new Int32Array(n).fill(-1);
    const it = new Int32Array(n);
    let time = 0, rootChildren = 0;
    const stack = [root]; disc[root] = low[root] = time++; it[root] = this.off[root];
    while (stack.length) {
      const u = stack[stack.length - 1];
      if (it[u] < this.off[u + 1]) {
        const v = this.adj[it[u]++];
        if (disc[v] < 0) {
          parent[v] = u; disc[v] = low[v] = time++; it[v] = this.off[v];
          if (u === root) rootChildren++;
          stack.push(v);
        } else if (v !== parent[u]) low[u] = Math.min(low[u], disc[v]);
      } else {
        stack.pop();
        const p = parent[u];
        if (p >= 0) low[p] = Math.min(low[p], low[u]);
      }
    }
    // Ребро дерева p -> u відрізає підвішену частину, якщо low[u] >= disc[p].
    const hangs = (u) => {
      const p = parent[u];
      if (p < 0) return false;
      if (p === root) return rootChildren >= 2;
      return low[u] >= disc[p];
    };
    return {
      topHanging(v) {
        let top = -1;
        for (let u = v; u >= 0 && u !== root; u = parent[u]) if (hangs(u)) top = u;
        return top;
      },
      parent,
      reached: (v) => disc[v] >= 0,
    };
  }
}
