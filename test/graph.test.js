import { buildFromOverpass, StreetGraph } from '../js/graph.js';
let seed = 99; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
function randomOverpass(n, extra) {
  const pts = Array.from({ length: n }, () => [48.67 + rnd() * 0.01, 26.56 + rnd() * 0.015]);
  const ways = [];
  for (let i = 1; i < n; i++) ways.push([i, Math.floor(rnd() * i)]);
  for (let e = 0; e < extra; e++) { const a = Math.floor(rnd() * n), b = Math.floor(rnd() * n); if (a !== b) ways.push([a, b]); }
  return { pts, ways, json: { elements: ways.map((w, k) => ({ type: 'way', id: k, tags: { highway: k % 5 ? 'footway' : 'steps' }, nodes: w.map((x) => 1000 + x), geometry: w.map((x) => ({ lat: pts[x][0], lon: pts[x][1] })) })) } };
}
// brute: is v separated from root by removing c?
function sepBrute(n, ways, root, c, v) {
  const adj = Array.from({ length: n }, () => []);
  for (const [a, b] of ways) { adj[a].push(b); adj[b].push(a); }
  const seen = new Array(n).fill(false); seen[c] = true; const st = [root]; seen[root] = true;
  while (st.length) { const u = st.pop(); for (const x of adj[u]) if (!seen[x]) { seen[x] = true; st.push(x); } }
  return !seen[v];
}
for (let t = 0; t < 300; t++) {
  const n = 4 + Math.floor(rnd() * 12); const { ways, json } = randomOverpass(n, Math.floor(rnd() * 4));
  const raw = buildFromOverpass(json, [0, 0, 0, 0]);
  const g = new StreetGraph(raw);
  // map ids: node index order = first appearance; build mapping from osm id
  const idOf = new Map(); json.elements.forEach((w) => w.nodes.forEach((id, k) => { if (!idOf.has(id)) idOf.set(id, idOf.size); }));
  const toG = (x) => idOf.get(1000 + x);
  const root = 0; const H = g.hangingRoots(toG(root));
  for (let v = 1; v < n; v++) {
    const top = H.topHanging(toG(v));
    if (top >= 0) {
      const c = H.parent[top];
      // c must separate v from root (unless c is root itself, then any separation of components is trivial)
      const gToLocal = [...idOf.entries()].find(([id, i]) => i === c)[0] - 1000;
      if (gToLocal !== root && !sepBrute(n, ways, root, gToLocal, v)) throw new Error('not separated ' + t);
    } else {
      // no vertex other than root separates v from root
      for (let c = 1; c < n; c++) if (c !== v && sepBrute(n, ways, root, c, v)) throw new Error(`missed cut ${t} c=${c} v=${v}`);
    }
  }
  // dijkstra symmetric sanity
  const a = g.dijkstra(0), b = g.dijkstra(g.n - 1);
  if (Math.abs(a.dist[g.n - 1] - b.dist[0]) > 1e-6) throw new Error('asym');
  const p = g.path(a.prev, g.n - 1); if (p[0] !== 0 || p[p.length - 1] !== g.n - 1) throw new Error('path');
}
console.log('graph ok');
const { json } = randomOverpass(2000, 800); const t0 = performance.now(); const g = new StreetGraph(buildFromOverpass(json, [0, 0, 0, 0]));
for (let i = 0; i < 20; i++) g.dijkstra(i);
console.log('2000 nodes, 20 dijkstra ms', Math.round(performance.now() - t0), 'snap', g.snap(48.675, 26.567));
