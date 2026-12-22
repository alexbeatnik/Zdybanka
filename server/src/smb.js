/**
 * Мережевий диск по SMB (NAS, спільна папка Windows чи macOS) — напряму, без підключення в системі.
 * Так «Диск» працює й на телефоні: Android не вміє підключати SMB як папку, а вузол Здибанки читає NAS сам.
 *
 * Папка — це адреса smb://nas.local/Video/Фільми (NAS, спільна папка на ньому, шлях у ній), логін і пароль.
 * Без пароля — вхід гостем. Сервер лише читає: нічого на NAS не змінює.
 *
 * Протокол — бібліотека smb3-client (чистий JavaScript, SMB 2.1–3.1.1, підпис і шифрування). Частину
 * беремо з її модулів напряму — тому версія в package.json закріплена точно:
 * - читання з будь-якого місця файлу, щоб відео перемотувалося. Її власний потік читає файл наперед
 *   без упину, і великий фільм опинився б у пам’яті; тут наперед читається кілька мегабайтів;
 * - перелік папки з розмірами й датами: її readdir їх не віддає, а з Samba ламається на другій сторінці.
 *
 * Запити до NAS ідуть по одному: бібліотека просить у NAS дозвіл (credit) лише на один запит наперед
 * і рахує їх неточно, а Samba обриває з’єднання, щойно клієнт надіслав більше, ніж дозволено.
 * Наступний запит іде одразу після відповіді на попередній — у домашній мережі це десятки МБ/с.
 *
 * З’єднання з NAS одне на адресу й логін, спільне для всіх запитів; після 5 хвилин тиші закривається.
 *
 * NAS, що мовчить, не повинен вішати решту застосунку: браузер (і WebView на телефоні) тримає до сервера лише
 * 6 з’єднань, і якщо всі вони чекають на NAS, не відкривається вже нічого — ні стрічка, ні повідомлення.
 * Тож запит до NAS чекає не довше STUCK_MS, а за запитом, на який NAS уже мовчить, у черзі не стоїть.
 */
import dns from 'node:dns';
import net from 'node:net';
import { Readable } from 'node:stream';
import { fail } from './util.js';
import { tr } from './i18n.js';

const CHUNK = 512 * 1024; // одне читання з потоку (до NAS іде шматками по 64 КБ)
const AHEAD = 2; // скільки таких читань стоїть у черзі наперед
const IDLE_MS = 5 * 60 * 1000;
const PORT = 445;
// NAS, що завис чи зник з мережі без розриву з’єднання (заснув, телефон перейшов на інший Wi‑Fi), мовчить, а
// бібліотека чекає відповіді без кінця. Тому:
const STUCK_MS = 15000; // мовчить стільки — з’єднання мертве: закриваємо, усі запити чують «NAS не відповідає»
const SLOW_MS = 4000; // мовчить стільки — запити в черзі за ним і нові одразу чують «не відповідає»
const DOWN_MS = 10000; // після мертвого з’єднання стільки часу не чекаємо на NAS, а одразу кажемо, що він не відповідає

export const isSmb = (p) => /^smb:\/\//i.test(String(p || ''));
/** Схоже на мережеву адресу: smb://…, \\nas\… або //nas/… */
export const looksSmb = (p) => /^(smb:|\\\\|\/\/)/i.test(String(p || '').trim());

/**
 * «smb://nas.local/Video/Фільми», «\\nas.local\Video\Фільми», «//nas.local/Video» →
 * { host, port, share, dir, user, url }; url — та сама адреса в одному вигляді, як її зберігає сервер.
 *
 * smb://… — це адреса: %20 у ній — пробіл (так копіює Finder). Шлях Windows (\\nas\…) — буквальний.
 * У url імена лишаються читабельними, лише «%» записано як %25: url знову розбирається в ті самі імена,
 * і папка, що буквально зветься «Season%20Final», не стає «Season Final».
 */
