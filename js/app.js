import { haversine, fmtDist, sayDist, bearing, compass } from './geo.js';
import { StreetGraph, fetchOverpass, cacheGet, cacheSet, bboxOf, bboxContains } from './graph.js';
import { planRoute, EXACT_LIMIT, kappaOf } from './solver.js';
import { Leg, initSpeech, speak, stopSpeech, hasVoice } from './nav.js';
import { findPhoto, attribution } from './photos.js';
import { loadData, saveLocal, resetLocal, download, exportJSON, parseCSV, nextId } from './store.js';
import { t, loc, getLang, setLang, applyI18n, fmtNum, numLocale } from './i18n.js';

const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const esc = (t) => String(t ?? '').replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const LEVEL = (l) => t('level' + l);
const DETOUR = 1.3; // множник для наближених відстаней без графа
const WALK_KMH = 4;

const state = {
  data: null, sights: [], byId: new Map(),
  liked: new Set(), decided: new Set(), budget: 2500, mode: 'closed', universal: false, randomized: false, startChoice: 'default',
  gpsPos: null, mapStart: null,
  graph: null, snaps: new Map(), dij: new Map(),
  plan: null, nav: null, maps: {},
};

function stopAll() { try { if (state.audio) { state.audio.pause(); state.audio = null; } } catch { /* ignore */ } stopSpeech(); }
// ---------- Загальне ----------
// Екрани записуються в історію браузера, тож системна кнопка «Назад» на телефоні веде на попередній екран, а не закриває застосунок.
let depth = 0;
function show(id, { replace = false, fromHistory = false } = {}) {
  const cur = $('.screen.active')?.id;
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  if (id === 'route' && state.routeStale && state.plan) { state.routeStale = false; renderRoute(); }
  if (!fromHistory) {
    if (replace || !cur || cur === id) history.replaceState({ screen: id, depth }, '', '#' + id);
    else history.pushState({ screen: id, depth: ++depth }, '', '#' + id);
  }
  setTimeout(() => Object.values(state.maps).forEach((m) => m.invalidateSize()), 60);
  window.scrollTo(0, 0);
}
function toast(msg, ms = 2600) {
  const t = $('#toast'); t.textContent = msg; t.classList.remove('hidden');
  clearTimeout(toast.tm); toast.tm = setTimeout(() => t.classList.add('hidden'), ms);
}
function modal(html, buttons, cls = '') {
  $('#modal').className = 'modal ' + cls;
  $('#modalBody').innerHTML = html;
  const box = $('#modalActions'); box.innerHTML = '';
  for (const b of buttons) {
    const el = document.createElement('button');
    el.textContent = b.text; if (b.cls) el.className = b.cls;
    el.onclick = () => { if (!b.keep) closeModal(); b.onClick && b.onClick(); };
    box.appendChild(el);
  }
  $('#modal').classList.remove('hidden');
}
function closeModal() { $('#modal').classList.add('hidden'); }
function goBack(fallback = 'home') { if (depth > 0) history.back(); else show(fallback, { replace: true }); }
function askStop() {
  modal(`<div class="txt"><h3>${t('stopAsk')}</h3></div>`, [{ text: t('keepWalking'), cls: 'primary' }, { text: t('finish'), cls: 'danger', onClick: finishWalk }]);
}
window.addEventListener('popstate', (e) => {
  const cur = $('.screen.active')?.id || 'home';
  // відкрита картка чи інше вікно: «Назад» закриває його, а екран лишається
  if (!$('#modal').classList.contains('hidden')) { closeModal(); history.pushState({ screen: cur, depth }, '', '#' + cur); return; }
  // під час прогулянки «Назад» не виходить з неї, а питає
  if (state.nav) { history.pushState({ screen: 'nav', depth }, '', '#nav'); askStop(); return; }
  const st = e.state || { screen: location.hash.slice(1) || 'home', depth: 0 };
  depth = st.depth || 0;
  let id = $('#' + st.screen) ? st.screen : 'home';
  if (id === 'nav' || (id === 'route' && !state.plan)) id = state.plan ? 'route' : 'home';
  if (id === 'about') renderAbout();
  if (id === 'swipe' && !deckOrder.length) buildDeck();
  show(id, { fromHistory: id === st.screen, replace: id !== st.screen });
  if (id === 'editor') renderEditor();
});
function weightOf(s) { const lw = state.data.levelWeights || { 1: 3, 2: 2, 3: 1 }; return +lw[s.level] || 1; }
function saveSettings() {
  localStorage.setItem('kp.settings', JSON.stringify({ budget: state.budget, mode: state.mode, universal: state.universal, randomized: state.randomized, startChoice: state.startChoice, liked: [...state.liked], decided: [...state.decided], mapStart: state.mapStart }));
}
function loadSettings() {
  try {
    const s = JSON.parse(localStorage.getItem('kp.settings') || '{}');
    if (s.budget) state.budget = s.budget;
    if (s.mode) state.mode = s.mode;
    if (state.mode === 'petals') { state.mode = 'closed'; state.universal = true; }
    if (s.universal !== undefined) state.universal = !!s.universal;
    if (s.randomized !== undefined) state.randomized = !!s.randomized;
    if (s.startChoice) state.startChoice = s.startChoice;
    if (s.liked) state.liked = new Set(s.liked);
    if (s.decided) state.decided = new Set(s.decided);
    if (s.mapStart) state.mapStart = s.mapStart;
  } catch { /* перший запуск */ }
}
function refreshSights() {
  state.byId = new Map(state.data.sights.map((s) => [s.id, s]));
  state.sights = state.data.sights.filter((s) => s.enabled !== false);
  for (const id of [...state.liked]) if (!state.byId.has(id) || state.byId.get(id).enabled === false) state.liked.delete(id);
  if (state.updHome) state.updHome();
}
function makeMap(el, center = [48.6755, 26.5727], zoom = 15) {
  const m = L.map(el, { zoomControl: true, attributionControl: true }).setView(center, zoom);
  L.tileLayer('https://tile.openstreetmap.org/{z}/{x}/{y}.png', { maxZoom: 19, attribution: t('osm') }).addTo(m);
  return m;
}
const numIcon = (n, cls = '') => L.divIcon({ className: '', html: `<div class="num-icon ${cls}" style="width:24px;height:24px">${n}</div>`, iconSize: [24, 24], iconAnchor: [12, 12] });

