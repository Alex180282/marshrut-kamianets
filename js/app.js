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
  liked: new Set(), decided: new Set(), budget: 3000, timeKey: '60', mode: 'closed', universal: false, randomized: false, startChoice: 'default',
  gpsPos: null, mapStart: null,
  graph: null, snaps: new Map(), dij: new Map(),
  plan: null, nav: null, maps: {},
};

// Час прогулянки замість кілометрів: 4 км/год ходьби й близько чверті часу на зупинки біля пам'яток
const TIMES = [
  { key: '30', budget: 1500 }, { key: '60', budget: 3000 }, { key: '120', budget: 6000 },
  { key: 'any', budget: 6000, universal: true },
];
function setTime(key) {
  const o = TIMES.find((x) => x.key === key) || TIMES[1];
  state.timeKey = o.key; state.budget = o.budget; state.universal = !!o.universal;
  saveSettings();
}
const timeName = (o, compact) => t({ 30: 't30', 60: 't60', 120: 't120', any: compact ? 'tAnyShort' : 'tAny' }[o.key]);
function renderTimes(box, compact, onPick) {
  box.innerHTML = TIMES.map((o) => `<button data-time="${o.key}" class="${o.key === state.timeKey ? 'on' : ''}"><b>${esc(timeName(o, compact))}</b>${compact ? '' : `<small>${esc(o.universal ? t('tAnySub') : '≈ ' + fmtDist(o.budget))}</small>`}</button>`).join('');
  $$('button', box).forEach((b) => (b.onclick = () => { if (b.dataset.time === state.timeKey) return; setTime(b.dataset.time); renderTimes(box, compact, onPick); onPick && onPick(); }));
}
function sightsWord(n) {
  if (getLang() === 'en') return n === 1 ? t('sights1') : t('sights5');
  const a = n % 10, b = n % 100;
  if (a === 1 && b !== 11) return t('sights1');
  if (a >= 2 && a <= 4 && (b < 12 || b > 14)) return t('sights2');
  return t('sights5');
}