export function parseSmb(input) {
  const raw = String(input || '').trim();
  const literal = raw.startsWith('\\');
  let s = raw.replace(/\\/g, '/').replace(/^smb:/i, '').replace(/^\/+/, '');
  let user = '';
  const at = s.indexOf('@');
  if (at > 0 && at < (s.indexOf('/') === -1 ? s.length : s.indexOf('/'))) {
    try {
      user = decodeURIComponent(s.slice(0, at).split(':')[0]);
    } catch {
      fail(400, tr('Вкажіть адресу NAS, наприклад smb://nas.local/Video або smb://192.168.0.10/Video'));
    }
    s = s.slice(at + 1);
  }
  const parts = s.split('/').filter(Boolean).map((p) => {
    if (literal) return p;
    try {
      return decodeURIComponent(p);
    } catch {
      return p;
    }
  });
  const m = (parts.shift() || '').match(/^(\[[^\]]+\]|[^:]+)(?::(\d{1,5}))?$/);
  if (!m) fail(400, tr('Вкажіть адресу NAS, наприклад smb://nas.local/Video або smb://192.168.0.10/Video'));
  const host = m[1].replace(/^\[|\]$/g, '').toLowerCase();
  const port = Number(m[2] ?? PORT);
  if (!port || port > 65535) fail(400, tr('Некоректний порт у адресі NAS'));
  if (parts.some((p) => p === '..' || p === '.' || /[\\/\0]/.test(p))) fail(400, tr('Некоректний шлях на NAS'));
  const share = parts.shift() || '';
  const dir = parts.join('/');
  const hostPart = (host.includes(':') ? `[${host}]` : host) + (port === PORT ? '' : `:${port}`);
  const esc = (p) => p.replace(/%/g, '%25');
  const path = [share, ...parts].filter(Boolean).map(esc).join('/');
  return { host, port, share, dir, user, url: `smb://${hostPart}${path ? `/${path}` : ''}` };
}

/* ---------- Бібліотека ---------- */

let lib = null;
async function load() {
  if (!lib) {
    lib = (async () => {
      const main = await import('smb3-client');
      const base = new URL('.', import.meta.resolve('smb3-client'));
      const part = (p) => import(new URL(p, base).href);
      const [open, read, create, dir, info, cmd, paths] = await Promise.all([
        part('open/open.js'), part('open/read.js'), part('wire/structs/create.js'), part('wire/structs/queryDirectory.js'),
        part('wire/structs/queryInfo.js'), part('wire/commands.js'), part('paths.js'),
      ]);
      return { ...main, ...open, ...read, ...create, ...dir, ...info, ...cmd, ...paths };
    })();
    lib.catch(() => { lib = null; });
  }
  return lib;
}

/* ---------- Адреса NAS ---------- */

/** NAS у домашній мережі часто зветься nas.local; Android таких імен сам не знаходить — питаємо по mDNS. */
async function mdnsLookup(host) {
  const { default: mdns } = await import('multicast-dns');
  return new Promise((resolve) => {
    let m;
    try {
      m = mdns();
    } catch {
      resolve('');
      return;
    }
    const done = (ip) => {
      clearTimeout(timer);
      clearInterval(again);
      try {
        m.destroy();
      } catch {}
      resolve(ip);
    };
    m.on('response', (r) => {
      const a = [...(r.answers || []), ...(r.additionals || [])].find((x) => x.type === 'A' && x.name?.toLowerCase() === host);
      if (a) done(a.data);
    });
    m.on('error', () => done(''));
    const ask = () => m.query({ questions: [{ name: host, type: 'A' }] });
    ask();
    const again = setInterval(ask, 700);
    const timer = setTimeout(() => done(''), 2500);
  });
}

async function reach(host) {
  if (net.isIP(host)) return host;
  // спершу IPv4: на Mac звичайний пошук імені nas.local ще 5 секунд чекає на IPv6-адресу, якої в NAS немає.
  // nas.local Android сам не знаходить — тому водночас питаємо й по mDNS: що відповість першим
  const tries = [dns.promises.lookup(host, { family: 4 }).then((a) => a.address)];
  if (/\.local$/.test(host)) tries.push(mdnsLookup(host).then((ip) => ip || Promise.reject(new Error('mDNS'))));
  try {
    return await Promise.any(tries);
  } catch {}
  try {
    await dns.promises.lookup(host); // лише IPv6
    return host;
  } catch {
    throw Object.assign(new Error(tr`не знайдено ${host}`), { code: 'ENOTFOUND' });
  }
}

