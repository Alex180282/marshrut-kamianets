// Супровід на маршруті: підказки поворотів, виявлення сходу з маршруту, прибуття (підрозділ 1.8).
import { makeProjection, turnAngle, pointSegment, haversine, fmtDist } from './geo.js';
import { t, speechLang } from './i18n.js';

const MERGE = 8;        // м: коротші відрізки зливаємо
const STRAIGHT = 30;    // град
const UTURN = 150;      // град
const OFF_ROUTE = 40;   // м
const ARRIVE = 25;      // м
const ARRIVE_HOLD = 5000; // мс

function turnText(theta) {
  const a = Math.abs(theta);
  const side = theta > 0 ? t('turnLeft') : t('turnRight');
  if (a >= UTURN) return t('uturn');
  if (a < 60) return t('slight', { side });
  return t('turn', { side });
}

export class Leg {
  // path: [[lat, lon], ...] від поточного місця до цілі; target: {lat, lon, name}
  constructor(path, target) {
    this.target = target;
    const p0 = path[0] || [target.lat, target.lon];
    this.proj = makeProjection(p0[0], p0[1]);
    const xy = path.map(([la, lo]) => this.proj.toXY(la, lo));
    // спрощення: викидаємо точки ближче ніж MERGE до попередньої збереженої
    const keep = [xy[0]];
    for (let i = 1; i < xy.length - 1; i++) {
      const last = keep[keep.length - 1];
      if (Math.hypot(xy[i][0] - last[0], xy[i][1] - last[1]) >= MERGE) keep.push(xy[i]);
    }
    if (xy.length > 1) keep.push(xy[xy.length - 1]);
    this.pts = keep;
    this.cum = [0];
    for (let i = 1; i < keep.length; i++) this.cum.push(this.cum[i - 1] + Math.hypot(keep[i][0] - keep[i - 1][0], keep[i][1] - keep[i - 1][1]));
    this.length = this.cum[this.cum.length - 1] || 0;
    this.maneuvers = [];
    for (let i = 1; i < keep.length - 1; i++) {
      const th = turnAngle(keep[i - 1], keep[i], keep[i + 1]);
      if (Math.abs(th) >= STRAIGHT) this.maneuvers.push({ s: this.cum[i], theta: th, said50: false, said15: false });
    }
    this.progress = 0;
    this.offCount = 0;
    this.nearSince = 0;
  }

  // Повертає стан і, можливо, фразу для озвучення.
  update(pos) {
    const q = this.proj.toXY(pos.lat, pos.lon);
    let best = { dist: Infinity, s: 0 };
    for (let i = 0; i < this.pts.length - 1; i++) {
      const r = pointSegment(q, this.pts[i], this.pts[i + 1]);
      const s = this.cum[i] + r.t * (this.cum[i + 1] - this.cum[i]);
      // не даємо прогресу стрибати далеко назад через шум GPS
      const penalty = s < this.progress - 30 ? 15 : 0;
      if (r.dist + penalty < best.dist) best = { dist: r.dist + penalty, raw: r.dist, s };
    }
    if (this.pts.length === 1) best = { dist: Math.hypot(q[0] - this.pts[0][0], q[1] - this.pts[0][1]), raw: 0, s: 0 };
    this.progress = Math.max(this.progress - 30, best.s);
    const acc = Math.min(pos.acc || 10, 60);
    const toTarget = haversine(pos.lat, pos.lon, this.target.lat, this.target.lon);
    const out = { toTarget, remaining: Math.max(0, this.length - this.progress), say: null, banner: '', offRoute: false, arrived: false };

    if (toTarget <= Math.max(ARRIVE, acc)) {
      if (!this.nearSince) this.nearSince = pos.time || Date.now();
      if ((pos.time || Date.now()) - this.nearSince >= (pos.demo ? 0 : ARRIVE_HOLD)) out.arrived = true;
      out.banner = t('nearTarget', { name: this.target.name });
      return out;
    }
    this.nearSince = 0;

    if ((best.raw ?? best.dist) > Math.max(OFF_ROUTE, acc)) this.offCount++; else this.offCount = 0;
    if (this.offCount >= 3) { out.offRoute = true; this.offCount = 0; }

    const next = this.maneuvers.find((m) => m.s > this.progress + 3);
    if (next) {
      const dm = next.s - this.progress;
      const tt = turnText(next.theta);
      if (dm <= 15) {
        out.banner = t('nowTurn', { t: tt });
        if (!next.said15) { next.said15 = true; out.say = out.banner; }
      } else if (dm <= 50) {
        out.banner = t('inTurnBanner', { d: fmtDist(dm), t: tt });
        if (!next.said50) { next.said50 = true; out.say = t('inTurnSay', { n: Math.round(dm / 10) * 10, t: tt }); }
      } else out.banner = t('straightThen', { d: fmtDist(dm), t: tt });
    } else out.banner = t('straightTo', { d: fmtDist(out.remaining) });
    return out;
  }
}

// ---------- Мовлення ----------
let voices = [];
export function initSpeech() {
  if (!('speechSynthesis' in window)) return false;
  const pick = () => { voices = speechSynthesis.getVoices(); };
  pick();
  speechSynthesis.onvoiceschanged = pick;
  return true;
}
// Найкращий голос для мови: нейронні голоси Microsoft (Edge), голоси Google, на iPhone – «Лесья» та покращені голоси.
function voiceFor(lang) {
  const pre = lang.slice(0, 2).toLowerCase();
  const norm = (s) => (s || '').toLowerCase().replace('_', '-');
  const cands = voices.filter((v) => norm(v.lang).startsWith(pre));
  if (!cands.length) return null;
  const score = (v) => (/natural|neural/i.test(v.name) ? 6 : 0) + (/online/i.test(v.name) ? 2 : 0) + (/google/i.test(v.name) ? 4 : 0)
    + (/лесья|lesya/i.test(v.name) ? 4 : 0) + (/premium|enhanced|покращ/i.test(v.name) ? 3 : 0) + (norm(v.lang) === norm(lang) ? 1 : 0);
  return cands.reduce((a, b) => (score(b) > score(a) ? b : a));
}
export function hasVoice() { return !!voiceFor(speechLang()); }
export function speak(text, { interrupt = false, onend } = {}) {
  if (!('speechSynthesis' in window) || !text) { if (onend) onend(); return; }
  if (interrupt) speechSynthesis.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = speechLang();
  const v = voiceFor(u.lang);
  if (v) u.voice = v;
  u.rate = 0.98;
  if (onend) u.onend = onend;
  speechSynthesis.speak(u);
}
export function stopSpeech() { if ('speechSynthesis' in window) speechSynthesis.cancel(); }
