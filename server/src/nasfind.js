/**
 * Пошук дисків у домашній мережі: NAS і комп’ютерів зі спільними папками (SMB). Так на телефоні не треба
 * знати й вписувати адресу smb://… — досить натиснути «Знайти диски в мережі» й обрати спільну папку.
 *
 * Два способи разом, кілька секунд:
 * - mDNS (Bonjour): NAS і Mac самі оголошують, що мають спільні папки (_smb._tcp), — з назвою й адресою
 *   на кшталт nas.local, яка не змінюється, коли роутер видає інший IP;
 * - перевірка порту SMB (445) у своїй підмережі (до 254 адрес): так знаходяться й Windows та NAS без Bonjour.
 *   Їхнє ім’я питаємо по NetBIOS (UDP 137), як це робить «Мережа» у Windows, або в роутера (зворотний DNS).
 * Через мобільний інтернет адрес не перебираємо: там мережа оператора, а не домашня.
 */
import crypto from 'node:crypto';
import dgram from 'node:dgram';
import dns from 'node:dns';
import net from 'node:net';
import os from 'node:os';
import { hostNetwork } from './config.js';

const SMB_PORT = 445;
const MDNS_MS = 2500;
// не домашня мережа: VPN, віртуальні машини, контейнери, службові інтерфейси macOS
const SKIP_IF = /^(lo|utun|tun|tap|ppp|ipsec|wg|docker|br-|veth|vmnet|vboxnet|llw|awdl|bridge|anpi|gif|stf|rmnet|dummy)/i;

export const isPrivate = (ip) => /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)/.test(String(ip));
const ipNum = (ip) => ip.split('.').reduce((n, x) => n * 256 + Number(x), 0);
const ipStr = (n) => [24, 16, 8, 0].map((sh) => Math.floor(n / 2 ** sh) % 256).join('.');

/* ---------- Своя мережа ---------- */

/** IP, з якого телефон чи комп’ютер іде в мережу: UDP-«з’єднання» нічого не надсилає, лише обирає маршрут. */
function routeAddress(to) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const done = (a) => {
      try {
        s.close();
      } catch {}
      resolve(a);
    };
    s.on('error', () => done(''));
    try {
      s.connect(53, to, () => done(s.address().address));
    } catch {
      done('');
    }
  });
}

/** Свої адреси в домашній мережі: [{ address, prefix }]. */
export async function myNets() {
  const out = [];
  try {
    for (const [name, list] of Object.entries(os.networkInterfaces())) {
      if (SKIP_IF.test(name)) continue;
      for (const a of list || []) {
        if (a.family === 'IPv4' && !a.internal && isPrivate(a.address)) out.push({ address: a.address, prefix: Number(String(a.cidr).split('/')[1]) || 24 });
      }
    }
  } catch {} // на Android перелік мереж застосунку буває заборонено — тоді адресу дає маршрут
  if (!out.length) {
    for (const to of ['8.8.8.8', '192.168.0.1', '10.0.0.1']) {
      const a = await routeAddress(to);
      if (a && isPrivate(a)) {
        out.push({ address: a, prefix: 24 });
        break;
      }
    }
  }
  return out.slice(0, 3);
}

/** Адреси сусідів: своя підмережа, але не більше /24 (254 адреси) — велика мережа перебиралася б довго. */
export function hostsOf(nets) {
  const own = new Set(nets.map((n) => n.address));
  const out = new Set();
  for (const { address, prefix } of nets) {
    const bits = Math.min(30, Math.max(24, prefix));
    const size = 2 ** (32 - bits);
    const base = Math.floor(ipNum(address) / size) * size;
    for (let i = 1; i < size - 1; i++) {
      const ip = ipStr(base + i);
      if (!own.has(ip)) out.add(ip);
    }
  }
  return [...out];
}

/* ---------- Порт SMB ---------- */

function portOpen(ip, port, ms) {
  return new Promise((resolve) => {
    const s = net.connect({ host: ip, port });
    const done = (ok) => {
      s.destroy();
      resolve(ok);
    };
    s.setTimeout(ms, () => done(false));
    s.once('connect', () => done(true));
    s.once('error', () => done(false));
  });
}

/** Які з адрес приймають SMB: по 128 перевірок водночас, на кожну до ms. */
export async function scanPort(ips, port = SMB_PORT, ms = 800) {
  const found = [];
  let next = 0;
  const worker = async () => {
    while (next < ips.length) {
      const ip = ips[next++];
      if (await portOpen(ip, port, ms)) found.push(ip);
    }
  };
  await Promise.all(Array.from({ length: Math.min(128, ips.length) }, worker));
  return found.sort((a, b) => ipNum(a) - ipNum(b));
}

/* ---------- Ім’я: NetBIOS чи роутер ---------- */

/** Запит NBSTAT («які в тебе імена?») на UDP 137 — на нього відповідають Windows і Samba (NAS). */
export function nbstatQuery(id) {
  const b = Buffer.alloc(50);
  b.writeUInt16BE(id, 0);
  b.writeUInt16BE(1, 4); // одне питання
  b[12] = 0x20;
  const raw = Buffer.alloc(16);
  raw[0] = 0x2a; // «*»
  for (let i = 0; i < 16; i++) {
    b[13 + i * 2] = 0x41 + (raw[i] >> 4);
    b[14 + i * 2] = 0x41 + (raw[i] & 0x0f);
  }
  b.writeUInt16BE(0x21, 46); // NBSTAT
  b.writeUInt16BE(1, 48); // IN
  return b;
}