/* ---------- З’єднання ---------- */

const pool = new Map(); // адреса й логін → { client, ready, used, streams, heard, busy }
const down = new Map(); // «nas:445» → до коли NAS вважаємо таким, що не відповідає

function splitUser(login) {
  const s = String(login || '').trim();
  const m = s.match(/^([^\\/]+)[\\/](.+)$/); // ДОМЕН\користувач
  return m ? { domain: m[1], username: m[2] } : { domain: '', username: s };
}

const silent = (host) => Object.assign(new Error(tr`NAS ${host} не відповідає`), { code: 'ETIMEDOUT' });
/** NAS недосяжний (а не «не пустив» чи «немає такого»): кілька секунд після цього на нього не чекаємо. */
const unreachable = (err) => ['ETIMEDOUT', 'EHOSTUNREACH', 'ENETUNREACH', 'EHOSTDOWN'].includes(err?.code || err?.cause?.code)
  || /connect timeout/i.test(err?.message || '');

/** promise, але не довше ms; інакше — «NAS не відповідає» (і late() — прибрати за собою). */
async function upTo(promise, ms, host, late = () => {}) {
  let timer;
  try {
    return await Promise.race([promise, new Promise((resolve, reject) => {
      timer = setTimeout(() => {
        late();
        reject(silent(host));
      }, Math.max(0, ms));
    })]);
  } finally {
    clearTimeout(timer);
  }
}

async function connect(folder) {
  const { host, port } = parseSmb(folder.path);
  const where = `${host}:${port}`;
  if ((down.get(where) || 0) > Date.now()) throw silent(host);
  const key = [host, port, folder.smb_user || '', folder.smb_pass || ''].join('\n');
  let e = pool.get(key);
  // запити до NAS ідуть по одному: за запитом, на який NAS мовчить, нові не чекають
  if (e && quiet(e) > SLOW_MS) throw silent(host);
  const mine = !e;
  if (!e) {
    const guest = !folder.smb_pass;
    const { domain, username } = splitUser(folder.smb_user);
    e = { key, where, host, client: null, used: Date.now(), started: Date.now(), streams: 0, heard: 0, busy: 0, live: false };
    e.ready = (async () => {
      // Очікування бібліотеки теж спільне: до першого await у connect запис уже має бути в pool.
      const L = await load();
      const client = new L.Client({
        host: await reach(host),
        port,
        domain,
        username: username || 'guest',
        password: folder.smb_pass || '',
        connectTimeout: 6000,
        // гість не має ключа сесії: Samba обриває з’єднання, якщо підписувати чи шифрувати
        ...(guest ? { signing: 'disabled', encryption: 'disabled' } : {}),
      });
      e.client = client;
      // і вхід може повиснути: NAS прийняв з’єднання, а відповідати не відповідає
      await upTo(client.connect(), STUCK_MS, host, () => client.conn?.transport.socket.destroy());
      // один запит у дорозі (див. угорі): після входу бібліотека думає, що дозволів у неї два
      const credits = client.conn?.credits;
      if (credits && credits.credits > 1) credits.credits = 1;
      watch(e, client.conn);
      e.live = true;
      return client;
    })();
    pool.set(key, e);
    e.ready.catch((err) => {
      if (unreachable(err)) down.set(where, Date.now() + DOWN_MS);
      drop(e);
    });
    sweeper();
  }
  e.used = Date.now();
  // поки з’єднання встановлюється, на NAS чекає лише той, хто його почав; решта — не довше SLOW_MS
  if (mine || e.live) await e.ready;
  else await upTo(e.ready, e.started + SLOW_MS - Date.now(), host);
  return e;
}

/* ---------- NAS мовчить ---------- */

const waiting = (conn) => conn.pendingByMessageId.size + conn.pendingByAsyncId.size;

/**
 * Стежимо, коли NAS востаннє озивався і відколи ми чекаємо на його відповідь. Запит, що стоїть у черзі бібліотеки
 * (на дозвіл NAS, credit), можна відпустити з помилкою — shed().
 */