// ---------- Старт ----------
function getStart() {
  if (state.startChoice === 'gps' && state.gpsPos && nearCity(state.gpsPos)) return { lat: state.gpsPos.lat, lon: state.gpsPos.lon, name: t('yourPlace') };
  if (state.startChoice === 'map' && state.mapStart) return { lat: state.mapStart.lat, lon: state.mapStart.lon, name: t('chosenPoint') };
  const d = state.data.defaultStart || { lat: 48.6755, lon: 26.572707 };
  return { lat: d.lat, lon: d.lon, name: t('startDefault') };
}
function updateStartUI() {
  $$('#startSeg button').forEach((b) => b.classList.toggle('on', b.dataset.start === state.startChoice));
  const s = getStart();
  let hint = t('startIs', { name: s.name });
  if (state.startChoice === 'gps' && !state.gpsPos) hint = t('waitGps');
  $('#startHint').textContent = hint;
}
function requestGPS() {
  if (!navigator.geolocation) { toast(t('noGeo')); return; }
  navigator.geolocation.getCurrentPosition((p) => {
    state.gpsPos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
    const d0 = haversine(state.gpsPos.lat, state.gpsPos.lon, 48.6755, 26.5727);
    if (d0 > 8000) toast(t('farAway'), 4000);
    updateStartUI();
  }, () => { toast(t('gpsFail')); state.startChoice = 'default'; updateStartUI(); }, { enableHighAccuracy: true, timeout: 15000 });
}

// ---------- Граф вулиць ----------
function graphPoints() { return state.data.sights.concat([state.data.defaultStart || { lat: 48.6755, lon: 26.5727 }]); }
function resnap() {
  state.snaps.clear();
  if (!state.graph) return;
  for (const s of state.data.sights) { const sn = state.graph.snap(s.lat, s.lon); if (sn) state.snaps.set(s.id, sn); }
}
function nearCity(p) { return state.data.sights.some((s) => haversine(p.lat, p.lon, s.lat, s.lon) < 3000); }
async function loadGraph(force = false) {
  const st = $('#graphStatus');
  const pts = graphPoints().filter((p) => p && isFinite(p.lat));
  let raw = null;
  if (!force) {
    try {
      const r = await fetch('data/graph.json', { cache: 'no-cache' });
      if (r.ok) { const j = await r.json(); if (bboxContains(j.bbox, state.data.sights)) raw = j; }
    } catch { /* файлу може не бути */ }
    if (!raw) { const c = await cacheGet('graph'); if (c && bboxContains(c.bbox, state.data.sights)) raw = c; }
  }
  if (!raw) {
    try {
      raw = await fetchOverpass(bboxOf(pts), (m) => { st.textContent = m; });
      await cacheSet('graph', raw);
    } catch (e) {
      state.graphStatus = 'graphFail'; st.textContent = t('graphFail');
      state.graph = null; return;
    }
  }
  state.graph = new StreetGraph(raw);
  state.dij.clear(); resnap();
  state.graphStatus = 'graphOk'; state.graphCreated = raw.created;
  st.textContent = graphStatusText();
}
function graphStatusText() {
  if (state.graphStatus === 'graphOk' && state.graph) return t('graphOk', { n: state.graph.mainSize.toLocaleString(numLocale()), date: new Date(state.graphCreated).toLocaleDateString(numLocale()) });
  return t(state.graphStatus || 'graphLoading');
}
function dijFrom(node) {
  if (!state.dij.has(node)) {
    if (state.dij.size > 90) state.dij.delete(state.dij.keys().next().value);
    state.dij.set(node, state.graph.dijkstra(node));
  }
  return state.dij.get(node);
}

// ---------- Планування ----------
function buildMatrix(points) {
  const n = points.length;
  const d = Array.from({ length: n }, () => new Float64Array(n));
  const g = state.graph;
  if (g) {
    for (const p of points) {
      if (p.node === undefined) {
        const sn = g.snap(p.lat, p.lon, 2000);
        p.node = sn ? sn.node : -1; p.off = sn ? sn.dist : 0;
      }
    }
  }
  for (let i = 0; i < n; i++) {
    const pi = points[i];
    const dj = g && pi.node >= 0 ? dijFrom(pi.node) : null;
    for (let j = 0; j < n; j++) {
      if (i === j) continue;
      const pj = points[j];
      let v = Infinity;
      if (dj && pj.node >= 0) v = dj.dist[pj.node] + pi.off + pj.off;
      if (!isFinite(v)) v = haversine(pi.lat, pi.lon, pj.lat, pj.lon) * DETOUR;
      d[i][j] = v;
    }
  }
  return d;
}

function legPath(a, b) {
  const g = state.graph;
  if (g && a.node >= 0 && b.node >= 0) {
    const { dist, prev } = dijFrom(a.node);
    if (isFinite(dist[b.node])) {
      const nodes = g.path(prev, b.node);
      return [[a.lat, a.lon], ...nodes.map((v) => g.latlon(v)), [b.lat, b.lon]];
    }
  }
  return [[a.lat, a.lon], [b.lat, b.lon]];
}