/** Ім’я комп’ютера з відповіді NBSTAT: ім’я файлового сервера (суфікс 0x20), інакше — основне ім’я. */
export function parseNbstat(buf) {
  if (!Buffer.isBuffer(buf) || buf.length < 57) return '';
  let o = 12;
  if ((buf[o] & 0xc0) === 0xc0) o += 2;
  else {
    while (o < buf.length && buf[o]) o += buf[o] + 1;
    o += 1;
  }
  o += 10; // тип, клас, TTL, довжина
  const count = buf[o++] || 0;
  let first = '';
  for (let i = 0; i < count && o + 18 <= buf.length; i++, o += 18) {
    if (buf.readUInt16BE(o + 16) & 0x8000) continue; // ім’я групи (WORKGROUP)
    const name = buf.toString('latin1', o, o + 15).replace(/[\s\0]+$/, '');
    if (buf[o + 15] === 0x20) return name;
    if (buf[o + 15] === 0 && !first) first = name;
  }
  return first;
}

function netbiosName(ip, ms = 700) {
  return new Promise((resolve) => {
    const s = dgram.createSocket('udp4');
    const id = crypto.randomInt(1, 65535);
    const done = (name) => {
      clearTimeout(timer);
      try {
        s.close();
      } catch {}
      resolve(name);
    };
    const timer = setTimeout(() => done(''), ms);
    s.on('error', () => done(''));
    s.on('message', (m) => {
      if (m.length > 2 && m.readUInt16BE(0) === id) done(parseNbstat(m));
    });
    s.send(nbstatQuery(id), 137, ip, (err) => err && done(''));
  });
}

async function routerName(ip, ms = 700) {
  const t = new Promise((resolve) => setTimeout(() => resolve([]), ms).unref());
  const names = await Promise.race([dns.promises.reverse(ip).catch(() => []), t]);
  const n = String(names[0] || '').replace(/\.$/, '');
  return n && !/^\d+[-.]/.test(n) ? n.split('.')[0] : '';
}

/* ---------- mDNS (Bonjour) ---------- */

/** Пристрої з відповідей mDNS: [{ name, host, ip, port }]. Ім’я екземпляра служби — те, що людина дала NAS. */
export function fromMdns(records) {
  const lc = (x) => String(x || '').toLowerCase().replace(/\.$/, '');
  const srv = new Map();
  const addr = new Map();
  const inst = new Set();
  for (const r of records) {
    if (r.type === 'PTR' && lc(r.name) === '_smb._tcp.local') inst.add(String(r.data));
    else if (r.type === 'SRV') srv.set(lc(r.name), r.data);
    else if (r.type === 'A' && !addr.has(lc(r.name))) addr.set(lc(r.name), r.data);
  }
  const out = [];
  for (const name of inst) {
    const s = srv.get(lc(name));
    if (!s?.target) continue;
    const host = lc(s.target);
    out.push({
      name: name.replace(/\._smb\._tcp\.local\.?$/i, '').replace(/\\(.)/g, '$1'),
      host,
      ip: addr.get(host) || '',
      port: Number(s.port) || SMB_PORT,
    });
  }
  return out;
}

async function browseMdns(ms = MDNS_MS) {
  let m;
  try {
    const { default: mdns } = await import('multicast-dns');
    m = mdns();
  } catch {
    return [];
  }
  const records = [];
  m.on('response', (r) => records.push(...(r.answers || []), ...(r.additionals || [])));
  m.on('error', () => {});
  // NAS часто відповідає лише на перше питання: про адресу й порт допитуємося окремо
  const ask = () => {
    const known = fromMdns(records);
    const questions = [{ name: '_smb._tcp.local', type: 'PTR' }];
    const inst = records.filter((r) => r.type === 'PTR' && /_smb\._tcp\.local$/i.test(r.name)).map((r) => String(r.data));
    for (const i of inst) if (!records.some((r) => r.type === 'SRV' && r.name.toLowerCase() === i.toLowerCase())) questions.push({ name: i, type: 'SRV' });
    for (const d of known) if (!d.ip) questions.push({ name: d.host, type: 'A' });
    try {
      m.query({ questions });
    } catch {}
  };
  ask();
  const again = setInterval(ask, 700);
  await new Promise((r) => setTimeout(r, ms));
  clearInterval(again);
  try {
    m.destroy();
  } catch {}
  return fromMdns(records);
}

/* ---------- Разом ---------- */

/**
 * Диски в мережі: { items: [{ name, address, ip, port, url }], network }.
 * address — те, що піде в smb://: ім’я .local з Bonjour (не змінюється), інакше IP.
 * network — 'mobile' чи 'none', якщо телефон не в Wi‑Fi: тоді не шукаємо.
 */
export async function findNas({ port = SMB_PORT, nets = null, mdns = true, timeout = 800 } = {}) {
  const network = hostNetwork();
  if (network === 'mobile' || network === 'none') return { items: [], network };
  const mine = nets || (await myNets());
  const own = new Set(mine.map((n) => n.address));
  const [bonjour, open] = await Promise.all([mdns ? browseMdns() : [], scanPort(hostsOf(mine), port, timeout)]);
  const items = [];
  const seen = new Set();
  for (const d of bonjour) {
    if (own.has(d.ip) || seen.has(d.ip || d.host)) continue;
    seen.add(d.ip || d.host);
    items.push({ name: d.name, address: d.host, ip: d.ip, port: d.port });
  }
  const rest = open.filter((ip) => !seen.has(ip));
  const names = await Promise.all(rest.map(async (ip) => (await netbiosName(ip)) || (await routerName(ip))));
  rest.forEach((ip, i) => items.push({ name: names[i] || ip, address: ip, ip, port }));
  for (const d of items) d.url = `smb://${d.address}${d.port === SMB_PORT ? '' : `:${d.port}`}`;
  items.sort((a, b) => a.name.localeCompare(b.name, 'uk'));
  return { items, network: network || 'lan' };
}