function watch(e, conn) {
  e.heard = Date.now();
  // озивається — будь-які байти, а не лише цілі відповіді: на повільному Wi‑Fi одна відповідь на читання (64 КБ)
  // іде й кілька секунд, і NAS тим часом не мовчить
  conn.transport.socket.on('data', () => {
    e.heard = Date.now();
  });
  // з’єднання обірвалося (NAS перезавантажили, Wi‑Fi пропав): бібліотека відмовляє лише тим, хто чекав відповіді, а
  // черга на дозвіл NAS чекала б без кінця. Відпускаємо її з «з’єднання обірвалося» — withNas спробує ще раз
  conn.on('close', () => {
    shed(e, Object.assign(new Error('connection closed'), { name: 'SmbProtocolError', status: 0 }));
    drop(e);
  });
  const send = conn.transport.send.bind(conn.transport);
  conn.transport.send = (frame) => {
    if (waiting(conn) <= 1) e.busy = Date.now(); // досі ні на що не чекали
    return send(frame);
  };
  const credits = conn.credits;
  const take = credits.take.bind(credits);
  credits.take = (n) => {
    if (quiet(e) > SLOW_MS) return Promise.reject(silent(e.host));
    const queued = credits.waiters.length;
    const granted = take(n);
    if (credits.waiters.length === queued) return granted; // дозвіл є — запит іде одразу
    const w = credits.waiters[credits.waiters.length - 1];
    return new Promise((resolve, reject) => {
      w.resolve = resolve;
      w.fail = reject;
    });
  };
}

/** Відпустити з помилкою запити, що стоять у черзі до NAS: той, на який він мовчить, і далі чекає відповіді. */
function shed(e, err = silent(e.host)) {
  const list = e.client?.conn?.credits?.waiters || [];
  for (let i = list.length - 1; i >= 0; i--) if (list[i].fail) list.splice(i, 1)[0].fail(err);
}

/** Скільки мс NAS мовчить, хоча ми чекаємо на його відповідь; 0 — не чекаємо. */
function quiet(e) {
  const conn = e.client?.conn;
  if (!e.heard || !conn || conn.closed || !waiting(conn)) return 0;
  return Date.now() - Math.max(e.heard, e.busy);
}

/**
 * NAS не відповідає: обірвати з’єднання, і всім, хто чекав на нього, — помилка. Самі бібліотека й ОС чекали б
 * без кінця: відповіді, якої немає, і черги на запит (її бібліотека не відпускає навіть після розриву).
 */
function kill(e) {
  down.set(e.where, Date.now() + DOWN_MS);
  const conn = e.client?.conn;
  if (conn && !conn.closed) {
    conn.closed = true; // нові запити — одразу помилка
    conn.transport.closed = true;
    conn.fail(silent(e.host)); // ті, що чекали відповіді
    shed(e); // ті, що стояли в черзі
    conn.credits.release(1e9); // і ті, кого shed не знає: підуть далі й упадуть на закритому з’єднанні
    conn.transport.socket.destroy();
  }
  drop(e);
}

function drop(e) {
  if (pool.get(e.key) === e) pool.delete(e.key);
  e.client?.close().catch(() => {});
}

let sweep = null;
function sweeper() {
  if (sweep) return;
  sweep = setInterval(() => {
    const now = Date.now();
    for (const e of pool.values()) {
      const q = quiet(e);
      if (q > STUCK_MS) kill(e);
      else if (q > SLOW_MS) shed(e);
      else if (!e.streams && now - e.used > IDLE_MS) drop(e);
    }
    for (const [where, until] of down) if (until <= now) down.delete(where);
    if (!pool.size && !down.size) {
      clearInterval(sweep);
      sweep = null;
    }
  }, 1000);
  sweep.unref();
}

/** Помилка з’єднання (а не «файлу немає» чи «немає доступу»): з’єднання закриваємо й пробуємо ще раз. */
const broken = (err) => !err?.status || err.name === 'SmbProtocolError' || ['ENXIO'].includes(err.code);