function computePlan() {
  const start = { ...getStart(), isStart: true };
  const liked = state.sights.filter((s) => state.liked.has(s.id));
  const points = [start, ...liked.map((s) => ({ lat: s.lat, lon: s.lon, sight: s, node: state.snaps.get(s.id)?.node, off: state.snaps.get(s.id)?.dist || 0 }))];
  for (const p of points) if (p.node === undefined) delete p.node;
  const w = [0, ...liked.map(weightOf)];
  const ids = liked.map((_, i) => i + 1);
  let d = buildMatrix(points);
  let decomposition = null;
  // Розклад за точками зчленування (теорема 2.2) – лише коли точний алгоритм не тягне весь набір.
  const closed = state.mode !== 'open';
  const reachable = ids.filter((i) => (closed ? 2 : 1) * d[0][i] <= state.budget);
  if (state.graph && state.mode === 'closed' && !state.universal && reachable.length > EXACT_LIMIT && points[0].node >= 0) {
    const H = state.graph.hangingRoots(points[0].node);
    const partOf = new Map();
    const core = [];
    for (const i of ids) {
      const top = points[i].node >= 0 ? H.topHanging(points[i].node) : -1;
      if (top < 0) { core.push(i); continue; }
      if (!partOf.has(top)) partOf.set(top, { cutNode: H.parent[top], sights: [] });
      partOf.get(top).sights.push(i);
    }
    if (partOf.size) {
      const cutIndex = new Map();
      for (const p of partOf.values()) {
        if (p.cutNode === points[0].node) { p.cut = 0; continue; }
        if (!cutIndex.has(p.cutNode)) {
          const [la, lo] = state.graph.latlon(p.cutNode);
          points.push({ lat: la, lon: lo, node: p.cutNode, off: 0, isCut: true });
          w.push(0);
          cutIndex.set(p.cutNode, points.length - 1);
        }
        p.cut = cutIndex.get(p.cutNode);
      }
      d = buildMatrix(points);
      decomposition = { core, parts: [...partOf.values()].map((p) => ({ cut: p.cut, sights: p.sights })) };
    }
  }
  const t0 = performance.now();
  if (state.universal && state.randomized && (state.omega === undefined || state.omegaFor !== state.budget)) { state.omega = Math.random(); state.omegaFor = state.budget; }
  const plan = planRoute(0, ids, d, w, state.universal
    ? { mode: 'universal', B: state.budget, closed, randomized: state.randomized, omega: state.omega }
    : { mode: state.mode, B: state.budget, decomposition });
  plan.ms = Math.round(performance.now() - t0);
  plan.k = liked.length; plan.reach = reachable.length;
  plan.points = points; plan.d = d; plan.w = w;
  plan.decomposed = !!decomposition && plan.method === 'decomposed';
  if (decomposition) plan.parts = decomposition.parts.length;
  // Послідовність зупинок
  const seq = [0, ...plan.order];
  if (state.mode !== 'open' && plan.order.length) seq.push(0);
  plan.stops = seq;
  plan.legs = [];
  let total = 0;
  for (let i = 1; i < seq.length; i++) {
    const a = points[seq[i - 1]], b = points[seq[i]];
    const len = d[seq[i - 1]][seq[i]]; total += len;
    plan.legs.push({ from: seq[i - 1], to: seq[i], len, path: legPath(a, b) });
  }
  plan.total = total;
  state.plan = plan;
  return plan;
}

function routeMathHtml(p) {
  const ops = !p.phases && p.reach <= EXACT_LIMIT ? t('mathOps', { n: (2 ** p.reach * p.reach * p.reach).toLocaleString(numLocale()) }) : '';
  let html = `<p>${t('mathChosen', { k: p.k, r: p.reach, m: esc(t('method_' + p.method)), ops, ms: p.ms })}</p>`;
  if (p.parts) html += `<p>${t('mathParts', { n: p.parts })}</p>`;
  if (p.phases) {
    const list = p.phases.map((x) => `${x.last ? t('mathRest') + ' ' : ''}${fmtDist(x.budget)} (+${x.gained} ${t('mathPoints')})`).join(', ');
    html += `<p>${t('mathPhases', { list })}</p>`;
    if (p.randomized) html += `<p>${t('mathGuarRand', { r: fmtNum(p.r, 2), w: fmtNum(p.omega, 2) })}</p>`;
    else if (p.theta === 1) html += `<p>${t('mathGuarDetClosed', { b0: fmtDist(p.B0) })}</p>`;
    else html += `<p>${t('mathGuarDet', { r: fmtNum(p.r, 3), b0: fmtDist(p.B0), k: fmtNum(kappaOf(p.theta), 3) })}</p>`;
  }
  if (p.method === 'universal-heuristic') html += `<p>${t('mathHeurNote')}</p>`;
  html += `<p>${t('mathUb', { ub: p.ub, ret: state.mode !== 'open' ? t('mathUbRet') : '' })}</p>`;
  if (!state.graph) html += `<p>${t('mathApprox')}</p>`;
  return html;
}

function renderRoute() {
  const p = state.plan;
  if (!state.maps.route) state.maps.route = makeMap($('#routeMap'));
  const m = state.maps.route;
  if (state.routeLayer) state.routeLayer.remove();
  const layer = L.layerGroup().addTo(m); state.routeLayer = layer;
  const bounds = [];
  const inRoute = new Set(p.order);
  // обрані пам'ятки, що не ввійшли в маршрут, – блідо
  p.points.forEach((pt, i) => {
    if (i === 0 || pt.isCut || inRoute.has(i)) return;
    L.marker([pt.lat, pt.lon], { icon: numIcon('·', 'dim') }).bindTooltip(t('notFit', { name: loc(pt.sight, 'name') })).addTo(layer);
  });
  for (const leg of p.legs) { L.polyline(leg.path, { color: '#a4562a', weight: 5, opacity: .85 }).addTo(layer); bounds.push(...leg.path); }
  L.marker([p.points[0].lat, p.points[0].lon], { icon: numIcon('S', 'start') }).bindTooltip(t('start')).addTo(layer);
  let n = 0; const seen = new Set();
  for (const idx of p.order) {
    const pt = p.points[idx];
    if (!pt.sight || seen.has(idx)) continue; seen.add(idx);
    n++;
    L.marker([pt.lat, pt.lon], { icon: numIcon(n) }).bindTooltip(`${n}. ${loc(pt.sight, 'name')}`).addTo(layer);
  }
  m.invalidateSize(false); // контейнер міг змінити розмір, поки екран був прихований
  if (bounds.length) m.fitBounds(bounds, { padding: [24, 24], animate: false }); else m.setView([p.points[0].lat, p.points[0].lon], 15);

  const mins = Math.round((p.total / 1000) / WALK_KMH * 60);
  const nSights = seen.size;
  const upTo = p.phases ? t('sumUpTo') + ' ' : '';
  $('#routeSummary').innerHTML = nSights
    ? `<div class="sum"><div><b>${nSights}</b>${t('sumSights')}</div><div><b>${upTo}${fmtDist(p.total)}</b>${t('sumWalk')}</div><div><b>${t('sumMin', { m: mins })}</b>${t('sumMinSub')}</div><div><b>${p.value}</b>${t('sumPoints', { ub: p.ub })}</div></div>`
    : `<p>${t('noneFits', { d: fmtDist(state.budget) })}</p>`;
  $('#routeMath').innerHTML = routeMathHtml(p);
  const list = $('#routeList'); list.innerHTML = '';
  const seen2 = new Set(); let acc = 0; let phase = 0;
  if (p.phases && p.phases.length > 1) {
    const sep = document.createElement('li'); sep.className = 'phase-sep';
    sep.textContent = `1 · ${fmtDist(p.phases[0].budget)}`;
    list.appendChild(sep);
  }
  const lastPh = p.phases && p.phases.length > 1 ? p.phases[p.phases.length - 1] : null;
  const contFirst = lastPh && lastPh.cont && lastPh.order.length ? lastPh.order[0] : null;
  for (const leg of p.legs) {
    acc += leg.len;
    const pt = p.points[leg.to];
    const li = document.createElement('li');
    if (contFirst !== null && leg.to === contFirst && phase === p.phases.length - 2) {
      // хвіст відкритого маршруту йде далі без повернення на старт
      phase++;
      const sep = document.createElement('li'); sep.className = 'phase-sep';
      sep.textContent = `${phase + 1} · ${t('mathRest')} ${fmtDist(lastPh.budget)}`;
      list.appendChild(sep);
    }
    if (pt.sight && !seen2.has(leg.to)) {
      seen2.add(leg.to); li.value = seen2.size;
      li.innerHTML = `<b>${esc(loc(pt.sight, 'name'))}</b> <span class="badge ${pt.sight.level === 1 ? 'l1' : ''}">${LEVEL(pt.sight.level)}</span><div class="meta">${t('fromStart', { d: fmtDist(acc) })}</div>`;
    } else if (leg.to === 0) {
      li.innerHTML = `<b>${t('backToStart')}</b><div class="meta">${fmtDist(acc)}</div>`; li.style.listStyle = 'none';
      list.appendChild(li);
      phase++;
      if (p.phases && phase < p.phases.length) {
        const sep = document.createElement('li'); sep.className = 'phase-sep';
        sep.textContent = `${phase + 1} · ${p.phases[phase].last ? t('mathRest') + ' ' : ''}${fmtDist(p.phases[phase].budget)}`;
        list.appendChild(sep);
      }
      continue;
    } else continue;
    list.appendChild(li);
  }
  $('#startWalk').disabled = $('#startDemo').disabled = !nSights;
}

