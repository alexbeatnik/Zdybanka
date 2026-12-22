// Сусіди: пошук вузлів у мережі (mDNS або за адресою), знайомство й синхронізація журналів.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { q, tx, getSetting, setSetting } from '../db.js';
import { config, UPLOAD_DIR } from '../config.js';
import { now, fail } from '../util.js';
import { emit, pushCounters } from '../realtime.js';
import {
  signRequest, pull, heads, entriesFor, pairCommit, pairCode, randomHex, isPub,
} from '../../../web/js/p2p/core.js';
import {
  store, events, nodeId, allLocal, identity, ensureAll, ensureRemoteUser, isHash, record, hashFile, extOf, VIDEO_EXT, AUDIO_EXT, MAIL_EXT,
  learnRemoved,
} from './store.js';
import { applyPending, retryUnknown, friendState } from './apply.js';
import { exchangeMail, cleanupMail, sealWaiting, mailFor, ackMail } from './mail.js';
import { publishPending } from './share.js';
import { resumeLinks, cleanupLinks } from './link.js';
import { mediaPaused, trackMedia } from './activity.js';
import { roomFor, release, askSql } from './space.js';
import { NEARBY_WINDOW } from '../models.js';
import { noticeRenewed, noticeRenewedAll } from './renewed.js';
import { tr } from '../i18n.js';

const PEER_TTL = 70 * 1000; // сусід зник, якщо стільки не відповідав
const TICK = 20 * 1000;
const RESYNC = 60 * 1000;

/** node → { node, base, via, device, people, seen, syncing, synced, fresh, error } */
const peers = new Map();
let port = 0;
let started = false;
let bonjour = null;
let browsers = [];

// Назва застосунку в мережі: її кажуть /p2p/hello і служба mDNS (_zdybanka._tcp)
const APP = 'zdybanka';
// Пристрої з версією до перейменування (там у мережі ще стара назва): ми їх знаходимо й забираємо в них нове,
// хоч самі вони нас і не бачать. Так старий застосунок на телефоні (новий там — окремий застосунок) встигає
// віддати все своє, перш ніж його приберуть. Прибрати, щойно старих версій не лишиться.
const OLD_APP = 'freetter';

const cleanBase = (base) => String(base).trim().replace(/\/+$/, '');