/** fn(сесія) з повтором, якщо з’єднання з NAS тим часом обірвалося (NAS перезавантажили, Wi-Fi перепідключився). */
async function withNas(folder, fn) {
  for (let attempt = 0; ; attempt++) {
    const e = await connect(folder);
    try {
      return await fn(e, await load());
    } catch (err) {
      // з’єднання після такої помилки більше не годиться — і після повтору теж: інакше наступний запит
      // (скажімо, «Додати папку» з тим самим неправильним логіном) чекав би на нього без кінця.
      // «Не відповідає» — інше: долю з’єднання вирішує сторож (kill), а новий запит лише ще раз чекав би
      if (broken(err) && err.code !== 'ENOTFOUND' && err.code !== 'ETIMEDOUT') {
        drop(e);
        if (attempt === 0) continue;
      }
      throw err;
    }
  }
}

/* ---------- Шляхи ---------- */

/** Шлях усередині папки → спільна папка й шлях у ній. */
function where(folder, rel) {
  const { share, dir } = parseSmb(folder.path);
  return { share, rest: [dir, rel].filter(Boolean).join('/') };
}

const SHARE = (L) => L.ShareAccess.READ | L.ShareAccess.WRITE | L.ShareAccess.DELETE;
const toMs = (L, t) => (t ? L.smbTimeToDate(t).getTime() : 0);

async function openIn(e, L, folder, rel, dirOnly) {
  const { share, rest } = where(folder, rel);
  const tree = await e.client.treeFor(share);
  return L.Open.create(tree, {
    filename: L.toSmbPath(rest),
    desiredAccess: L.FileAccess.FILE_READ_DATA | L.FileAccess.FILE_READ_ATTRIBUTES,
    shareAccess: SHARE(L),
    createDisposition: L.CreateDisposition.OPEN,
    createOptions: dirOnly === true ? L.CreateOptions.DIRECTORY_FILE : dirOnly === false ? L.CreateOptions.NON_DIRECTORY_FILE : 0,
    fileAttributes: 0,
  });
}

const statOf = (L, meta) => ({
  size: Number(meta.endOfFile),
  mtimeMs: toMs(L, meta.lastWriteTime),
  isDir: (Number(meta.fileAttributes) & L.FileAttribute.DIRECTORY) !== 0,
});

/* ---------- Читання ---------- */

/** Що лежить у папці: [{ name, dir, size, mtimeMs }]. */
export function smbList(folder, rel = '') {
  return withNas(folder, async (e, L) => {
    const open = await openIn(e, L, folder, rel, true);
    try {
      const out = [];
      for (let first = true; ; first = false) {
        // шаблон «*» — у кожному запиті: Samba на порожній відповідає «некоректне ім’я»
        const body = L.encodeQueryDirectoryRequest({
          fileInformationClass: L.FileInformationClass.FileIdBothDirectoryInformation,
          flags: first ? L.QueryDirectoryFlag.RESTART_SCANS : 0,
          fileIndex: 0,
          fileId: open.fileId,
          searchPattern: '*',
          outputBufferLength: 65536,
        });
        const signing = open.tree.session.makeSigning();
        const resp = await open.tree.conn.send(L.SmbCommand.QUERY_DIRECTORY, body, {
          sessionId: open.tree.session.sessionId,
          treeId: open.tree.treeId,
          ...(signing !== undefined ? { signing } : {}),
          encrypt: open.tree.encryptRequired,
          creditCharge: 1,
        });
        if (resp.header.status === L.NTStatus.STATUS_NO_MORE_FILES) break;
        if (!L.isSuccess(resp.header.status)) throw new L.SmbError({ status: resp.header.status, message: `QUERY_DIRECTORY: ${L.statusName(resp.header.status)}` });
        const buf = L.decodeQueryDirectoryResponse(resp.body, 64);
        const page = buf.length ? L.parseFileIdBothDirectoryInformation(buf) : [];
        if (!page.length) break;
        for (const x of page) {
          if (x.fileName === '.' || x.fileName === '..') continue;
          out.push({ name: x.fileName, dir: (x.fileAttributes & L.FileAttribute.DIRECTORY) !== 0, size: Number(x.endOfFile), mtimeMs: toMs(L, x.lastWriteTime) });
        }
      }
      return out;
    } finally {
      await open.close().catch(() => {});
    }
  });
}

