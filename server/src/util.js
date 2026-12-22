import fs from 'node:fs';
import path from 'node:path';
import { UPLOAD_DIR } from './config.js';

export const now = () => Math.floor(Date.now() / 1000);

export class HttpError extends Error {
  /** extra — додаткові поля відповіді поруч з error (скажімо, login: true — «попросіть логін»). */
  constructor(status, message, extra = null) {
    super(message);
    this.status = status;
    this.extra = extra;
  }
}

export function fail(status, message, extra = null) {
  throw new HttpError(status, message, extra);
}

export function int(v, def = 0) {
  const n = Number.parseInt(v, 10);
  return Number.isFinite(n) ? n : def;
}

export function str(v, max = 1000) {
  if (v === undefined || v === null) return '';
  return String(v).replace(/\r\n/g, '\n').trim().slice(0, max);
}

export function page(req, defLimit = 20, maxLimit = 100) {
  const offset = Math.max(0, int(req.query.offset, 0));
  const limit = Math.min(maxLimit, Math.max(1, int(req.query.limit, defLimit)));
  return { offset, limit };
}

/** Видалити завантажений файл (шлях відносно теки uploads). */
export function removeUpload(rel) {
  if (!rel) return;
  const full = path.join(UPLOAD_DIR, rel);
  if (!full.startsWith(UPLOAD_DIR + path.sep)) return;
  fs.unlink(full, () => {});
}

export const mediaUrl = (rel) => (rel ? `/media/${rel}` : null);

const ENT = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…',
  lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”', bdquo: '„', bull: '•', middot: '·',
};
/** Замінити HTML-коди символів (&amp;, &#1071;…) самими символами. */
export const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
  if (e[0] === '#') {
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  }
  const name = e.toLowerCase();
  return Object.hasOwn(ENT, name) ? ENT[name] : all;
});

/** JSON-масив id для json_each() в SQL. */
export const ids = (arr) => JSON.stringify([...new Set(arr.filter((x) => x !== null && x !== undefined).map(Number))]);

/**
 * Запит із самого пристрою (вікно застосунку на комп’ютері чи телефоні ходить на 127.0.0.1), а не з іншого
 * в мережі. Запит через проксі (X-Forwarded-For) — не свій, хоч проксі й стоїть на тому самому комп’ютері.
 * Так само не свій — запит зі сторінки чужого сайту, відкритого в браузері на цьому пристрої (Origin).
 */
export function isLocalRequest(req) {
  const ip = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return (ip === '127.0.0.1' || ip === '::1') && !req.get('x-forwarded-for') && ownHost(`http://${req.get('host')}`) && ownHost(req.get('origin'));
}

/** Адреса цього пристрою або вікна застосунку (zdybanka://app); без Origin запит іде не зі сторінки сайту. */
function ownHost(url) {
  if (!url) return true;
  try {
    const u = new URL(url);
    return u.protocol === 'zdybanka:' || ['localhost', '127.0.0.1', '[::1]'].includes(u.hostname);
  } catch {
    return false; // «null»: сторінка з файла чи ізольований фрейм
  }
}
