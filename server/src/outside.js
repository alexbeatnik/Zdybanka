/**
 * Запити на сайти, адреси яких приходять ззовні (стрічки подкастів, звук і картинки з них).
 *
 * Таку адресу пише хтось чужий, а сервер стоїть у домашній мережі: без перевірки стрічка могла б попросити його відкрити
 * роутер, диск чи саму Здибанку. Тому з’єднуємось лише з адресами в інтернеті. Перевіряємо не назву, а IP, з яким
 * справді з’єднуємось (lookup), і кожне переспрямування теж.
 */
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import zlib from 'node:zlib';
import { pipeline } from 'node:stream/promises';
import { config } from './config.js';
import { fail, HttpError } from './util.js';
import { tr } from './i18n.js';

const UA = 'Mozilla/5.0 (compatible; Zdybanka-podcasts/1.0; home social network)';
const MAX_HOPS = 10; // у подкастів звук часто йде через кілька лічильників прослуховувань

const closed = new net.BlockList();
for (const [addr, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12],
  ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.168.0.0', 16], ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24],
  ['224.0.0.0', 4], ['240.0.0.0', 4]]) closed.addSubnet(addr, bits, 'ipv4');
for (const [addr, bits] of [['::', 96], ['64:ff9b:1::', 48], ['100::', 64], ['2001:db8::', 32], ['2002::', 16], ['fc00::', 7],
  ['fe80::', 10], ['fec0::', 10], ['ff00::', 8]]) closed.addSubnet(addr, bits, 'ipv6');

/** Чи це адреса в інтернеті, а не в домашній мережі чи на самому пристрої. */
export function isPublic(ip) {
  const v = net.isIP(ip);
  if (!v) return false;
  if (v === 4) return !closed.check(ip, 'ipv4');
  const mapped = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip);
  if (mapped) return isPublic(mapped[1]);
  // NAT64: мобільні мережі без IPv4 так загортають звичайні адреси — дивимось на ту, що всередині
  const nat = /^64:ff9b::(?:([0-9a-f]{1,4}):)?([0-9a-f]{1,4})$/i.exec(ip);
  if (nat) {
    const [hi, lo] = [parseInt(nat[1] || '0', 16), parseInt(nat[2], 16)];
    return isPublic([hi >> 8, hi & 255, lo >> 8, lo & 255].join('.'));
  }
  return !closed.check(ip, 'ipv6');
}
const allowed = (ip) => config.podcastLan || isPublic(ip);
const refuse = () => new HttpError(400, tr('Ця адреса веде в домашню мережу — для подкастів потрібна адреса в інтернеті'));

function lookup(host, options, cb) {
  dns.lookup(host, { ...options, all: true }, (err, list) => {
    if (err) return cb(err);
    const ok = list.filter((a) => allowed(a.address));
    if (!ok.length) return cb(refuse());
    if (options.all) cb(null, ok);
    else cb(null, ok[0].address, ok[0].family);
  });
}

/** Адреса http(s) або помилка 400. */
export function webUrl(input, base) {
  let u;
  try {
    u = new URL(String(input || '').trim(), base);
  } catch {}
  if (!u || !['http:', 'https:'].includes(u.protocol) || u.href.length > 4000) fail(400, tr('Потрібна адреса, що починається з https://'));
  return u;
}

function request(url, { headers, wait, idle, signal }) {
  return new Promise((resolve, reject) => {
    const host = url.hostname.replace(/^\[|\]$/g, '');
    if (net.isIP(host) && !allowed(host)) return reject(refuse()); // для готової IP-адреси lookup не викликається
    const req = (url.protocol === 'https:' ? https : http).request(url, {
      headers: { 'user-agent': UA, ...headers }, agent: false, lookup, signal,
    }, (res) => {
      req.setTimeout(idle);
      resolve(res);
    });
    req.setTimeout(wait, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    req.end();
  });
}

/**
 * Відкрити адресу, пройшовши переспрямування. Повертає відповідь (IncomingMessage) — її треба прочитати чи закрити (destroy).
 * wait — скільки чекати на відповідь, idle — скільки терпіти тишу посеред файлу (0 — скільки завгодно), мс.
 */
export async function outside(input, { headers = {}, wait = 20000, idle = 30000, signal } = {}) {
  let url = webUrl(input);
  try {
    for (let hop = 0; hop <= MAX_HOPS; hop++) {
      const res = await request(url, { headers, wait, idle, signal });
      if (![301, 302, 303, 307, 308].includes(res.statusCode) || !res.headers.location) return res;
      res.destroy();
      url = webUrl(res.headers.location, url);
    }
  } catch (e) {
    if (e instanceof HttpError || signal?.aborted) throw e;
    fail(502, tr`Сайт ${url.hostname} зараз не відповідає — спробуйте трохи згодом`);
  }
  fail(502, tr`Сайт ${url.hostname} переспрямовує по колу`);
}

const UNZIP = { gzip: zlib.createGunzip, 'x-gzip': zlib.createGunzip, deflate: zlib.createInflate, br: zlib.createBrotliDecompress };

/** Прочитати відповідь цілком (розпакувавши), але не більше max байтів. */
export async function readAll(res, max) {
  const unzip = UNZIP[String(res.headers['content-encoding'] || '').toLowerCase()];
  const chunks = [];
  let size = 0;
  await pipeline([res, ...(unzip ? [unzip()] : []), async (src) => {
    for await (const chunk of src) {
      size += chunk.length;
      if (size > max) fail(502, tr('Відповідь сайту завелика'));
      chunks.push(chunk);
    }
  }]);
  return Buffer.concat(chunks);
}