/** Адреса з поля вводу: «192.168.1.5», «192.168.1.5:3000» або «http://…». */
export function normalizeAddress(address) {
  let a = String(address || '').trim();
  if (!a) return null;
  if (!/^https?:\/\//i.test(a)) a = `http://${a}`;
  try {
    const u = new URL(a);
    if (!u.port && !/:\d+$/.test(u.host)) u.port = '3000';
    return `${u.protocol}//${u.host}`;
  } catch {
    return null;
  }
}

/* ---------- Що ми розповідаємо про себе ---------- */

export function hello() {
  // хто саме приєднує цей пристрій до себе з іншого, того сусідам не показуємо: це ще тимчасовий профіль «Новий пристрій»
  const people = q.all(`SELECT u.first_name, u.last_name, u.avatar, l.id_pub, l.dev_pub FROM p2p_local l JOIN users u ON u.id = l.user_id
    WHERE u.is_remote = 0 AND u.is_bot = 0
      AND NOT EXISTS (SELECT 1 FROM p2p_links k WHERE k.user_id = u.id AND k.incoming = 0 AND k.state IN ('wait', 'ok'))
    ORDER BY u.id`);
  return {
    app: APP,
    v: 1,
    node: nodeId(),
    now: Date.now(), // за ним сусід підписує запити до нас, навіть якщо його годинник іде інакше
    device: config.deviceName,
    // dev — пристрій людини на цьому вузлі: так її інший пристрій бачить, що саме цей поруч
    people: people.map((p) => ({
      id: p.id_pub, dev: p.dev_pub, first_name: p.first_name, last_name: p.last_name, avatar: p.avatar ? `/p2p/avatar/${p.id_pub}` : null,
    })),
  };
}

/* ---------- Запити до сусідів ---------- */

/** Час за годинником сусіда: наш плюс різниця, яку ми побачили в його hello. */
const peerTime = (peer) => Date.now() + (peer.skew || 0);

export async function signedFetch(peer, me, method, urlPath, body, { range, signal } = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const headers = await signRequest(me, { method, path: urlPath, body: text, aud: peer.node, t: peerTime(peer) });
  if (range) headers.range = range;
  if (text) headers['content-type'] = 'application/json';
  const wait = method === 'GET' ? 120000 : /^\/p2p\/(mail|carry|push|wait)$/.test(urlPath) ? 60000 : 15000; // файли й пошта бувають великі
  const res = await fetch(peer.base + urlPath, { method, headers, body: text || undefined, signal: signal || AbortSignal.timeout(wait), redirect: signal ? 'error' : 'follow' });
  if (!res.ok) {
    let msg = `${urlPath}: ${res.status}`;
    let info = null;
    try {
      info = await res.json();
      msg = info.error || msg;
    } catch {}
    // цей пристрій прибрали з іншого пристрою людини — сусід показав запис про це: «Мої пристрої» скажуть
    if (res.status === 403 && info?.removed && me.userId && (await learnRemoved(me, info.removed))) emit(me.userId, 'p2p', {});
    const err = new Error(msg);
    err.status = res.status;
    throw err;
  }
  return res;
}

export const call = async (peer, me, urlPath, body) => (await signedFetch(peer, me, 'POST', urlPath, body)).json();

/** Порт, на якому слухає цей вузол (для сусідів). */
export const listenPort = () => port;

/* ---------- Сусіди ---------- */

function publicPeer(p) {
  return { node: p.node, base: p.base, via: p.via, device: p.device, people: p.people, seen: p.seen, synced: p.synced, syncing: !!p.syncing, fresh: p.fresh, error: p.error };
}

export const listPeers = () => [...peers.values()].filter((p) => Date.now() - p.seen < PEER_TTL).map(publicPeer);
export const findPeer = (node) => peers.get(node) || null;
export const peerOf = (personId) => [...peers.values()].find((p) => Date.now() - p.seen < PEER_TTL && p.people.some((x) => x.id === personId)) || null;

function changedPeers() {
  for (const u of allLocal()) emit(u.userId, 'p2p', {});
  hostReport();
}

/* ---------- Стан для застосунку на телефоні ---------- */

let serving = 0; // запити сусідів до нас (забирають наше), які ще тривають
let hostLast = '';

/** Стан для оболонок, що запитали HOST_STATUS=1. */
export function hostReport() {
  if (!config.hostStatus) return;
  const busy = serving > 0 || downloading.size > 0 || [...peers.values()].some((p) => p.syncing);
  const s = JSON.stringify({ near: listPeers().length, busy });
  if (s === hostLast) return;
  hostLast = s;
  process.stdout.write(`@@zdybanka ${s}\n`);
}

/** Express: сусід щось забирає в нас — поки запит триває, вузол зайнятий. «Ти ще тут?» (hello, кожні 20 с) — не обмін. */
export function servingPeer(req, res, next) {
  // hello й чекання на нове (/wait висить до 25 с) — не обмін: телефон через них не мусить лишатися активним
  if (!config.hostStatus || req.path === '/hello' || req.path === '/wait') return next();
  serving++;
  hostReport();
  res.once('close', () => {
    serving--;
    hostReport();
  });
  next();
}

/** Запитати вузол за адресою; якщо це Здибанка — запам’ятати сусіда. */
export async function probe(base, via = 'manual') {
  base = cleanBase(base);
  let info;
  const t0 = Date.now();
  let t1 = t0;
  try {
    const res = await fetch(`${base}/p2p/hello`, { signal: AbortSignal.timeout(5000) });
    info = res.ok ? await res.json() : null;
    t1 = Date.now();
  } catch {
    info = null;
  }
  if (!info || ![APP, OLD_APP].includes(info.app) || typeof info.node !== 'string' || !/^[0-9a-f]{32}$/.test(info.node)) return null;
  if (info.node === nodeId()) return { self: true };
  const people = (Array.isArray(info.people) ? info.people : []).filter((x) => x && isPub(x.id)).slice(0, 50).map((x) => ({
    id: x.id,
    dev: isPub(x.dev) ? x.dev : null,
    first_name: String(x.first_name || '').slice(0, 50),
    last_name: String(x.last_name || '').slice(0, 50),
    avatar: typeof x.avatar === 'string' && x.avatar.startsWith('/p2p/avatar/') ? `${base}${x.avatar}` : null,
  }));
  let peer = peers.get(info.node);
  const isNew = !peer || Date.now() - peer.seen >= PEER_TTL;
  if (!peer) {
    peer = { node: info.node, synced: 0, fresh: {}, error: '', syncing: null };
    peers.set(info.node, peer);
  }
  // ручна адреса важливіша за знайдену: її людина ввела сама
  if (!peer.base || via === 'manual' || peer.via !== 'manual' || isNew) {
    peer.base = base;
    peer.via = via;
  }
  // за цією адресою тепер інший вузол: пристрій очистили чи перевстановили застосунок — старого там уже немає
  let replaced = false;
  for (const [node, other] of peers) {
    if (node === info.node || other.base !== peer.base) continue;
    peers.delete(node);
    leftNearby(other.people);
    replaced = true;
  }
  const before = peer.people || [];
  Object.assign(peer, { device: String(info.device || '').slice(0, 60), people, seen: Date.now() });
  // годинник сусіда може поспішати чи відставати: підписуємо запити до нього за його часом (signedFetch)
  if (Number.isFinite(info.now)) peer.skew = Math.round(info.now - (t0 + t1) / 2);
  markSeen(peer);
  // кого на вузлі більше немає (видалили користувача, приєднаний пристрій пішов) — уже не «поруч»
  leftNearby(before.filter((x) => !people.some((y) => y.id === x.id)));
  if (replaced && !isNew) changedPeers();
  if (isNew) {
    changedPeers();
    syncPeer(peer).catch(() => {});
    // сусід міг нас ще не знати (наприклад, після перезапуску): хай забере наше нове й запам’ятає адресу
    if (via !== 'incoming') pokePeer(peer);
  }
  return peer;
}

/** Цих людей поруч більше немає (якщо їх немає й на іншому вузлі поруч): уже не «онлайн». */
function leftNearby(list) {
  const live = new Set(listPeers().flatMap((p) => p.people.map((x) => x.id)));
  const ids = JSON.stringify((list || []).map((x) => x.id).filter((id) => !live.has(id)));
  if (ids === '[]') return;
  q.run(`UPDATE users SET last_seen = MIN(last_seen, ?) WHERE is_remote = 1 AND p2p_id IN (SELECT value FROM json_each(?))`, now() - NEARBY_WINDOW - 1, ids);
}

/** Друзі на вузлі, який поруч, — «онлайн». */
function markSeen(peer) {
  const ids = JSON.stringify(peer.people.map((x) => x.id));
  q.run('UPDATE users SET last_seen = ? WHERE is_remote = 1 AND p2p_id IN (SELECT value FROM json_each(?))', now(), ids);
}

/* ---------- Синхронізація ---------- */

/** Забрати в сусіда все нове для кожної людини цього вузла. */
export function syncPeer(peer) {
  if (peer.syncing) {
    // поки забираємо, сусід міг дописати ще — заберемо одразу після
    peer.again = true;
    return peer.syncing;
  }
  setImmediate(hostReport); // peer.syncing уже задано
  peer.syncing = (async () => {
    let got = 0;
    let mail = 0;
    const errors = [];
    const fresh = {};
    for (const me of allLocal()) {
      try {
        const res = await pull(store, async (urlPath, body) => {
          const r = await call(peer, me, urlPath, body);
          if (urlPath === '/p2p/heads') seenFriendship(me, r?.you);
          return r;
        });
        got += res.entries;
        errors.push(...res.errors);
        for (const dev of res.journals) {
          const j = store.journal(dev);
          fresh[j.id] = (fresh[j.id] || 0) + q.val("SELECT COUNT(*) FROM p2p_entries WHERE dev = ? AND kind = 'post' AND state = 0", dev);
        }
      } catch (e) {
        errors.push(e.message);
      }
      // пошта: листи цій людині й ті, що вона може передати спільним друзям
      try {
        mail += await exchangeMail(me, (urlPath, body) => call(peer, me, urlPath, body));
      } catch (e) {
        errors.push(e.message);
      }
    }
    // і навпаки: що сусід у нас ще не забрав — віддамо самі (див. pushTo)
    await pushTo(peer);
    const applied = got ? applyPending() : 0;
    // нове з іншого свого пристрою (наприклад, друзі) — журнали тих друзів заберемо одразу, а не за хвилину
    const mine = new Set(allLocal().map((m) => m.id.pub));
    if (got && Object.keys(fresh).some((id) => mine.has(id))) peer.again = true;
    // нове, яке ми щойно забрали, може знадобитися й іншим сусідам (друг «привозить» новини) — хай заберуть
    if (got) schedulePoke();
    // фото з нових записів (і ті, що раніше не вдалося забрати) — одразу; відео й музика — у фоні
    if (q.get('SELECT 1 FROM p2p_need WHERE tries < 20 AND size <= ?', SMALL)) await fetchBlobs(peer, allLocal()[0], SMALL);
    fetchBig(peer);
    const error = errors.length && !got && !mail ? errors[0] : '';
    const changed = got || applied || error !== peer.error || !peer.synced;
    peer.synced = Date.now();
    peer.error = error;
    if (got) {
      peer.fresh = fresh;
      q.run('UPDATE p2p_people SET synced_at = ? WHERE id IN (SELECT value FROM json_each(?))', now(), JSON.stringify(Object.keys(fresh)));
    }
    if (changed) changedPeers();
    return { entries: got, applied, messages: mail, errors };
  })().finally(() => {
    peer.syncing = null;
    if (peer.again) {
      peer.again = false;
      syncPeer(peer).catch(() => {});
    }
    hostReport();
  });
  return peer.syncing;
}

/** Вузол сказав, хто з його людей вважає нашу людину другом. */
function seenFriendship(me, you) {
  if (!you || typeof you !== 'object') return;
  for (const [id, isFriend] of Object.entries(you)) {
    const remote = isPub(id) && q.get('SELECT * FROM users WHERE p2p_id = ? AND is_remote = 1', id);
    if (remote) friendState({ id: me.userId }, remote, !!isFriend);
  }
}

/* ---------- Файли за хешем ---------- */

const MB = 1024 * 1024;
const SMALL = 8 * MB; // фото й дрібне забираємо одразу під час синхронізації; більше — у фоні
const IDLE = 30 * 1000; // сусід мовчить стільки — обрив (сам файл може йти й годину)
const downloading = new Set();

/** Найбільший файл такого виду, який беремо в сусідів. */
function limitOf(file) {
  const ext = extOf(file);
  if (VIDEO_EXT.includes(ext)) return config.maxVideoMB * MB;
  if (AUDIO_EXT.includes(ext)) return config.maxAudioMB * MB;
  if (MAIL_EXT.includes(ext)) {
    // Окремий ліміт діє тільки для файлу, який адресат погодився забрати.
    const accepted = q.get(`SELECT 1 FROM p2p_secrets s JOIN messages m ON m.id = s.message_id
      WHERE s.hash = ? AND m.media_kind = 'file' AND m.file_state = 'accepted'`, path.basename(file, '.enc'));
    return (accepted ? config.maxFileMB : Math.max(config.maxVideoMB, config.maxAudioMB)) * MB + 64;
  }
  return config.maxPhotoMB * MB * 2;
}

const fail404 = (status, msg) => Object.assign(new Error(msg), { status });

/** Забрати один файл у сусіда; недокачане (.part) продовжуємо з місця обриву. */
async function download(peer, me, n) {
  const full = path.join(UPLOAD_DIR, n.file);
  const part = `${full}.part`;
  const limit = n.size > 0 ? Math.min(n.size, limitOf(n.file)) : limitOf(n.file);
  let from = 0;
  try {
    from = fs.statSync(part).size;
  } catch {}
  if (from > limit) {
    fs.rmSync(part, { force: true });
    from = 0;
  }
  // уже все є (обірвалося між докачуванням і перевіркою) — лишилося перевірити хеш
  if (!(n.size > 0 && from >= n.size)) await fetchPart(peer, me, n, part, from, limit);
  if ((await hashFile(part)) !== n.hash) {
    fs.rmSync(part, { force: true });
    throw new Error(tr('файл не той'));
  }
  fs.renameSync(part, full);
  tx(() => {
    // файл, який людина попросила сама, вважаємо щойно відкритим — щоб його одразу не витіснило інше
    q.run('INSERT OR REPLACE INTO p2p_blobs(hash, file, size, used_at) VALUES (?, ?, ?, ?)', n.hash, n.file, fs.statSync(full).size, n.want_at || 0);
    q.run('DELETE FROM p2p_need WHERE hash = ?', n.hash);
  });
  events.emit('blob', { hash: n.hash, file: n.file });
}

/** Докачати в part байти з from; сусід, що замовк на IDLE, — обрив. */
async function fetchPart(peer, me, n, part, from, limit) {
  const urlPath = `/p2p/blob/${n.hash}`;
  const headers = await signRequest(me, { method: 'GET', path: urlPath, body: '', aud: peer.node, t: peerTime(peer) });
  if (from) headers.range = `bytes=${from}-`;
  const ctl = new AbortController();
  const transfer = n.t ? trackMedia(n.hash, ctl, peer.device) : null;
  if (transfer && mediaPaused()) ctl.abort();
  let timer = setTimeout(() => ctl.abort(), IDLE);
  const alive = () => {
    clearTimeout(timer);
    timer = setTimeout(() => ctl.abort(), IDLE);
  };
  let got = 0;
  try {
    const res = await fetch(peer.base + urlPath, { headers, signal: ctl.signal });
    if (res.status === 416) await res.body?.cancel(); // уже все є — лишилося перевірити
    else {
      if (!res.ok) {
        await res.body?.cancel();
        throw fail404(res.status, `${urlPath}: ${res.status}`);
      }
      if (res.status !== 206) from = 0; // сусід віддає файл з початку
      if (from + Number(res.headers.get('content-length') || 0) > limit) throw new Error('завеликий файл'); // i18n-skip
      let size = from;
      await pipeline(Readable.fromWeb(res.body), async function* (src) {
        for await (const chunk of src) {
          alive();
          size += chunk.length;
          got += chunk.length;
          transfer?.received(chunk.length);
          if (size > limit) throw new Error('завеликий файл'); // i18n-skip
          yield chunk;
        }
      }, fs.createWriteStream(part, { flags: from ? 'a' : 'w' }));
    }
  } catch (e) {
    e.progress = got > 0 || !!transfer && mediaPaused();
    if (e.message === 'завеликий файл') fs.rmSync(part, { force: true }); // i18n-skip
    throw e;
  } finally {
    transfer?.finish();
    clearTimeout(timer);
  }
}

/**
 * Докачати файли, яких бракує. Спершу те, що людина попросила сама; далі фото, аватарки й файли листів (дрібні — першими);
 * далі відео й музика друзів — від найновіших, поки вони вміщаються в місце під файли друзів (див. space.js).
 */
async function fetchBlobs(peer, me, max = Number.MAX_SAFE_INTEGER) {
  if (!me) return;
  const need = q.all(`SELECT n.*, COALESCE((SELECT MAX(created_at) FROM videos WHERE file = n.file), (SELECT MAX(created_at) FROM audios WHERE file = n.file), 0) AS t
    FROM p2p_need n WHERE tries < 20 AND size <= ? AND (? = 0 OR t = 0) AND NOT ${askSql()}
    ORDER BY want_at DESC, t > 0, t DESC, size, rowid LIMIT 200`, max, Number(mediaPaused()));
  const ctx = {};
  for (const n of need) {
    if (Date.now() - peer.seen >= PEER_TTL) break; // сусід пішов
    if (n.t && mediaPaused()) continue;
    if (!isHash(n.hash) || downloading.has(n.hash) || !roomFor(n, ctx)) continue;
    downloading.add(n.hash);
    hostReport();
    try {
      await download(peer, me, n);
      ctx.files = null; // на диску новий файл — наступному перерахувати
    } catch (e) {
      // 404 — у цього сусіда файлу немає, спитаємо в іншого; обрив посеред файлу — продовжимо; рахуємо лише справжні невдачі
      if (e.status !== 404 && !e.progress) q.run('UPDATE p2p_need SET tries = tries + 1 WHERE hash = ?', n.hash);
    } finally {
      downloading.delete(n.hash);
      release(n.hash);
      hostReport();
    }
  }
}

/** Людина попросила файл чи змінилося місце — забрати в сусідів, які поруч, не чекаючи. Повертає, скільки їх поруч. */
export function fetchSoon() {
  const me = allLocal()[0];
  let near = 0;
  for (const p of peers.values()) {
    if (Date.now() - p.seen >= PEER_TTL) continue;
    near++;
    fetchBlobs(p, me, SMALL).catch(() => {});
    fetchBig(p);
  }
  return near;
}

/** Великі файли — у фоні, по одному, щоб синхронізація не чекала на них. */
let bigRun = null;
function fetchBig(peer) {
  if (bigRun || !q.get(`SELECT 1 FROM p2p_need n WHERE tries < 20 AND size > ? AND NOT ${askSql()}`, SMALL)) return;
  bigRun = fetchBlobs(peer, allLocal()[0]).catch(() => {}).finally(() => {
    bigRun = null;
  });
}

/** Попросити сусідів забрати наші нові записи. */
export function pokePeer(p) {
  const me = allLocal()[0];
  if (!me) return Promise.resolve();
  // сусід відповідає, чи достукався до нас (reach); ні — віддаємо нове самі, одразу (див. pushTo),
  // і чекаємо в нього на його нове (watchPeer): сам він нам про нього не скаже
  return call(p, me, '/p2p/poke', { node: nodeId(), port })
    .then((r) => {
      if (typeof r?.reach === 'boolean') p.reachesUs = r.reach;
      if (r?.reach !== false) return 0;
      watchPeer(p);
      return pushTo(p);
    })
    .catch(() => {});
}

/* ---------- Чекати на нове в сусіда, який до нас не достукується ---------- */

// Сусід, до якого ми з’єднуємося, а він до нас — ні, не може штовхнути нас, коли в нього нове. Тож ми тримаємо
// до нього запит /p2p/wait: він відповідає, щойно в нього з’являється нове (те саме, після чого він штовхнув би
// сусідів), або за WAIT_MS, якщо нового немає. Отримавши «нове», забираємо його й чекаємо знову. Так повідомлення
// від такого сусіда приходять одразу, а не коли ми самі до нього зазирнемо.
const WAIT_MS = 25 * 1000;
const MAX_WAITERS = 50;
const waiters = new Set();
let stopping = false;

/** Обробник /p2p/wait: true — з’явилося нове, false — ні (минув час чи вузол зупиняється). */
export function waitForNews() {
  if (stopping || waiters.size >= MAX_WAITERS) return Promise.resolve(false);
  return new Promise((resolve) => {
    const w = { resolve, timer: setTimeout(() => { waiters.delete(w); resolve(false); }, WAIT_MS) };
    w.timer.unref();
    waiters.add(w);
  });
}

function wakeWaiters(news) {
  for (const w of waiters) {
    clearTimeout(w.timer);
    w.resolve(news);
  }
  waiters.clear();
}

function watchPeer(p) {
  if (p.watching) return;
  p.watching = true;
  (async () => {
    while (!stopping && p.reachesUs === false && Date.now() - p.seen < PEER_TTL) {
      const me = allLocal()[0];
      if (!me) break;
      try {
        const r = await call(p, me, '/p2p/wait', {});
        p.seen = Date.now(); // відповів — він поруч
        if (r?.news) await syncPeer(p).catch(() => {});
      } catch (e) {
        if (e.status === 404) break; // старіший вузол такого не вміє: лишається обмін раз на 20 секунд
        await new Promise((r) => setTimeout(r, 5000));
      }
    }
  })().finally(() => {
    p.watching = false;
  });
}

/* ---------- Віддати самим ---------- */

// Зазвичай кожен забирає нове в сусіда сам. Але буває, що ми до сусіда з’єднуємося, а він до нас — ні: телефон
// в іншій підмережі, роутер пускає лише в один бік, сусід ще не знайшов нас у мережі чи щойно прокинувся. Тоді
// наші реакції, коментарі й повідомлення лежали б у нас, хоч сусід і «онлайн». Тому, з’єднавшись із сусідом,
// питаємо, що з наших журналів у нього вже є, і віддаємо решту разом із листами для його людей. Він перевіряє
// все так само, як і те, що забрав би сам (pull, exchangeMail): підписи, сертифікати й чи потрібні йому ці журнали.
// Файли (фото, відео) він забирає сам, як і раніше.
const PUSH_JOURNALS = 100;
const PUSH_BYTES = 10 * 1024 * 1024; // за один раз (сусід приймає до 12 МБ); решту — наступного обміну

function pushTo(peer) {
  if (Date.now() - peer.seen >= PEER_TTL) return Promise.resolve(0);
  // уже віддаємо — вдруге те саме не везтимемо
  if (!peer.pushing) peer.pushing = pushNow(peer).finally(() => { peer.pushing = null; });
  return peer.pushing;
}

async function pushNow(peer) {
  let sent = 0;
  for (const me of allLocal()) {
    for (const person of peer.people || []) {
      if (!isPub(person.id)) continue;
      try {
        sent += await pushPerson(peer, me, person);
      } catch {} // старіший вузол не знає /p2p/have чи сусід зник — тоді лише забирає сам, як раніше
    }
  }
  return sent;
}

async function pushPerson(peer, me, person) {
  const list = (await heads(store, person.id)).slice(0, PUSH_JOURNALS);
  let mail = null;
  if (isPub(person.dev)) {
    try {
      mail = JSON.parse(mailFor(person.id, person.dev));
    } catch {}
  }
  const letters = Array.isArray(mail?.items) && mail.items.length > 0;
  if (!list.length && !letters) return 0;
  const have = list.length ? (await call(peer, me, '/p2p/have', { to: person.id, journals: list.map((h) => ({ dev: h.dev, id: h.id })) }))?.have || {} : {};
  const entries = {};
  let size = 0;
  for (const h of list) {
    if (!(Number.isInteger(have[h.dev]) && have[h.dev] < h.seq) || size > PUSH_BYTES / 2) continue;
    const got = (await entriesFor(store, person.id, h.dev, have[h.dev] + 1)) || [];
    if (!got.length) continue;
    entries[h.dev] = got;
    size += Buffer.byteLength(JSON.stringify(got));
  }
  const body = { to: person.id, journals: list.filter((h) => entries[h.dev]), entries, mail: letters ? mail : undefined };
  // листи не влазять — їх сусід забере сам чи віддамо наступного разу
  if (body.mail && Buffer.byteLength(JSON.stringify(body)) > PUSH_BYTES) body.mail = undefined;
  if (!body.journals.length && !body.mail) return 0;
  const r = await call(peer, me, '/p2p/push', body);
  if (body.mail && Array.isArray(r?.acked)) ackMail(person.id, person.dev, r.acked);
  return (Number(r?.entries) || 0) + (Number(r?.messages) || 0);
}

/** До нас звернувся пристрій dev (підписаним запитом) — його вузол до нас достукується. */
export function heardFrom(dev) {
  for (const p of peers.values()) {
    if (!p.people?.some((x) => x.dev === dev)) continue;
    p.heard = Date.now();
    p.reachesUs = true; // тепер штовхатиме нас сам — чекати в нього більше не треба
  }
}

/** Сусід питає, що з його журналів у нас уже є: dev → номер останнього запису (лише журнали, які нам потрібні). */
export function haveOf(journals) {
  const have = {};
  for (const j of Array.isArray(journals) ? journals.slice(0, PUSH_JOURNALS) : []) {
    if (!j || !isPub(j.dev) || !isPub(j.id) || !store.wants(j.id)) continue;
    const local = store.journal(j.dev);
    if (local && local.id !== j.id) continue;
    have[j.dev] = local?.seq || 0;
  }
  return have;
}

/** Хто може віддавати людині to сам: її друг чи її ж інший пристрій (а не будь-хто в мережі). */
export const canPush = (to, from) => to === from || !!q.get('SELECT 1 FROM p2p_friends WHERE id = ? AND friend = ?', to, from);

/** Сусід (особа from) віддає нам те, чого ми в нього не забрали: приймаємо так само, як забране самі. → { entries, messages, acked } */
export async function takePush(b, from) {
  const me = allLocal().find((m) => m.id.pub === b?.to);
  if (!me || !canPush(me.id.pub, from)) return { entries: 0, messages: 0, acked: [] };
  const journals = Array.isArray(b.journals) ? b.journals.slice(0, PUSH_JOURNALS) : [];
  const given = b.entries && typeof b.entries === 'object' ? b.entries : {};
  const res = await pull(store, async (urlPath, body) => {
    if (urlPath === '/p2p/heads') return { journals };
    if (urlPath === '/p2p/entries') {
      const list = Array.isArray(given[body?.dev]) ? given[body.dev] : [];
      return { entries: list.filter((e) => Number.isInteger(e?.seq) && e.seq >= body.from) };
    }
    return null;
  });
  const acked = [];
  const letters = Array.isArray(b.mail?.items) ? b.mail.items : [];
  let mail = 0;
  if (letters.length) {
    let handed = false;
    mail = await exchangeMail(me, async (urlPath, body) => {
      if (urlPath === '/p2p/mail') {
        const r = { items: handed ? [] : letters };
        handed = true;
        return r;
      }
      if (urlPath === '/p2p/mail/ack') acked.push(...(Array.isArray(body?.ids) ? body.ids : []));
      return { items: [] };
    });
  }
  if (res.entries) {
    applyPending();
    fetchSoon(); // фото з нових записів — у сусідів, які поруч (якщо до них достукаємося)
  }
  if (res.entries || mail) changedPeers();
  return { entries: res.entries, messages: mail, acked };
}

async function pokeAll() {
  wakeWaiters(true); // і тим, хто до нас не достукується, але чекає на наше нове
  await Promise.all([...peers.values()].filter((p) => Date.now() - p.seen < PEER_TTL).map(pokePeer));
}

let pokeTimer = null;
function schedulePoke() {
  clearTimeout(pokeTimer);
  pokeTimer = setTimeout(() => pokeAll().catch(() => {}), 500);
}

/** Сусід попросив забрати його нове (або щойно підключився до нас сам). → чи ми до нього достукуємося */
export async function poked(fromNode, base) {
  let peer = peers.get(fromNode);
  // знову питаємо hello: у сусіда могли змінитися люди (наприклад, пристрій щойно приєднали до особи)
  if (base) peer = (await probe(base, 'incoming')) || (peer && Date.now() - peer.seen < PEER_TTL ? peer : null);
  else if (peer && Date.now() - peer.seen >= PEER_TTL) peer = null;
  if (!peer || peer.self) return false;
  peer.seen = Date.now();
  syncPeer(peer).catch(() => {});
  return true;
}

/* ---------- Знайомство ---------- */

/** Запит знайомства: помилку сусіда показати людині зрозуміло, а не «Внутрішня помилка сервера». */
async function pairCall(peer, me, urlPath, body) {
  try {
    return await call(peer, me, urlPath, body);
  } catch (e) {
    if (e.status === 401) fail(502, tr('Пристрій друга не прийняв запит. Перевірте, чи правильні дата й час на обох пристроях'));
    if (e.status >= 400 && e.status < 500) fail(e.status, e.message);
    fail(502, tr('Пристрій друга не відповідає — спробуйте ще раз, коли ви обидва в одній мережі'));
  }
}

/** Наша людина user просить дружби в людини targetId з вузла поруч. */
export async function requestFriend(user, targetId) {
  const peer = peerOf(targetId);
  if (!peer) fail(409, tr('Познайомитися можна, коли ви поруч — в одній мережі'));
  const me = await identity(user.id);
  const person = peer.people.find((x) => x.id === targetId);
  const remote = ensureRemoteUser(targetId, person);
  if (q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', user.id, remote.id)) return { status: 'friends', user_id: remote.id };

  const na = randomHex();
  const profile = { first_name: user.first_name, last_name: user.last_name };
  const r1 = await pairCall(peer, me, '/p2p/pair', { to: targetId, commit: await pairCommit(na), node: nodeId(), port, profile });
  if (!r1 || typeof r1.nb !== 'string') fail(502, tr('Вузол друга відповів незрозуміло'));
  let r2;
  try {
    r2 = await pairCall(peer, me, '/p2p/pair/reveal', { to: targetId, na });
  } catch (e) {
    // Ми й друг попросили одне одного в ту саму мить. Знайомство на пару людей вузол пам’ятає одне, тож наше
    // в нього перезаписала його власна заявка, а та (з кодом) уже є в нас. Обоє хочуть дружити — приймаємо її.
    if (e.status === 404 && q.get('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?', remote.id, user.id)) {
      await acceptRemote(user, remote);
      return { status: 'friends', mutual: true, user_id: remote.id };
    }
    throw e;
  }
  const code = await pairCode(me.id.pub, targetId, na, r1.nb);
  if (r2?.code !== code) fail(502, tr('Коди не збіглися — спробуйте ще раз'));
  tx(() => {
    q.run(`INSERT INTO p2p_pairs(local_id, remote_id, incoming, na, nb, code, node, base, created_at) VALUES (?, ?, 0, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(local_id, remote_id) DO UPDATE SET incoming = 0, na = excluded.na, nb = excluded.nb, code = excluded.code,
        node = excluded.node, base = excluded.base, created_at = excluded.created_at`,
    user.id, remote.id, na, r1.nb, code, peer.node, peer.base, now());
    q.run('INSERT OR IGNORE INTO friend_requests(from_id, to_id, created_at) VALUES (?, ?, ?)', user.id, remote.id, now());
  });
  await record(user.id, 'friend', { id: targetId });
  return { status: 'requested', code, user_id: remote.id };
}

/** Наша людина приймає заявку людини з іншого вузла: тут друзі одразу, а її вузол дізнається з нашого журналу. */
export async function acceptRemote(user, remote) {
  tx(() => {
    const t = now();
    q.run('DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)', remote.id, user.id, user.id, remote.id);
    q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', user.id, remote.id, t);
    q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', remote.id, user.id, t);
  });
  await record(user.id, 'friend', { id: remote.p2p_id });
  friendshipChanged();
  noticeRenewed(user.id); // може, це той самий друг, що зареєструвався заново
  pushCounters(user.id);
}

/** Наша людина відповіла на заявку з іншого вузла чи розірвала дружбу: сусіди дізнаються одразу,
 * а журнал нового друга (з усім, що він писав раніше) забираємо, не чекаючи наступного кола. */
export function friendshipChanged() {
  schedulePoke();
  setTimeout(() => syncAll().catch(() => {}), 100);
}

/* ---------- Запуск ---------- */

function startMdns() {
  import('bonjour-service').then(({ Bonjour }) => {
    bonjour = new Bonjour({}, (err) => console.error('P2P: mDNS:', err.message));
    // своє ім'я вузла: на Android os.hostname() — це «localhost», а ім'я комп'ютера вже зайняте самою системою
    const id = nodeId().slice(0, 8);
    bonjour.publish({ name: `Zdybanka ${id}`, type: APP, port, host: `zdybanka-${id}.local`, txt: { node: nodeId(), v: '1' } });
    browsers = [APP, OLD_APP].map((type) => bonjour.find({ type }, (s) => {
      if (s.txt?.node === nodeId()) return;
      // спершу адреса, з якої прийшла відповідь: телефон з Android оголошує себе без адрес
      // (система ховає MAC, і bonjour-service тоді пропускає всі його IP)
      const addrs = [...new Set([s.referer?.address, ...(s.addresses || [])])].filter((a) => /^\d+\.\d+\.\d+\.\d+$/.test(a || ''));
      (async () => {
        for (const a of addrs) if (await probe(`http://${a}:${s.port}`, 'mdns')) return;
      })().catch(() => {});
    }));
  }).catch((e) => console.error(tr('P2P: mDNS недоступний:'), e.message));
}

async function tick() {
  await ensureAll().catch((e) => console.error('P2P:', e));
  try {
    for (const b of browsers) b.update();
  } catch {}
  for (const base of manualList()) {
    if (![...peers.values()].some((p) => p.base === base && Date.now() - p.seen < TICK)) probe(base, 'manual').catch(() => {});
  }
  for (const p of peers.values()) {
    if (Date.now() - p.seen >= PEER_TTL) continue;
    const alive = await probe(p.base, p.via);
    if (!alive) continue;
    // сусід сам до нас давно не звертався — мабуть, не достукується (див. pushTo): тоді його нове забираємо частіше
    const every = Date.now() - (p.heard || 0) > 2 * RESYNC ? TICK / 2 : RESYNC; // тобто щоразу
    if (Date.now() - p.synced > every) syncPeer(p).catch(() => {});
  }
  // файли, які не вдалося докачати, — у будь-кого з сусідів
  if (q.get(`SELECT 1 FROM p2p_need n WHERE tries < 20 AND NOT ${askSql()}`)) {
    for (const p of peers.values()) {
      if (Date.now() - p.seen >= PEER_TTL) continue;
      await fetchBlobs(p, allLocal()[0], SMALL).catch(() => {});
      fetchBig(p);
    }
  }
  // друг, що зареєструвався заново: старий профіль щойно перестав рахуватися «поруч» (див. renewed.js)
  try {
    noticeRenewedAll();
  } catch (e) {
    console.error('P2P:', e);
  }
  // своє, що не встигло піти друзям: відео й музика після стиснення, листи з файлами
  await publishPending().catch((e) => console.error('P2P:', e));
  await sealWaiting().catch((e) => console.error('P2P:', e));
  cleanupMail();
  cleanupLinks();
  const before = listPeers().length;
  for (const [node, p] of peers) if (Date.now() - p.seen > PEER_TTL * 5) peers.delete(node);
  if (before !== listPeers().length) changedPeers();
  hostReport(); // сусід зник за часом
}

/** Адреси цього вузла в мережі — щоб друг міг ввести їх вручну. */
export function myAddresses() {
  const out = [];
  if (!port) return out;
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) if (a.family === 'IPv4' && !a.internal) out.push(`${a.address}:${port}`);
  }
  return out;
}

