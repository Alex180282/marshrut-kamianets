// Дані про пам'ятки: файл data/sights.json плюс локальні зміни з редактора.
const KEY = 'kp.sights.v1';

export async function loadData() {
  let base;
  try {
    base = await fetch('data/sights.json', { cache: 'no-cache' }).then((r) => r.json());
  } catch (e) {
    base = { version: 1, city: '', levelWeights: { 1: 3, 2: 2, 3: 1 }, sights: [] };
  }
  let local = null;
  try { local = JSON.parse(localStorage.getItem(KEY) || 'null'); } catch { local = null; }
  if (local && Array.isArray(local.sights)) {
    return { ...base, ...local, localEdited: true, baseCount: base.sights.length };
  }
  return { ...base, localEdited: false, baseCount: base.sights.length };
}

export function saveLocal(data) {
  const { localEdited, baseCount, ...clean } = data;
  localStorage.setItem(KEY, JSON.stringify(clean));
}

export function resetLocal() { localStorage.removeItem(KEY); }

export function download(name, text, type = 'application/json') {
  const blob = new Blob([text], { type });
  const a = document.createElement('a');
  a.href = URL.createObjectURL(blob);
  a.download = name;
  document.body.appendChild(a);
  a.click();
  setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 1000);
}

export function exportJSON(data) {
  const { localEdited, baseCount, ...clean } = data;
  clean.version = (clean.version || 1);
  clean.exported = new Date().toISOString();
  return JSON.stringify(clean, null, 2);
}

export function nextId(sights) {
  return sights.reduce((m, s) => Math.max(m, +s.id || 0), 0) + 1;
}

// ---------- Імпорт CSV (експорт таблиці «Пам'ятки» з Claude Sheets, Excel або Google Sheets) ----------
function splitCSV(text) {
  const firstLine = text.split(/\r?\n/).find((l) => l.trim()) || '';
  const delim = (firstLine.match(/;/g) || []).length > (firstLine.match(/,/g) || []).length ? ';' : ',';
  const rows = [];
  let row = [], cell = '', q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) {
      if (ch === '"') { if (text[i + 1] === '"') { cell += '"'; i++; } else q = false; }
      else cell += ch;
    } else if (ch === '"') q = true;
    else if (ch === delim) { row.push(cell); cell = ''; }
    else if (ch === '\n' || ch === '\r') {
      if (ch === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += ch;
  }
  if (cell || row.length) { row.push(cell); rows.push(row); }
  return rows;
}

const ALIASES = {
  id: ['№', 'id', 'номер'],
  name: ['назва', 'name'],
  level: ['рівень', 'level'],
  enabled: ['включити', 'enabled', 'увімкнено'],
  description: ['опис', 'description'],
  lat: ['широта', 'lat', 'latitude'],
  lon: ['довгота', 'lon', 'lng', 'longitude'],
  accuracy: ['точність', 'accuracy'],
  type: ['тип', 'type'],
  photo: ['фото', 'photo'],
  source: ['джерело координат', 'джерело', 'source'],
  wlm: ['влп', 'wlm'],
  audioText: ['текст для озвучки', 'audiotext', 'текст'],
  audio: ['аудіо', 'audio'],
  name_en: ['назва англ', 'назва (англ)', 'name (en)', 'name_en', 'name en'],
  description_en: ['опис англ', 'опис (англ)', 'description (en)', 'description_en', 'description en'],
  audioText_en: ['текст для озвучки англ', 'текст для озвучки (англ)', 'audiotext (en)', 'audiotext_en', 'audio text en'],
  audio_en: ['аудіо англ', 'аудіо (англ)', 'audio (en)', 'audio_en'],
};

const num = (v) => parseFloat(String(v).replace(',', '.').replace(/\s/g, ''));
const truthy = (v) => /^(true|1|так|yes|истина|✓|x)$/i.test(String(v).trim());

export function parseCSV(text) {
  const rows = splitCSV(text.replace(/^﻿/, ''));
  const hi = rows.findIndex((r) => r.some((c) => /назва|name/i.test(c)) && r.some((c) => /широта|lat/i.test(c)));
  if (hi < 0) throw new Error('Не знайшов рядок заголовків (потрібні стовпці «Назва» і «Широта»).');
  const head = rows[hi].map((h) => h.trim().toLowerCase());
  const col = {};
  for (const [key, names] of Object.entries(ALIASES)) {
    const i = head.findIndex((h) => names.includes(h));
    if (i >= 0) col[key] = i;
  }
  const out = [];
  for (const r of rows.slice(hi + 1)) {
    const get = (k) => (col[k] !== undefined ? (r[col[k]] || '').trim() : '');
    const name = get('name');
    const lat = num(get('lat')), lon = num(get('lon'));
    if (!name || !isFinite(lat) || !isFinite(lon)) continue;
    const src = get('source');
    const wlm = get('wlm') || ((src.match(/\d{2}-\d{3}-\d{4}/) || [])[0] || '');
    const photo = get('photo');
    out.push({
      id: +get('id') || null,
      name,
      level: Math.min(3, Math.max(1, Math.round(num(get('level')) || 3))),
      enabled: col.enabled === undefined ? true : truthy(get('enabled')),
      lat: +lat.toFixed(6), lon: +lon.toFixed(6),
      accuracy: get('accuracy'),
      type: get('type'),
      wlm,
      photo: /^https?:\/\//.test(photo) ? photo : '',
      audioText: get('audioText'),
      audio: get('audio'),
      description: get('description'),
      name_en: get('name_en'),
      description_en: get('description_en'),
      audioText_en: get('audioText_en'),
      audio_en: get('audio_en'),
    });
  }
  let id = out.reduce((m, s) => Math.max(m, s.id || 0), 0);
  for (const s of out) if (!s.id) s.id = ++id;
  return out;
}