/** { size, mtimeMs, isDir } файлу чи папки. */
export function smbStat(folder, rel = '') {
  return withNas(folder, async (e, L) => {
    const open = await openIn(e, L, folder, rel);
    try {
      return statOf(L, open.meta);
    } finally {
      await open.close().catch(() => {});
    }
  });
}

/**
 * Відкрити файл для читання: { size, mtimeMs, stream(start, end) }. Потік читає наперед кілька шматків,
 * не більше; коли його закривають (браузер перемотав чи пішов), файл на NAS закривається.
 * Якщо stream так і не викликали — close().
 */
export function smbOpen(folder, rel) {
  return withNas(folder, async (e, L) => {
    const open = await openIn(e, L, folder, rel, false);
    const st = statOf(L, open.meta);
    e.streams++;
    let closed = false;
    const close = () => {
      if (closed) return Promise.resolve();
      closed = true;
      e.streams--;
      e.used = Date.now();
      return open.close().catch(() => {});
    };
    const stream = (start = 0, end = st.size - 1) => {
      let next = start;
      const queue = [];
      const fill = () => {
        while (queue.length < AHEAD && next <= end) {
          const len = Math.min(CHUNK, end - next + 1);
          const p = L.readAt(open, BigInt(next), len);
          p.catch(() => {}); // помилку побачить read(), коли дійде черга
          queue.push({ p, len });
          next += len;
        }
      };
      return new Readable({
        highWaterMark: CHUNK,
        async read() {
          fill();
          const chunk = queue.shift();
          if (!chunk) {
            this.push(null);
            return;
          }
          try {
            const buf = await chunk.p;
            e.used = Date.now();
            if (buf.length) this.push(buf);
            // файл став коротшим, поки його читали: це помилка, а не кінець — відповідь обіцяла більше
            // (Content-Length), і браузер чекав би решти, а копія в «Моїх відео» була б обрізаною
            if (buf.length < chunk.len) this.destroy(Object.assign(new Error(tr('Файл на NAS змінився, поки його читали')), { code: 'ESHORT' }));
          } catch (err) {
            this.destroy(err);
          }
        },
        destroy(err, cb) {
          next = end + 1;
          close().finally(() => cb(err));
        },
      });
    };
    return { ...st, stream, close };
  });
}

/** Спільні папки на NAS — щоб підказати, якщо назву спільної папки вказано з помилкою. */
async function shareNames(folder) {
  try {
    return await withNas(folder, async (e) => (await e.client.listShares()).filter((s) => s.type === 'disk' && !s.name.endsWith('$')).map((s) => s.name));
  } catch {
    return [];
  }
}

/**
 * NAS не пустив: неправильний логін чи пароль, або гостей не пускає. Samba з «map to guest = bad user» незнайомий
 * логін мовчки пускає гостем — тоді не сходиться підпис відповіді, і це теж «не той логін».
 */
export const smbAuthError = (err) => err?.name === 'SmbAuthError' || [0xc000006d, 0xc0000072, 0xc000006e, 0xc0000071].includes(Number(err?.status) || 0)
  || /signature verify failed/i.test(err?.message || '');

/**
 * Спільні папки на NAS ({ path: 'smb://nas', smb_user, smb_pass }): [{ name, comment }], без службових (C$, IPC$).
 * Якщо NAS хоче логін — { login: 'що сказати людині' } замість списку.
 */
export async function smbShares(folder) {
  try {
    const list = await withNas(folder, async (e) => e.client.listShares());
    return { shares: list.filter((s) => s.type === 'disk' && !s.name.endsWith('$')).map((s) => ({ name: s.name, comment: s.comment || '' })) };
  } catch (err) {
    // гостя пустили, а перелік папок не показують (так робить Windows) — теж просимо логін
    if (smbAuthError(err) || Number(err?.status) === 0xc0000022) {
      return { login: folder.smb_pass ? tr('NAS не прийняв логін чи пароль') : tr('NAS не пускає гостей: вкажіть логін і пароль') };
    }
    fail(400, await smbProblem(err, folder));
  }
}