export function manualList() {
  try {
    return JSON.parse(getSetting('p2p_manual', '[]')).filter((x) => typeof x === 'string');
  } catch {
    return [];
  }
}

export async function addManual(address) {
  const base = normalizeAddress(address);
  if (!base) fail(400, tr('Не схоже на адресу: введіть, наприклад, 192.168.1.20:3000'));
  const peer = await probe(base, 'manual');
  if (!peer) fail(404, tr`За адресою ${base} не відповідає Здибанка`);
  if (peer.self) fail(400, tr('Це адреса цього ж вузла'));
  const list = manualList().filter((x) => x !== base);
  setSetting('p2p_manual', JSON.stringify([base, ...list].slice(0, 20)));
  return peer;
}

export function removeManual(base) {
  setSetting('p2p_manual', JSON.stringify(manualList().filter((x) => x !== base)));
  for (const [node, p] of peers) if (p.base === base && p.via === 'manual') peers.delete(node);
  changedPeers();
}

const FIND_MS = 1500; // скільки чекати відповідей на новий mDNS-запит

/**
 * «Синхронізувати пристрої»: шукати свої пристрої наново (mDNS, додані вручну адреси), забрати в них нове
 * й попросити їх забрати наше — не чекаючи звичайної хвилини. { near — скільки своїх пристроїв поруч, entries }.
 */
