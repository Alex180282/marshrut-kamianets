// Геометрія: відстані на сфері, локальна проєкція, повороти, відстань до ламаної.
import { t, getLang } from './i18n.js';
export const R_EARTH = 6371000;
const rad = (x) => (x * Math.PI) / 180;

// Формула гаверсинуса (1.11), результат у метрах.
export function haversine(lat1, lon1, lat2, lon2) {
  const dphi = rad(lat2 - lat1);
  const dlam = rad(lon2 - lon1);
  const a = Math.sin(dphi / 2) ** 2 +
    Math.cos(rad(lat1)) * Math.cos(rad(lat2)) * Math.sin(dlam / 2) ** 2;
  return 2 * R_EARTH * Math.asin(Math.min(1, Math.sqrt(a)));
}

// Локальна площинна проєкція навколо точки (lat0, lon0): X на схід, Y на північ.
export function makeProjection(lat0, lon0) {
  const k = Math.cos(rad(lat0));
  return {
    toXY(lat, lon) {
      return [R_EARTH * rad(lon - lon0) * k, R_EARTH * rad(lat - lat0)];
    },
    toLatLon(x, y) {
      return [lat0 + (y / R_EARTH) * 180 / Math.PI, lon0 + (x / (R_EARTH * k)) * 180 / Math.PI];
    },
  };
}

// Кут повороту (1.12) у градусах: додатний – ліворуч, від'ємний – праворуч.
export function turnAngle(a, m, c) {
  const ux = m[0] - a[0], uy = m[1] - a[1];
  const vx = c[0] - m[0], vy = c[1] - m[1];
  return (Math.atan2(ux * vy - uy * vx, ux * vx + uy * vy) * 180) / Math.PI;
}

// Відстань від точки q до відрізка ab і параметр проєкції t у [0, 1].
export function pointSegment(q, a, b) {
  const dx = b[0] - a[0], dy = b[1] - a[1];
  const len2 = dx * dx + dy * dy;
  let t = len2 > 0 ? ((q[0] - a[0]) * dx + (q[1] - a[1]) * dy) / len2 : 0;
  t = Math.max(0, Math.min(1, t));
  const px = a[0] + t * dx, py = a[1] + t * dy;
  return { dist: Math.hypot(q[0] - px, q[1] - py), t };
}

// Азимут з точки 1 на точку 2 у градусах від півночі за годинниковою стрілкою.
export function bearing(lat1, lon1, lat2, lon2) {
  const y = Math.sin(rad(lon2 - lon1)) * Math.cos(rad(lat2));
  const x = Math.cos(rad(lat1)) * Math.sin(rad(lat2)) -
    Math.sin(rad(lat1)) * Math.cos(rad(lat2)) * Math.cos(rad(lon2 - lon1));
  return ((Math.atan2(y, x) * 180) / Math.PI + 360) % 360;
}

export function compass(deg) {
  return t('dirs')[Math.round(deg / 45) % 8];
}

export function fmtDist(m) {
  const sep = getLang() === 'en' ? '.' : ',';
  if (m < 1000) return `${Math.round(m / 10) * 10} ${t('unitM')}`;
  return `${(m / 1000).toFixed(1).replace('.', sep)} ${t('unitKm')}`;
}

// Відстань словами для озвучення.
export function sayDist(m) {
  if (m < 1000) return `${Math.round(m / 10) * 10} ${t('sayM')}`;
  return `${(m / 1000).toFixed(1).replace('.', getLang() === 'en' ? '.' : ',')} ${t('sayKm')}`;
}