function histLabel() { $('#histPlay').textContent = state.histOn ? '\u25A0 ' + t('stop') : '\u25B6 ' + t('histPill'); }
function histOff() { if (state.histOn) { state.histOn = false; histLabel(); } }
// підказка навігації важливіша за розповідь про місто: якщо історія звучить, вона замовкає
function sayNav(text, opts = {}) { if (state.histOn) { histOff(); opts = { ...opts, interrupt: true }; } speak(text, opts); }
function stopAll() { try { if (state.audio) { state.audio.pause(); state.audio = null; } } catch { /* ignore */ } stopSpeech(); }
// ---------- Загальне ----------
// Екрани записуються в історію браузера, тож системна кнопка «Назад» на телефоні веде на попередній екран, а не закриває застосунок.
let depth = 0;
function show(id, { replace = false, fromHistory = false } = {}) {
  const cur = $('.screen.active')?.id;
  $$('.screen').forEach((s) => s.classList.toggle('active', s.id === id));
  if (id === 'route' && state.plan && (state.needReplan || state.routeStale)) {
    if (state.needReplan) { state.needReplan = false; computePlan(); }
    state.routeStale = false; renderRoute();
  }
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
function modal(html, buttons, cls = '', onDismiss = null) {
  state.modalDismiss = onDismiss;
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
function closeModal() { $('#modal').classList.add('hidden'); state.modalDismiss = null; }
function goBack(fallback = 'home') { if (depth > 0) history.back(); else show(fallback, { replace: true }); }
function askStop() {
  modal(`<div class="txt"><h3>${t('stopAsk')}</h3></div>`, [{ text: t('keepWalking'), cls: 'primary' }, { text: t('finish'), cls: 'danger', onClick: finishWalk }]);
}
window.addEventListener('popstate', (e) => {
  const cur = $('.screen.active')?.id || 'home';
  // відкрита картка чи інше вікно: «Назад» закриває його, а екран лишається
  if (!$('#modal').classList.contains('hidden')) { const d = state.modalDismiss; closeModal(); history.pushState({ screen: cur, depth }, '', '#' + cur); if (d) d(); return; }
  // під час прогулянки «Назад» не виходить з неї, а питає
  if (state.nav) { history.pushState({ screen: 'nav', depth }, '', '#nav'); askStop(); return; }
  const st = e.state || { screen: location.hash.slice(1) || 'home', depth: 0 };
  depth = st.depth || 0;
  let id = $('#' + st.screen) ? st.screen : 'home';
  if (id === 'nav' || (id === 'route' && !state.plan)) id = state.plan ? 'route' : 'home';
  if (id === 'about') renderAbout();
  if (id === 'swipe') { if (!deckOrder.length) buildDeck(); else renderCard(); }
  show(id, { fromHistory: id === st.screen, replace: id !== st.screen });
  if (id === 'editor') renderEditor();
});
function weightOf(s) { const lw = state.data.levelWeights || { 1: 3, 2: 2, 3: 1 }; return +lw[s.level] || 1; }
function saveSettings() {
  localStorage.setItem('kp.settings', JSON.stringify({ autoSel: !!state.autoSel, timeKey: state.timeKey, budget: state.budget, mode: state.mode, universal: state.universal, randomized: state.randomized, startChoice: state.startChoice, liked: [...state.liked], decided: [...state.decided], mapStart: state.mapStart }));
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
    state.autoSel = !!s.autoSel;
    // старі налаштування в кілометрах переводимо в найближчий варіант часу
    const key = s.timeKey || (state.universal ? 'any' : TIMES.filter((o) => !o.universal).reduce((a, o) => (Math.abs(o.budget - state.budget) < Math.abs(a.budget - state.budget) ? o : a)).key);
    const o = TIMES.find((x) => x.key === key) || TIMES[1];
    state.timeKey = o.key; state.budget = o.budget; state.universal = !!o.universal;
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
  const c = $('#startChip');
  if (c) c.textContent = state.startChoice === 'gps' && !state.gpsPos ? t('waitGps') : t('startChip', { name: getStart().name });
}
function requestGPS(done) {
  if (!navigator.geolocation) { toast(t('noGeo')); state.startChoice = 'default'; updateStartUI(); return; }
  navigator.geolocation.getCurrentPosition((p) => {
    state.gpsPos = { lat: p.coords.latitude, lon: p.coords.longitude, acc: p.coords.accuracy };
    const d0 = haversine(state.gpsPos.lat, state.gpsPos.lon, 48.6755, 26.5727);
    if (d0 > 8000) toast(t('farAway'), 4000);
    updateStartUI(); done && done();
  }, () => { toast(t('gpsFail')); state.startChoice = 'default'; saveSettings(); updateStartUI(); done && done(); }, { enableHighAccuracy: true, timeout: 15000 });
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
      state.graphStatus = 'graphFail'; st.textContent = t('graphFail'); toast(t('graphFail'), 5000);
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
  let dropped = 0;
  p.points.forEach((pt, i) => {
    if (i === 0 || pt.isCut || inRoute.has(i)) return;
    dropped++;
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

  // одним рядком: скільки, як далеко, скільки часу
  const mins = Math.round((p.total / 1000) / WALK_KMH * 60);
  const nSights = seen.size;
  const upTo = p.phases ? t('sumUpTo') + ' ' : '';
  $('#routeSummary').innerHTML = nSights
    ? `<b>${nSights}</b> ${sightsWord(nSights)} · <b>${upTo}${fmtDist(p.total)}</b> · ${t('sumMin', { m: mins })}${dropped ? `<div class="dropped">${t('notFitLine', { n: dropped })}</div>` : ''}`
    : `<p>${t('noneFitsTime')}</p>`;
  // час, старт і повернення змінюються тут же, одним дотиком
  renderTimes($('#routeTime'), true, () => { if (state.autoSel) { state.liked.clear(); autoPick(); } replan(); });
  updateStartUI();
  $('#loopChip').textContent = state.mode === 'open' ? t('loopNo') : t('loopYes');
  $('#loopChip').classList.toggle('on', state.mode !== 'open');
  renderNear(p);
  $('#routeMath').innerHTML = routeMathHtml(p);
  $('#randomRow').classList.toggle('hidden', !state.universal);
  $('#randomBox').checked = state.randomized;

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
      seen2.add(leg.to);
      li.innerHTML = `<span class="no">${seen2.size}</span><div class="st"><b>${esc(loc(pt.sight, 'name'))}</b><div class="meta">${t('fromStart', { d: fmtDist(acc) })}</div></div><button class="x" data-id="${pt.sight.id}" title="${esc(t('removeStop'))}" aria-label="${esc(t('removeStop'))}">&#10005;</button>`;
    } else if (leg.to === 0) {
      li.className = 'ret';
      li.innerHTML = `<span class="no">S</span><div class="st"><b>${t('backToStart')}</b><div class="meta">${fmtDist(acc)}</div></div>`;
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
  $$('#routeList .x').forEach((b) => (b.onclick = () => {
    const s = state.byId.get(+b.dataset.id); state.liked.delete(s.id); state.decided.add(s.id); state.autoSel = false; saveSettings();
    toast(t('removed', { name: loc(s, 'name') })); replan();
  }));
  $('#startWalk').disabled = $('#startDemo').disabled = !nSights || !!state.gpsWaiting;
}

// Пам'ятки біля вже побудованого маршруту, які ще влазять у вибраний час.
// Спершу грубий відбір за прямою відстанню, потім найдешевша вставка за реальним графом вулиць.
function nearCandidates(p) {
  const idx = p.stops.slice(); if (idx.length < 2) idx.push(0);
  const seq = idx.map((i) => p.points[i]);
  const remain = state.budget - p.total; if (remain < 40) return [];
  // f(точка маршруту) – відстань від кандидата до цієї точки
  const cheapest = (f) => {
    let best = Infinity;
    for (let i = 1; i < seq.length; i++) { const ex = f(seq[i - 1]) + f(seq[i]) - p.d[idx[i - 1]][idx[i]]; if (ex < best) best = ex; }
    if (state.mode === 'open') best = Math.min(best, f(seq[seq.length - 1]));
    return best;
  };
  const airTo = (s) => (a) => haversine(a.lat, a.lon, s.lat, s.lon) * DETOUR;
  const rough = [];
  for (const s of state.sights) {
    if (state.liked.has(s.id) || state.decided.has(s.id)) continue; // обрані вже в маршруті, відхилені турист не хоче
    const ex = cheapest(airTo(s));
    if (ex <= remain * 1.6) rough.push({ s, ex });
  }
  rough.sort((a, b) => weightOf(b.s) / Math.max(b.ex, 60) - weightOf(a.s) / Math.max(a.ex, 60));
  const g = state.graph, out = [];
  for (const r of rough.slice(0, 18)) {
    let extra = r.ex;
    const sn = state.snaps.get(r.s.id);
    if (g && sn) {
      const dj = dijFrom(sn.node), air = airTo(r.s);
      extra = cheapest((a) => (a.node === undefined || a.node < 0 || !isFinite(dj.dist[a.node]) ? air(a) : dj.dist[a.node] + sn.dist + (a.off || 0)));
    }
    if (extra <= remain) out.push({ s: r.s, extra, score: weightOf(r.s) / Math.max(extra, 60) });
  }
  return out.sort((a, b) => b.score - a.score).slice(0, 8);
}
function renderNear(p) {
  const list = nearCandidates(p);
  $('#nearBox').classList.toggle('hidden', !list.length);
  const row = $('#nearRow'); row.innerHTML = '';
  for (const c of list) {
    const b = document.createElement('button'); b.className = 'near-card';
    b.setAttribute('aria-label', t('addNear', { name: loc(c.s, 'name') }));
    b.innerHTML = `<span class="nph"></span><span class="nname">${esc(loc(c.s, 'name'))}</span><span class="nplus">${t('plusMin', { m: Math.max(1, Math.round(c.extra / 1000 / WALK_KMH * 60)) })}</span>`;
    b.onclick = () => {
      const id = c.s.id, name = loc(c.s, 'name');
      state.liked.add(id); state.decided.add(id); state.autoSel = false; saveSettings();
      // показуємо «Додано» лише тоді, коли пам'ятка справді ввійшла в новий маршрут
      replan(() => {
        if (state.plan.order.some((i) => state.plan.points[i].sight && state.plan.points[i].sight.id === id)) { toast(t('added', { name })); return; }
        state.liked.delete(id); saveSettings(); toast(t('didNotFit', { name })); replan();
      });
    };
    row.appendChild(b);
    findPhoto(c.s).then((ph) => { if (ph && b.isConnected) $('.nph', b).style.backgroundImage = `url("${ph.url}")`; });
  }
}
function replan(after) {
  if (!state.liked.size) { if (state.updHome) state.updHome(); goBack('home'); return; }
  $('#routeSummary').textContent = t('computing');
  setTimeout(() => { computePlan(); pruneAuto(); renderRoute(); if (state.updHome) state.updHome(); if (after) after(); }, 20);
}
// Автоматичний вибір («маршрут з головних») лишає обраними лише ті пам'ятки, що ввійшли в маршрут.
// Якщо змінили час, вибір робиться заново з усіх головних.
function pruneAuto() {
  if (!state.autoSel || !state.plan) return;
  const inPlan = new Set(state.plan.order.map((i) => state.plan.points[i].sight && state.plan.points[i].sight.id).filter(Boolean));
  if (inPlan.size && inPlan.size < state.liked.size) { state.liked = inPlan; saveSettings(); computePlan(); }
}
function autoPick() { deckPool(false).forEach((s) => state.liked.add(s.id)); state.autoSel = true; saveSettings(); }
function replanLater() { if (state.nav || !$('#route').classList.contains('active')) state.needReplan = true; else replan(); }
function chooseStart() {
  const pick = (c) => () => {
    if (c === 'default') { state.startChoice = c; saveSettings(); updateStartUI(); replan(); }
    if (c === 'gps') {
      state.startChoice = c; saveSettings(); state.gpsWaiting = true; updateStartUI();
      $('#startWalk').disabled = $('#startDemo').disabled = true;
      requestGPS(() => { state.gpsWaiting = false; replanLater(); });
    }
    if (c === 'map') {
      show('pickStart');
      if (!state.maps.pick) {
        state.maps.pick = makeMap($('#pickMap'));
        state.maps.pick.on('click', (e) => { state.startChoice = 'map'; state.mapStart = { lat: e.latlng.lat, lon: e.latlng.lng }; saveSettings(); updateStartUI(); state.needReplan = true; goBack('route'); toast(t('startChosen')); });
      }
    }
  };
  modal(`<div class="txt"><h3>${t('whereStart')}</h3></div>`, ['default', 'gps', 'map'].map((c) => ({
    text: t({ default: 'startDefault', gps: 'startGps', map: 'startMap' }[c]), cls: state.startChoice === c ? 'primary' : '', onClick: pick(c),
  })).concat([{ text: t('cancel') }]));
}

async function goRoute() {
  if (!state.liked.size) { toast(t('needOne')); return; }
  $('#routeSummary').textContent = t('computing');
  show('route');
  await new Promise((r) => setTimeout(r, 30));
  computePlan(); pruneAuto();
  renderRoute();
  if (state.updHome) state.updHome();
}

// ---------- Картки ----------
// Спершу лише головні й варті уваги пам'ятки, до яких можна дійти за вибраний час; решта – окремою колодою
let deckOrder = [], deckPos = 0, deckExtra = false;
const airDist = (s) => { const s0 = getStart(); return haversine(s0.lat, s0.lon, s.lat, s.lon) * DETOUR; };
const fitsTime = (s) => (state.mode === 'open' ? 1 : 2) * airDist(s) <= state.budget;
const deckPool = (extra) => state.sights.filter((s) => (extra ? s.level >= 3 : s.level <= 2) && fitsTime(s));
function buildDeck(extra = false) {
  deckExtra = extra;
  let pool = deckPool(extra);
  const undecided = pool.filter((s) => !state.decided.has(s.id));
  if (undecided.length) pool = undecided; else pool.forEach((s) => state.decided.delete(s.id));
  deckOrder = pool.sort((a, b) => a.level - b.level || airDist(a) - airDist(b));
  deckPos = 0; renderCard();
}
// У межах вибраного часу від старту не дістати жодної пам'ятки: пропонуємо більше часу або старт від Ратуші
function renderEmptyDeck() {
  $('#swipeHint').classList.add('hidden');
  const next = TIMES.find((o) => !o.universal && o.budget > state.budget) || TIMES.find((o) => o.universal);
  const away = state.startChoice !== 'default';
  $('#deck').innerHTML = `<div class="card end"><div class="body"><h3>${t('emptyTitle')}</h3><div class="end-actions">`
    + (next && next.key !== state.timeKey ? `<button class="primary big" id="emptyMore">${t('moreTime', { t: timeName(next) })}</button>` : '')
    + (away ? `<button id="emptyHall">${t('startFromHall')}</button>` : '') + `</div></div></div>`;
  if ($('#emptyMore')) $('#emptyMore').onclick = () => { setTime(next.key); if (state.updHome) state.updHome(); buildDeck(deckExtra); };
  if ($('#emptyHall')) $('#emptyHall').onclick = () => { state.startChoice = 'default'; saveSettings(); updateStartUI(); buildDeck(deckExtra); };
}
function updSwipeTop() {
  const n = deckOrder.length;
  $('#swipeProgress').textContent = n ? `${Math.min(deckPos + 1, n)} / ${n}` : '';
  $('#swipeBar').style.width = (n ? Math.min(1, deckPos / n) * 100 : 0) + '%';
  const k = state.liked.size, b = $('#swipeDone');
  b.textContent = t('routeBtn', { n: k }); b.classList.toggle('hidden', !k);
}
function renderCard() {
  const deck = $('#deck'); deck.innerHTML = '';
  updSwipeTop();
  const s = deckOrder[deckPos];
  $('#btnNo').classList.toggle('invisible', !s); $('#btnYes').classList.toggle('invisible', !s);
  $('#btnUndo').classList.toggle('invisible', !deckPos);
  if (!deckOrder.length) { renderEmptyDeck(); return; }
  if (!s) {
    $('#swipeHint').classList.add('hidden');
    const rest = deckExtra ? [] : deckPool(true).filter((x) => !state.decided.has(x.id));
    const k = state.liked.size;
    deck.innerHTML = `<div class="card end"><div class="body"><h3>${t(deckExtra ? 'allSeen' : 'deckEndTitle')}</h3><p>${k ? t('deckEndText', { k }) : t('deckEndNone')}</p><div class="end-actions">`
      + (k ? `<button class="primary big" id="endPlan">${t('planRoute')}</button>` : '')
      + (rest.length ? `<button id="endMore">${t('moreSights', { n: rest.length, w: sightsWord(rest.length) })}</button>` : '')
      + `<button class="linkbtn" id="endRestart">${t('restart')}</button></div></div></div>`;
    if (k) $('#endPlan').onclick = goRoute;
    if (rest.length) $('#endMore').onclick = () => buildDeck(true);
    $('#endRestart').onclick = () => { deckPool(deckExtra).forEach((x) => state.decided.delete(x.id)); buildDeck(deckExtra); };
    return;
  }
  const mins = Math.round(airDist(s) / 1000 / WALK_KMH * 60);
  const card = document.createElement('div');
  card.className = 'card';
  card.innerHTML = `<div class="ph"><span class="lvl ${s.level === 1 ? 'l1' : ''}">${LEVEL(s.level)}</span><span class="attr"></span></div><span class="stamp yes">${t('stampYes')}</span><span class="stamp no">${t('stampNo')}</span>
    <div class="body"><h3>${esc(loc(s, 'name'))}</h3><div class="meta">${mins < 1 ? t('nearStart') : t('minFrom', { m: mins })}</div><p class="desc clamp">${esc(loc(s, 'description'))}</p><button class="linkbtn more hidden">${t('more')}</button></div>`;
  deck.appendChild(card);
  const desc = $('.desc', card), more = $('.more', card);
  if (desc.scrollHeight > desc.clientHeight + 2) more.classList.remove('hidden');
  more.onclick = () => { const open = desc.classList.toggle('clamp'); more.textContent = open ? t('more') : t('less'); };
  findPhoto(s).then((ph) => {
    if (!ph || !card.isConnected) return;
    $('.ph', card).style.backgroundImage = `url("${ph.url}")`;
    $('.attr', card).innerHTML = attribution(ph);
  });
  // жести: свайп вправо – цікаво, вліво – ні; рахується і довгий рух, і короткий швидкий
  let x0 = null, dx = 0, track = [];
  const DIST = 80, FLICK_DIST = 30, FLICK_SPEED = 0.45; // пікселі; пікселі за мілісекунду
  card.addEventListener('pointerdown', (e) => {
    if (e.target.closest('a, button') || (e.pointerType === 'mouse' && e.button !== 0)) return;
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
  state.autoSel = false;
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
  // історія міста не загороджує старт: невелика картка, яку можна послухати або закрити
  let heard = null;
  try { heard = localStorage.getItem('kp.histSeen'); } catch { /* немає сховища */ }
  state.histOn = false; histLabel();
  $('#histPill').classList.toggle('hidden', !!heard);
  go();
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
  if (r.say) sayNav(r.say);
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
  histOff(); speak(t('newPath'), { interrupt: true });
  beginLeg(path);
}
function arrive() {
  const nav = state.nav; nav.arriving = true;
  const leg = currentLeg(); const tgt = legTarget(leg);
  if (tgt.sight && nav.visited.includes(tgt.sight)) { nextLeg(); return; } // уже бачили на попередньому етапі
  histOff();
  if (tgt.sight) {
    nav.visited.push(tgt.sight);
    const s = tgt.sight;
    const name = loc(s, 'name');
    const body = loc(s, 'audioText') || loc(s, 'description');
    const text = `${name}. ${body}`;
    // на екрані короткий опис, повна розповідь звучить; за бажанням її можна розгорнути
    const short = loc(s, 'description');
    const goOn = () => { stopAll(); nextLeg(); };
    modal(`<div class="ph"><span class="attr"></span></div><div class="txt"><h3>${esc(name)}</h3><span class="badge ${s.level === 1 ? 'l1' : ''}">${LEVEL(s.level)}</span><p class="arr-text">${esc(short && short.length < body.length ? short : body)}</p>${short && short.length < body.length ? `<button class="linkbtn arr-more">${t('fullText')}</button>` : ''}</div>`, [
      { text: '\u25A0 ' + t('stop'), keep: true },
      { text: nav.legIdx + 1 < state.plan.legs.length ? t('next') : t('finish'), cls: 'primary', onClick: goOn },
    ], '', goOn);
    const fm = $('#modalBody .arr-more');
    if (fm) fm.onclick = () => { $('#modalBody .arr-text').textContent = body; fm.remove(); };
    const tg = $('#modalActions button'); let on = true;
    const ended = () => { if (tg.isConnected) { on = false; tg.textContent = '\u25B6 ' + t('listen'); } };
    tg.onclick = () => { if (on) { stopAll(); ended(); } else { on = true; tg.textContent = '\u25A0 ' + t('stop'); speak(text, { interrupt: true, onend: ended }); } };
    findPhoto(s).then((ph) => { if (!ph) return; const box = $('#modalBody .ph'); if (box) { box.style.backgroundImage = `url("${ph.url}")`; $('.attr', box).innerHTML = attribution(ph); } });
    const file = getLang() === 'en' ? s.audio_en : s.audio;
    if (file) { try { const a = new Audio(file); state.audio = a; a.onended = ended; const pr = a.play(); if (pr && pr.catch) pr.catch(() => speak(text, { interrupt: true, onend: ended })); } catch { speak(text, { interrupt: true, onend: ended }); } } else speak(text, { interrupt: true, onend: ended });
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
      : [{ text: t('done'), cls: 'primary', onClick: finishWalk }], '', more ? nextLeg : finishWalk);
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
  sayNav(tg.sight ? t('nextStop', { name: tg.name, d: sayDist(currentLeg().len) }) : t('goBackStart'));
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
  histLabel();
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
    renderTimes($('#timeGrid'), false, () => { if (state.autoSel) { state.liked.clear(); state.autoSel = false; saveSettings(); } upd(); });
    $('#quickPick').textContent = state.liked.size ? t('myRoute', { n: state.liked.size }) : t('trustUs');
    $$('#langSeg button').forEach((b) => b.classList.toggle('on', b.dataset.lang === getLang()));
  };
  state.updHome = upd;
  $$('#langSeg button').forEach((b) => (b.onclick = () => { setLang(b.dataset.lang); relabel(); }));
  upd();
  $('#goSwipe').onclick = () => {
    let seen = false; try { seen = localStorage.getItem('kp.swiped') === '1'; } catch {}
    $('#swipeHint').classList.toggle('hidden', seen);
    show('swipe'); buildDeck();
  };
  // «Довіритися»: головні й варті уваги пам'ятки, до яких можна дійти; або вже обрані раніше
  $('#quickPick').onclick = () => {
    if (!state.liked.size) autoPick();
    if (!state.liked.size) { show('swipe'); buildDeck(); return; } // нічого не дістати – пояснюємо на екрані карток
    goRoute();
  };
  $('#startChip').onclick = chooseStart;
  $('#loopChip').onclick = () => { state.mode = state.mode === 'open' ? 'closed' : 'open'; saveSettings(); replan(); };
  $('#randomBox').onchange = (e) => { state.randomized = e.target.checked; state.omega = undefined; saveSettings(); replan(); };
  $('#histPlay').onclick = () => {
    try { localStorage.setItem('kp.histSeen', '1'); } catch { /* ignore */ }
    if (state.histOn) { stopAll(); histOff(); return; }
    state.histOn = true; histLabel();
    speak(t('history').join(' '), { interrupt: true, onend: histOff });
  };
  $('#histClose').onclick = () => { try { localStorage.setItem('kp.histSeen', '1'); } catch { /* ignore */ } if (state.histOn) stopAll(); state.histOn = false; $('#histPill').classList.add('hidden'); };
  $('#swipeDone').onclick = goRoute;
  $('#btnYes').onclick = () => decide(true);
  $('#btnNo').onclick = () => decide(false);
  $('#btnUndo').onclick = undo;
  document.addEventListener('keydown', (e) => { if (!$('#swipe').classList.contains('active')) return; if (e.key === 'ArrowRight') decide(true); if (e.key === 'ArrowLeft') decide(false); });
  $('#startWalk').onclick = () => startWalk(false);
  $('#startDemo').onclick = () => startWalk(true);
  $('#navSkip').onclick = () => { stopAll(); nextLeg(); };
  $('#navStop').onclick = askStop;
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

function setHero() {
  const s = state.byId.get(1);
  if (!s || !s.photo) return;
  $('#hero').style.setProperty('--hero', `url("${s.photo}")`);
  $('#heroAttr').innerHTML = attribution({ author: s.photoAuthor, license: s.photoLicense, page: s.photoPage });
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
  setHero();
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