export async function syncOwnDevices(myPub) {
  try {
    for (const b of browsers) b.update();
  } catch {}
  await Promise.all(manualList().map((base) => probe(base, 'manual').catch(() => null)));
  await new Promise((ok) => setTimeout(ok, FIND_MS));
  const near = [...peers.values()].filter((p) => !p.self && Date.now() - p.seen < PEER_TTL && p.people.some((x) => x.id === myPub));
  const results = await Promise.all(near.map((p) => syncPeer(p).catch((e) => ({ errors: [e.message] }))));
  await Promise.all(near.map(pokePeer));
  return { near: near.length, entries: results.reduce((n, r) => n + (r?.entries || 0), 0) };
}

export async function syncAll() {
  const list = [...peers.values()].filter((p) => Date.now() - p.seen < PEER_TTL);
  return Promise.all(list.map((p) => syncPeer(p).catch((e) => ({ errors: [e.message] }))));
}

export function startP2P(listenPort) {
  if (!config.p2p || started) return;
  started = true;
  port = listenPort;
  // щойно запустилися — поруч ще нікого не бачили: «онлайн» друзі стануть, коли їхній вузол відгукнеться
  q.run('UPDATE users SET last_seen = MIN(last_seen, ?) WHERE is_remote = 1', now() - NEARBY_WINDOW - 1);
  retryUnknown();
  applyPending();
  events.on('local', schedulePoke);
  ensureAll().then(() => {
    hostReport(); // перший стан: застосунок знає, що вузол готовий і поки вільний
    if (config.p2pDiscovery) startMdns();
    for (const base of manualList()) probe(base, 'manual').catch(() => {});
    resumeLinks(); // прив’язка нового пристрою, перервана перезапуском
    events.emit('ready');
  }).catch((e) => console.error('P2P:', e));
  setInterval(() => tick().catch((e) => console.error('P2P:', e)), TICK).unref();
}

// Лише пристрій, який підписав прощання, зникає з «Поруч». Інші пристрої
// того самого профілю далі визначають його присутність.
export function departed(node, who) {
  const peer = peers.get(node);
  const person = peer?.people.find((p) => p.id === who.id && p.dev === who.dev);
  if (!person) return;
  peer.people = peer.people.filter((p) => p !== person);
  if (!peer.people.length) peers.delete(node);
  leftNearby([person]);
  changedPeers();
}

export function sayGoodbye() {
  const people = allLocal();
  const sends = [];
  for (const peer of peers.values()) {
    if (Date.now() - peer.seen >= PEER_TTL) continue;
    for (const me of people) sends.push(call(peer, me, '/p2p/bye', { node: nodeId() }));
  }
  return Promise.allSettled(sends);
}

export function stopP2P() {
  stopping = true;
  wakeWaiters(false);
  try {
    for (const b of browsers) b.stop();
    bonjour?.unpublishAll();
    bonjour?.destroy();
  } catch {}
}