async function goRoute() {
  if (!state.liked.size) { toast(t('needOne')); return; }
  if (state.startChoice === 'gps' && !state.gpsPos) { toast(t('noGpsYet')); }
  $('#routeSummary').textContent = t('computing');
  show('route');
  await new Promise((r) => setTimeout(r, 30));
  computePlan();
  renderRoute();
}

// ---------- Картки ----------
let deckOrder = [], deckPos = 0;
function buildDeck() {
  const s0 = getStart();
  const undecided = state.sights.filter((s) => !state.decided.has(s.id));
  const pool = undecided.length ? undecided : state.sights;
  if (!undecided.length) state.decided.clear();
  deckOrder = pool.slice().sort((a, b) => a.level - b.level || haversine(s0.lat, s0.lon, a.lat, a.lon) - haversine(s0.lat, s0.lon, b.lat, b.lon));
  deckPos = 0; renderCard();
}
function renderCard() {
  const deck = $('#deck'); deck.innerHTML = '';
  $('#swipeProgress').textContent = t('progress', { i: Math.min(deckPos + 1, deckOrder.length), n: deckOrder.length, k: state.liked.size });
  const s = deckOrder[deckPos];
  if (!s) {
    deck.innerHTML = `<div class="card"><div class="body"><h3>${t('allSeen')}</h3><p>${t('allSeenHint')}</p></div></div>`;
    return;
  }
  const s0 = getStart();
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = `<div class="ph"><span class="attr"></span></div><span class="stamp yes">${t('stampYes')}</span><span class="stamp no">${t('stampNo')}</span>
    <div class="body"><h3>${esc(loc(s, 'name'))}</h3><span class="badge ${s.level === 1 ? 'l1' : ''}">${LEVEL(s.level)}</span>
    <span class="badge">${t('fromStartAir', { d: fmtDist(haversine(s0.lat, s0.lon, s.lat, s.lon)) })}</span><p>${esc(loc(s, 'description'))}</p></div>`;
  deck.appendChild(card);
  findPhoto(s).then((ph) => {
    if (!ph || !card.isConnected) return;
    $('.ph', card).style.backgroundImage = `url("${ph.url}")`;
    $('.attr', card).innerHTML = attribution(ph);
  });
  // жести: свайп вправо – цікаво, вліво – ні; рахується і довгий рух, і короткий швидкий
  let x0 = null, dx = 0, track = [];
  const DIST = 80, FLICK_DIST = 30, FLICK_SPEED = 0.45; // пікселі; пікселі за мілісекунду
  card.addEventListener('pointerdown', (e) => {
    if (e.target.closest('a') || (e.pointerType === 'mouse' && e.button !== 0)) return;
    x0 = e.clientX; dx = 0; track = [[e.timeStamp, e.clientX]];
    card.classList.add('dragging'); card.setPointerCapture(e.pointerId);
  });
  card.addEventListener('pointermove', (e) => {
    if (x0 === null) return; dx = e.clientX - x0;
    track.push([e.timeStamp, e.clientX]); while (track.length > 2 && e.timeStamp - track[0][0] > 120) track.shift();
    card.style.transform = `translateX(${dx}px) rotate(${dx / 18}deg)`;
    $('.stamp.yes', card).style.opacity = Math.max(0, dx / DIST);
    $('.stamp.no', card).style.opacity = Math.max(0, -dx / DIST);
  });
  const end = (e) => {
    if (x0 === null) return; x0 = null; card.classList.remove('dragging');
    const [t1, p1] = track[0] || [0, 0];
    const dt = e.timeStamp - t1, v = dt > 0 ? (e.clientX - p1) / dt : 0;
    const flick = e.type === 'pointerup' && Math.abs(dx) > FLICK_DIST && Math.abs(v) > FLICK_SPEED && Math.sign(v) === Math.sign(dx);
    if (dx > DIST || (flick && dx > 0)) swiped(true);
    else if (dx < -DIST || (flick && dx < 0)) swiped(false);
    else { card.style.transform = ''; $$('.stamp', card).forEach((st) => (st.style.opacity = 0)); }
  };
  card.addEventListener('pointerup', end); card.addEventListener('pointercancel', end);
}
function swiped(yes) {
  try { localStorage.setItem('kp.swiped', '1'); } catch {}
  $('#swipeHint').classList.add('hidden');
  if (navigator.vibrate) try { navigator.vibrate(12); } catch {}
  decide(yes);
}
function decide(yes) {
  const s = deckOrder[deckPos]; if (!s) return;
  const card = $('.card', $('#deck'));
  if (card) { card.style.transform = `translateX(${yes ? 500 : -500}px) rotate(${yes ? 20 : -20}deg)`; card.style.opacity = 0; }
  if (yes) state.liked.add(s.id); else state.liked.delete(s.id);
  state.decided.add(s.id);
  deckPos++; saveSettings(); if (state.updHome) state.updHome();
  setTimeout(renderCard, 180);
}
function undo() {
  if (deckPos === 0) return;
  deckPos--; const s = deckOrder[deckPos]; state.decided.delete(s.id); state.liked.delete(s.id); saveSettings(); renderCard();
}