/**
 * Що в папці на NAS — для вибору папки в налаштуваннях: { list: [{ name, dir, size, mtimeMs }] }.
 * Якщо справа в логіні (гостям закрито, пароль не той, цьому логіну закрито) — { login: 'що сказати людині' }.
 */
export async function smbPeek(folder) {
  try {
    return { list: await smbList(folder, '') };
  } catch (err) {
    const code = err?.code || err?.cause?.code;
    if (smbAuthError(err) || code === 'EACCES' || Number(err?.status) === 0xc0000022) return { login: await smbProblem(err, folder) };
    fail(400, await smbProblem(err, folder));
  }
}

/** Помилка NAS людською мовою. */
export async function smbProblem(err, folder) {
  const { host, share, port } = parseSmb(folder.path);
  const code = err?.code || err?.cause?.code;
  const status = Number(err?.status) || 0;
  if (smbAuthError(err)) {
    return folder.smb_pass ? tr('NAS не прийняв логін чи пароль') : tr('NAS не пускає гостей: вкажіть логін і пароль');
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') return tr`Не знайшли «${host}» у мережі. Спробуйте IP-адресу NAS, наприклад smb://192.168.0.10/${share || 'Video'}`;
  if (code === 'ECONNREFUSED') return tr`NAS ${host} не приймає SMB-підключень${port === PORT ? '' : tr` на порту ${port}`}. Чи ввімкнено в ньому SMB (спільний доступ для Windows)?`;
  if (code === 'EHOSTUNREACH' || code === 'ENETUNREACH' || code === 'ETIMEDOUT' || /timed? ?out/i.test(err?.message || '')) {
    return tr`NAS ${host} не відповідає. Чи він увімкнений і в цій самій мережі?`;
  }
  if (status === 0xc00000cc) {
    const names = await shareNames(folder);
    return tr`На NAS немає спільної папки «${share}»${names.length ? tr`. Є: ${names.join(', ')}` : ''}`;
  }
  if (code === 'ENOENT') return tr('Такої папки на NAS немає');
  if (code === 'ENOTDIR') return tr('Це файл, а не папка');
  if (code === 'EACCES') return folder.smb_pass ? tr('З цим логіном немає доступу до папки') : tr('Гостям ця папка закрита: вкажіть логін і пароль');
  // спільної версії SMB немає: NAS уміє лише SMB 1 чи 2.0 (а ми — від 2.1)
  if (/negotiat/i.test(err?.message || '')) return tr('NAS говорить лише застарілою версією SMB (1 чи 2.0). Увімкніть у його налаштуваннях SMB 3 або SMB 2');
  if (code === 'ECONNRESET' || /connection closed/i.test(err?.message || '')) return tr`${host} обірвав з’єднання: це не мережевий диск, або в ньому вимкнено SMB 2 і 3`;
  return tr`Не вдалося відкрити папку на NAS: ${err?.message || err}`;
}

/** Порожній рядок, якщо папку на NAS можна читати; інакше — що не так. */
export async function smbCheck(folder) {
  return (await smbCheckFull(folder)).problem;
}

/** { problem, login }: login — справа в логіні (гостей не пускають, пароль не той, цьому логіну папка закрита). */
export async function smbCheckFull(folder) {
  const { share } = parseSmb(folder.path);
  if (!share) {
    const names = await shareNames(folder);
    return { problem: tr`Вкажіть і спільну папку: smb://${parseSmb(folder.path).host}/${names[0] || 'Video'}${names.length ? tr`. На NAS є: ${names.join(', ')}` : ''}`, login: false };
  }
  try {
    const st = await smbStat(folder);
    return { problem: st.isDir ? '' : tr('Це файл, а не папка'), login: false };
  } catch (err) {
    const login = smbAuthError(err) || (err?.code || err?.cause?.code) === 'EACCES' || Number(err?.status) === 0xc0000022;
    return { problem: await smbProblem(err, folder), login };
  }
}

/** Закрити всі з’єднання (зупинка сервера, тести). */
export function smbCloseAll() {
  for (const e of [...pool.values()]) drop(e);
  down.clear();
}
