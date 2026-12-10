// Фото з Вікісховища: за кодом «Вікі любить пам'ятки», за запитом або за прямим посиланням.
import { t } from './i18n.js';
const API = 'https://commons.wikimedia.org/w/api.php';
const CKEY = 'kp.photo.v1.';

const strip = (html) => (html || '').replace(/<[^>]+>/g, '').replace(/\s+/g, ' ').trim();

async function search(q) {
  const url = `${API}?action=query&format=json&origin=*&generator=search&gsrnamespace=6&gsrlimit=8` +
    `&gsrsearch=${encodeURIComponent(q)}&prop=imageinfo&iiprop=url|extmetadata|mime&iiurlwidth=900`;
  const res = await fetch(url);
  if (!res.ok) return null;
  const json = await res.json();
  const pages = Object.values((json.query && json.query.pages) || {}).sort((a, b) => (a.index || 0) - (b.index || 0));
  for (const p of pages) {
    const ii = p.imageinfo && p.imageinfo[0];
    if (!ii || !/^image\/(jpeg|png|webp)$/.test(ii.mime)) continue;
    const md = ii.extmetadata || {};
    return {
      url: ii.thumburl || ii.url,
      page: ii.descriptionurl,
      author: strip(md.Artist && md.Artist.value),
      license: strip(md.LicenseShortName && md.LicenseShortName.value),
    };
  }
  return null;
}

export async function findPhoto(s) {
  if (s.photo) return { url: s.photo, page: s.photoPage || '', author: s.photoAuthor || '', license: s.photoLicense || '' };
  const key = CKEY + s.id + ':' + (s.wlm || '') + ':' + (s.commons || s.name);
  try {
    const cached = JSON.parse(localStorage.getItem(key) || 'null');
    if (cached) return cached.url ? cached : null;
  } catch { /* ignore */ }
  const queries = [];
  if (s.wlm) queries.push(`insource:"${s.wlm}"`);
  if (s.commons) queries.push(`${s.commons}`);
  queries.push(`${s.name} Кам'янець-Подільський`);
  let found = null;
  for (const q of queries) {
    try { found = await search(q); } catch { found = null; }
    if (found) break;
  }
  try { localStorage.setItem(key, JSON.stringify(found || { url: '' })); } catch { /* ignore */ }
  return found;
}

export function attribution(ph) {
  if (!ph) return '';
  const parts = [ph.author, ph.license].filter(Boolean).join(', ');
  const link = ph.page ? `<a href="${ph.page}" target="_blank" rel="noopener">${t('wikimedia')}</a>` : '';
  return [parts, link].filter(Boolean).join(' · ');
}