// ---------- Прогулянка ----------
function navMap() {
  if (!state.maps.nav) state.maps.nav = makeMap($('#navMap'), undefined, 17);
  return state.maps.nav;
}
async function wakeLock() { try { if ('wakeLock' in navigator) state.wake = await navigator.wakeLock.request('screen'); } catch { /* немає */ } }
// система знімає блокування екрана, коли вкладка ховається; повертаємо його, якщо прогулянка триває
document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible' && state.nav) wakeLock(); });

function startWalk(demo) {
  const p = state.plan; if (!p || !p.legs.length) return;
  state.nav = { demo, legIdx: 0, visited: [], walked: 0, startTime: Date.now() };
  show('nav');
  const m = navMap();
  if (state.navLayer) state.navLayer.remove();
  state.navLayer = L.layerGroup().addTo(m);
  for (const leg of p.legs) L.polyline(leg.path, { color: '#a4562a', weight: 4, opacity: .35 }).addTo(state.navLayer);
  state.me = L.marker([p.points[0].lat, p.points[0].lon], { icon: L.divIcon({ className: '', html: '<div class="me"></div>', iconSize: [18, 18], iconAnchor: [9, 9] }), zIndexOffset: 1000 }).addTo(state.navLayer);
  const first = p.points[p.legs[0].to];
  const go = () => {
    speak(t('letsGo', { name: first.sight ? loc(first.sight, 'name') : t('start') }), { interrupt: true });
    if (!hasVoice()) toast(t('noVoice'), 4000);
    wakeLock();
    beginLeg();
    startTracking(demo);
  };
  // перед першою прогулянкою коротка історія міста, яку можна послухати або пропустити; далі вона є на сторінці «Про застосунок»
  let seen = null;
  try { seen = localStorage.getItem('kp.histSeen'); localStorage.setItem('kp.histSeen', '1'); } catch { /* немає сховища */ }
  if (seen) { go(); return; }
  modal(`<div class="txt"><h3>${t('histTitle')}</h3>${t('history').map((x) => `<p>${esc(x)}</p>`).join('')}</div>`, [
    { text: t('histListen'), keep: true, onClick: () => speak(t('history').join(' '), { interrupt: true }) },
    { text: t('histGo'), cls: 'primary', onClick: go },
  ]);
}
// стеження за GPS (або демо) вмикаємо лише тоді, коли перший відрізок уже побудовано
function startTracking(demo) {
  if (!state.nav) return;
  if (!demo) {
    if (!navigator.geolocation) { toast(t('gpsOffDemo')); state.nav.demo = true; }
    else state.nav.watch = navigator.geolocation.watchPosition(onPosition, onGpsError, { enableHighAccuracy: true, maximumAge: 1000, timeout: 20000 });
  }
  if (state.nav.demo) runDemo();
}
function currentLeg() { return state.plan.legs[state.nav.legIdx]; }
function legTarget(leg) {
  const pt = state.plan.points[leg.to];
  return { lat: pt.lat, lon: pt.lon, name: pt.sight ? loc(pt.sight, 'name') : t('start'), sight: pt.sight };
}
function beginLeg(path) {
  const leg = currentLeg();
  const tgt = legTarget(leg);
  state.nav.leg = new Leg(path || leg.path, tgt);
  state.nav.path = path || leg.path;
  if (state.activeLine) state.activeLine.remove();
  state.activeLine = L.polyline(state.nav.path, { color: '#1d6fe0', weight: 6, opacity: .9 }).addTo(state.navLayer);
  if (state.targetMarker) state.targetMarker.remove();
  state.targetMarker = L.marker([tgt.lat, tgt.lon], { icon: numIcon(tgt.sight ? state.nav.visited.length + 1 : 'S', tgt.sight ? '' : 'start') }).addTo(state.navLayer);
  $('#navTargetName').textContent = tgt.sight ? tgt.name : t('backToStart');
  navMap().invalidateSize(false);
  navMap().fitBounds(state.nav.path, { padding: [30, 30], maxZoom: 18 });
  state.nav.arriving = false;
  state.nav.demoI = 0;
}
// Тайм-аут, коли людина стоїть на місці, – звична річ: банер не чіпаємо, якщо координати вже були
function onGpsError(e) {
  if (!state.nav) return;
  if (e && e.code === 1) { $('#navBanner').textContent = t('gpsDenied'); toast(t('gpsDenied'), 6000); return; }
  if (!state.nav.lastPos && !state.nav.arriving) $('#navBanner').textContent = t('gpsWaiting');
}
function onPosition(p) {
  if (!state.nav || state.nav.demo) return;
  handlePos({ lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy, time: p.timestamp });
}
function handlePos(pos) {
  const nav = state.nav; if (!nav || nav.arriving || !nav.leg) return;
  if (nav.lastPos) nav.walked += Math.min(60, haversine(nav.lastPos.lat, nav.lastPos.lon, pos.lat, pos.lon));
  nav.lastPos = pos;
  state.me.setLatLng([pos.lat, pos.lon]);
  if (!nav.demo) navMap().panTo([pos.lat, pos.lon], { animate: true });
  const r = nav.leg.update(pos);
  $('#navBanner').textContent = r.banner;
  $('#navTargetDist').textContent = fmtDist(r.toTarget);
  if (r.say) speak(r.say);
  if (r.offRoute) reroute(pos);
  if (r.arrived) arrive();
}
function reroute(pos) {
  const g = state.graph; if (!g) { $('#navBanner').textContent = t('targetDir', { dir: compass(bearing(pos.lat, pos.lon, state.nav.leg.target.lat, state.nav.leg.target.lon)) }); return; }
  const a = { lat: pos.lat, lon: pos.lon }; const sn = g.snap(pos.lat, pos.lon, 800);
  if (!sn) return;
  a.node = sn.node; a.off = sn.dist;
  const tp = state.plan.points[currentLeg().to];
  const path = legPath(a, tp);
  speak(t('newPath'), { interrupt: true });
  beginLeg(path);
}
function arrive() {
  const nav = state.nav; nav.arriving = true;
  const leg = currentLeg(); const tgt = legTarget(leg);
  if (tgt.sight && nav.visited.includes(tgt.sight)) { nextLeg(); return; } // уже бачили на попередньому етапі
  if (tgt.sight) {
    nav.visited.push(tgt.sight);
    const s = tgt.sight;
    const name = loc(s, 'name');
    const body = loc(s, 'audioText') || loc(s, 'description');
    const text = `${name}. ${body}`;
    modal(`<div class="ph"><span class="attr"></span></div><div class="txt"><h3>${esc(name)}</h3><span class="badge ${s.level === 1 ? 'l1' : ''}">${LEVEL(s.level)}</span><p>${esc(body)}</p></div>`, [
      { text: t('listen'), keep: true, onClick: () => speak(text, { interrupt: true }) },
      { text: t('stop'), keep: true, onClick: () => stopAll() },
      { text: nav.legIdx + 1 < state.plan.legs.length ? t('next') : t('finish'), cls: 'primary', onClick: () => { stopAll(); nextLeg(); } },
    ]);
    findPhoto(s).then((ph) => { if (!ph) return; const box = $('#modalBody .ph'); if (box) { box.style.backgroundImage = `url("${ph.url}")`; $('.attr', box).innerHTML = attribution(ph); } });
    const file = getLang() === 'en' ? s.audio_en : s.audio;
    if (file) { try { const a = new Audio(file); state.audio = a; const pr = a.play(); if (pr && pr.catch) pr.catch(() => speak(text, { interrupt: true })); } catch { speak(text, { interrupt: true }); } } else speak(text, { interrupt: true });
  } else {
    const more = nav.legIdx + 1 < state.plan.legs.length;
    // наступний етап універсального маршруту
    let nextBudget = null;
    if (more && state.plan.phases) {
      const done = state.plan.legs.slice(0, nav.legIdx + 1).filter((l) => l.to === 0).length;
      const ph = state.plan.phases[done];
      if (ph) nextBudget = ph.budget;
    }
    speak(more ? t('sayAtStartMore') : t('sayAtStartEnd'), { interrupt: true });
    modal(`<div class="txt"><h3>${t('atStartTitle')}</h3><p>${more ? t('atStartMore', { d: fmtDist(nextBudget || 0) }) : t('atStartEnd')}</p></div>`, more
      ? [{ text: t('finish'), onClick: finishWalk }, { text: t('nextPhase'), cls: 'primary', onClick: nextLeg }]
      : [{ text: t('done'), cls: 'primary', onClick: finishWalk }]);
  }
}
function nextLeg() {
  const nav = state.nav; if (!nav) return;
  nav.legIdx++;
  if (nav.legIdx >= state.plan.legs.length) { finishWalk(); return; }
  beginLeg();
  const tg = legTarget(currentLeg());
  $('#navBanner').textContent = tg.sight ? tg.name + ' · ' + fmtDist(currentLeg().len) : t('backToStart');
  if (tg.sight && nav.visited.includes(tg.sight)) return; // проходимо повз уже побачену пам'ятку
  speak(tg.sight ? t('nextStop', { name: tg.name, d: sayDist(currentLeg().len) }) : t('goBackStart'));
}
function finishWalk() {
  const nav = state.nav; if (!nav) return;
  if (nav.watch !== undefined) navigator.geolocation.clearWatch(nav.watch);
  clearInterval(nav.demoTimer); stopAll();
  try { state.wake && state.wake.release(); } catch { /* ignore */ }
  const pts = nav.visited.reduce((a, s) => a + weightOf(s), 0);
  $('#finishText').innerHTML = `<p>${t('finishText', { n: nav.visited.length, p: pts, d: fmtDist(nav.demo ? state.plan.legs.slice(0, nav.legIdx + 1).reduce((a, l) => a + l.len, 0) : nav.walked) })}</p>` +
    (nav.visited.length ? `<ol>${nav.visited.map((s) => `<li>${esc(loc(s, 'name'))}</li>`).join('')}</ol>` : '');
  state.nav = null;
  show('finish', { replace: true });
}
function runDemo() {
  const nav = state.nav; const STEP = 9;
  nav.demoTimer = setInterval(() => {
    if (!state.nav || nav.arriving) return;
    const path = nav.path; // пересуваємося вздовж поточної ламаної
    if (!path || !path.length) return;
    if (!nav.demoSeg) nav.demoSeg = { i: 0, t: 0 };
    if (nav.demoPath !== path) { nav.demoPath = path; nav.demoSeg = { i: 0, t: 0 }; }
    let { i, t } = nav.demoSeg; let left = STEP;
    while (i < path.length - 1 && left > 0) {
      const segLen = haversine(path[i][0], path[i][1], path[i + 1][0], path[i + 1][1]);
      const rem = segLen * (1 - t);
      if (rem > left) { t += left / Math.max(segLen, 1e-6); left = 0; } else { left -= rem; i++; t = 0; }
    }
    nav.demoSeg = { i, t };
    const a = path[Math.min(i, path.length - 1)], b = path[Math.min(i + 1, path.length - 1)];
    handlePos({ lat: a[0] + (b[0] - a[0]) * t, lon: a[1] + (b[1] - a[1]) * t, acc: 5, time: Date.now(), demo: true });
  }, 350);
}

// ---------- Редактор ----------
function editorMap() {
  if (!state.maps.edit) {
    state.maps.edit = makeMap($('#editMap'), undefined, 14);
    state.maps.edit.on('click', (e) => {
      const f = $('#edForm');
      if (f) { $('[name=lat]', f).value = e.latlng.lat.toFixed(6); $('[name=lon]', f).value = e.latlng.lng.toFixed(6); toast(t('coordsFromMap')); }
      else openForm(null, { lat: +e.latlng.lat.toFixed(6), lon: +e.latlng.lng.toFixed(6) });
    });
  }
  return state.maps.edit;
}
function renderEditor() {
  const m = editorMap();
  if (state.editLayer) state.editLayer.remove();
  state.editLayer = L.layerGroup().addTo(m);
  const q = ($('#edFilter').value || '').toLowerCase();
  const list = $('#edList'); list.innerHTML = '';
  const pts = [];
  for (const s of state.data.sights) {
    pts.push([s.lat, s.lon]);
    L.marker([s.lat, s.lon], { icon: numIcon(s.id, s.enabled === false ? 'dim' : '') }).bindTooltip(loc(s, 'name')).on('click', () => openForm(s)).addTo(state.editLayer);
    if (q && !s.name.toLowerCase().includes(q) && !(s.name_en || '').toLowerCase().includes(q)) continue;
    const sn = state.snaps.get(s.id);
    const row = document.createElement('div');
    row.className = 'edrow' + (s.enabled === false ? ' off' : '');
    row.innerHTML = `<span class="badge">${s.id}</span><span class="nm">${esc(loc(s, 'name'))} <span class="badge">${t('edLevel', { l: s.level })}</span>${state.graph && (!sn || sn.dist > 120) ? `<div class="warn">${t('edFar')}</div>` : ''}</span><button class="small">${t('edChange')}</button>`;
    $('button', row).onclick = () => openForm(s);
    list.appendChild(row);
  }
  if (pts.length && !state.editFitted) { m.fitBounds(pts, { padding: [20, 20] }); state.editFitted = true; }
}
function openForm(s, preset = {}) {
  const isNew = !s;
  const v = s || { id: nextId(state.data.sights), name: '', level: 3, enabled: true, lat: preset.lat ?? '', lon: preset.lon ?? '', type: '', wlm: '', photo: '', description: '', audioText: '' };
  const fld = (n, label, val, type = 'text', extra = '') => `<label>${label}</label><input type="${type}" name="${n}" value="${esc(val ?? '')}" ${extra}>`;
  const area = (n, label, val) => `<label>${label}</label><textarea name="${n}">${esc(val ?? '')}</textarea>`;
  modal(`<form id="edForm" class="form txt" onsubmit="return false">
    <h3>${isNew ? t('edNew') : t('edNo', { id: v.id })}</h3>
    ${fld('name', t('fName'), v.name, 'text', 'required')}
    ${fld('name_en', t('fNameEn'), v.name_en)}
    <div class="two"><div><label>${t('fLevel')}</label><select name="level">${[1, 2, 3].map((l) => `<option value="${l}" ${+v.level === l ? 'selected' : ''}>${l} – ${LEVEL(l)}</option>`).join('')}</select></div>
    <div><label>${t('fShow')}</label><select name="enabled"><option value="1" ${v.enabled !== false ? 'selected' : ''}>${t('fYes')}</option><option value="0" ${v.enabled === false ? 'selected' : ''}>${t('fNo')}</option></select></div></div>
    <div class="two"><div>${fld('lat', t('fLat'), v.lat, 'number', 'step="0.000001"')}</div><div>${fld('lon', t('fLon'), v.lon, 'number', 'step="0.000001"')}</div></div>
    <p class="hint">${t('fCoordHint')}</p>
    ${area('description', t('fDesc'), v.description)}
    ${area('description_en', t('fDescEn'), v.description_en)}
    ${area('audioText', t('fAudio'), v.audioText)}
    ${area('audioText_en', t('fAudioEn'), v.audioText_en)}
    <div class="two"><div>${fld('type', t('fType'), v.type)}</div><div>${fld('wlm', t('fWlm'), v.wlm, 'text', 'placeholder="68-104-0059"')}</div></div>
    ${fld('photo', t('fPhoto'), v.photo, 'url')}
    <div class="two"><div>${fld('photoAuthor', t('fPhotoAuthor'), v.photoAuthor)}</div><div>${fld('photoLicense', t('fPhotoLicense'), v.photoLicense)}</div></div>
    ${fld('audio', t('fAudioFile'), v.audio, 'url')}
  </form>`, [
    { text: t('myPlace'), keep: true, onClick: () => navigator.geolocation && navigator.geolocation.getCurrentPosition((p) => { $('#edForm [name=lat]').value = p.coords.latitude.toFixed(6); $('#edForm [name=lon]').value = p.coords.longitude.toFixed(6); }) },
    ...(isNew ? [] : [{ text: t('del'), cls: 'danger', onClick: () => { if (confirm(t('confirmDel', { name: v.name }))) { state.data.sights = state.data.sights.filter((x) => x.id !== v.id); commitEdit(); } } }]),
    { text: t('cancel'), onClick: () => {} },
    { text: t('save'), cls: 'primary', keep: true, onClick: () => {
      const f = $('#edForm'); const val = (n) => $(`[name=${n}]`, f).value.trim();
      const lat = parseFloat(val('lat')), lon = parseFloat(val('lon'));
      if (!val('name') || !isFinite(lat) || !isFinite(lon)) { toast(t('needNameCoords')); return; }
      const rec = { ...(s || {}), id: v.id, name: val('name'), name_en: val('name_en'), level: +val('level'), enabled: val('enabled') === '1', lat: +lat.toFixed(6), lon: +lon.toFixed(6),
        description: val('description'), description_en: val('description_en'), audioText: val('audioText'), audioText_en: val('audioText_en'),
        type: val('type'), wlm: val('wlm'), photo: val('photo'), photoAuthor: val('photoAuthor'), photoLicense: val('photoLicense'), audio: val('audio') };
      for (const k of Object.keys(rec)) if (rec[k] === '') delete rec[k];
      if (isNew) state.data.sights.push(rec); else state.data.sights = state.data.sights.map((x) => (x.id === v.id ? rec : x));
      closeModal(); commitEdit();
    } },
  ], 'editing');
}
function commitEdit() {
  state.data.localEdited = true; saveLocal(state.data); refreshSights();
  if (state.graph) {
    if (!bboxContains(state.graph.raw.bbox, state.data.sights)) toast(t('outOfGraph'), 5000);
    resnap();
  }
  renderEditor(); toast(t('savedLocal'));
}

// ---------- Мова ----------
function renderAbout() {
  $('#aboutText').innerHTML = t('about').map((p) => `<p>${esc(p)}</p>`).join('') + `<h3>${t('histAbout')}</h3>` + t('history').map((p) => `<p>${esc(p)}</p>`).join('');
}
function relabel() {
  applyI18n();
  if (state.updHome) state.updHome();
  updateStartUI();
  $('#graphStatus').textContent = graphStatusText();
  renderAbout();
  if ($('#swipe').classList.contains('active')) renderCard();
  if (state.plan) state.routeStale = true;
  if ($('#route').classList.contains('active') && state.plan) { renderRoute(); state.routeStale = false; }
  if ($('#editor').classList.contains('active')) renderEditor();
}

// ---------- Запуск ----------
function wire() {
  $$('[data-go]').forEach((b) => (b.onclick = () => {
    if (b.dataset.go === 'home' && state.nav) return;
    if (b.classList.contains('back')) goBack(b.dataset.go); else show(b.dataset.go, { replace: b.dataset.go === 'home' });
  }));
  const upd = () => {
    const km = state.budget / 1000;
    const kmTxt = km.toFixed(2).replace(/0$/, '').replace('.', getLang() === 'en' ? '.' : ',');
    $('#budgetTitle').textContent = state.universal ? t('atMost') : t('howFar');
    $('#budgetLabel').textContent = `${kmTxt} ${t('unitKm')} · ${t('walkMin', { m: Math.round(km / WALK_KMH * 60) })}`;
    $$('#knowSeg button').forEach((b) => b.classList.toggle('on', (b.dataset.know === '0') === state.universal));
    $$('#modeSeg button').forEach((b) => b.classList.toggle('on', b.dataset.mode === state.mode));
    $('#randomRow').classList.toggle('hidden', !state.universal);
    $('#randomBox').checked = state.randomized;
    const closed = state.mode !== 'open';
    let hint;
    if (!state.universal) hint = closed ? t('hintClosed') : t('hintOpen');
    else if (state.randomized) hint = closed ? t('hintUniRandomClosed') : t('hintUniRandomOpen');
    else hint = closed ? t('hintUniClosed') : t('hintUniOpen');
    $('#modeHint').textContent = hint;
    $('#goRoute').textContent = t('fromChosen', { n: state.liked.size });
    $$('#langSeg button').forEach((b) => b.classList.toggle('on', b.dataset.lang === getLang()));
  };
  state.updHome = upd;
  $('#budget').value = state.budget;
  $('#budget').oninput = (e) => { state.budget = +e.target.value; upd(); saveSettings(); };
  $$('#modeSeg button').forEach((b) => (b.onclick = () => { state.mode = b.dataset.mode; upd(); saveSettings(); }));
  $$('#knowSeg button').forEach((b) => (b.onclick = () => { state.universal = b.dataset.know === '0'; upd(); saveSettings(); }));
  $('#randomBox').onchange = (e) => { state.randomized = e.target.checked; state.omega = undefined; upd(); saveSettings(); };
  $$('#langSeg button').forEach((b) => (b.onclick = () => { setLang(b.dataset.lang); relabel(); }));
  $$('#startSeg button').forEach((b) => (b.onclick = () => {
    state.startChoice = b.dataset.start; saveSettings(); updateStartUI();
    if (state.startChoice === 'gps') requestGPS();
    if (state.startChoice === 'map') {
      show('pickStart');
      if (!state.maps.pick) {
        state.maps.pick = makeMap($('#pickMap'));
        state.maps.pick.on('click', (e) => { state.mapStart = { lat: e.latlng.lat, lon: e.latlng.lng }; saveSettings(); updateStartUI(); goBack(); toast(t('startChosen')); });
      }
    }
  }));
  upd(); updateStartUI();
  $('#goSwipe').onclick = () => {
    let seen = false; try { seen = localStorage.getItem('kp.swiped') === '1'; } catch {}
    $('#swipeHint').classList.toggle('hidden', seen);
    show('swipe'); buildDeck();
  };
  $('#quickPick').onclick = () => { state.sights.forEach((s) => { if (s.level <= 2) state.liked.add(s.id); }); saveSettings(); upd(); goRoute(); };
  $('#goRoute').onclick = goRoute;
  $('#swipeDone').onclick = goRoute;
  $('#btnYes').onclick = () => decide(true);
  $('#btnNo').onclick = () => decide(false);
  $('#btnUndo').onclick = undo;
  document.addEventListener('keydown', (e) => { if (!$('#swipe').classList.contains('active')) return; if (e.key === 'ArrowRight') decide(true); if (e.key === 'ArrowLeft') decide(false); });
  $('#startWalk').onclick = () => startWalk(false);
  $('#startDemo').onclick = () => startWalk(true);
  $('#navSkip').onclick = () => { stopAll(); nextLeg(); };
  $('#navStop').onclick = finishWalk;
  $('#navGmaps').onclick = () => { const t = state.nav && state.nav.leg.target; if (t) window.open(`https://www.google.com/maps/dir/?api=1&destination=${t.lat},${t.lon}&travelmode=walking`, '_blank'); };
  $('#openEditor').onclick = (e) => { e.preventDefault(); show('editor'); renderEditor(); };
  $('#openAbout').onclick = (e) => { e.preventDefault(); renderAbout(); show('about'); };
  $('#edFilter').oninput = renderEditor;
  $('#edAdd').onclick = () => openForm(null, (() => { const c = editorMap().getCenter(); return { lat: +c.lat.toFixed(6), lon: +c.lng.toFixed(6) }; })());
  $('#edExport').onclick = () => download('sights.json', exportJSON(state.data));
  $('#edReset').onclick = async () => { if (!confirm(t('confirmReset'))) return; resetLocal(); state.data = await loadData(); refreshSights(); resnap(); renderEditor(); toast(t('resetDone')); };
  $('#edImport').onchange = async (e) => {
    const f = e.target.files[0]; if (!f) return;
    const text = await f.text();
    try {
      let sights;
      if (/\.json$/i.test(f.name) || text.trim().startsWith('{')) { const j = JSON.parse(text); sights = j.sights || j; if (j.levelWeights) state.data.levelWeights = j.levelWeights; if (j.defaultStart) state.data.defaultStart = j.defaultStart; }
      else sights = parseCSV(text);
      if (!Array.isArray(sights) || !sights.length) throw new Error(t('noSightsInFile'));
      if (!confirm(t('confirmReplace', { a: state.data.sights.length, b: sights.length }))) return;
      state.data.sights = sights; commitEdit();
    } catch (err) { toast(t('readFail', { e: err.message }), 5000); }
    e.target.value = '';
  };
  $('#edGraph').onclick = async () => { toast(t('graphLoadingToast')); await loadGraph(true); renderEditor(); toast(state.graph ? t('graphUpdated') : t('graphNotUpdated')); };
  $('#edGraphSave').onclick = () => { if (!state.graph) { toast(t('graphNotYet')); return; } download('graph.json', JSON.stringify(state.graph.raw)); };
}

async function init() {
  if ('serviceWorker' in navigator && location.protocol.startsWith('http')) navigator.serviceWorker.register('sw.js').catch(() => {});
  initSpeech();
  setLang(getLang());
  applyI18n();
  loadSettings();
  state.data = await loadData();
  refreshSights();
  wire();
  renderAbout();
  const h = location.hash.slice(1);
  show(['editor', 'about'].includes(h) ? h : 'home');
  if (h === 'editor') renderEditor();
  if (state.startChoice === 'gps') requestGPS();
  await loadGraph();
  if ($('#editor').classList.contains('active')) renderEditor();
}
init();
window.__kp = state; // для налагодження й тестів
