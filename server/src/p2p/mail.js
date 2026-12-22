// Пошта між вузлами: особисті повідомлення друзям з інших вузлів і відповіді «доставлено» / «прочитано».
//
// Лист лежить у p2p_mail вузла відправника, поки адресат не забере його сам (POST /p2p/mail, коли вузли поруч).
// Якщо поруч спільний друг, він бере копію (POST /p2p/carry) і віддає адресатові при зустрічі.
// Прочитати лист може лише пристрій адресата: вміст зашифровано для його ключа box (див. core.js).
//
// Відео й аудіо в лист не влазять: файл шифрується окремо (AES-256-GCM, свій ключ, який лежить у зашифрованому
// вмісті листа) і лежить у p2p/<хеш>.enc. Хеш є в підписаному конверті (blobs) — адресат і той, хто везе лист,
// забирають файл за хешем, як фото з журналів. Прочитати його може лише адресат.
//
// Свої пристрої (ноутбук і телефон однієї людини) пересилають одне одному повідомлення листами k = 'sync'
// (див. нижче «Свої пристрої»), тож розмова на кожному з них однакова.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { receiveGroup } from '../groups.js';
import { q, tx } from '../db.js';
import { config, UPLOAD_DIR } from '../config.js';
import { now, fail, str } from '../util.js';
import {
  sealMessage, openMessage, signMail, checkMail, isMailId, randomId, isPub, MAIL_BLOBS,
} from '../../../web/js/p2p/core.js';
import {
  events, identity, localByPub, localMe, isHash, extOf, dropBlob, siblingsOf, userByP2p, ensureRemoteUser, isRemoved, LIVE, IMAGE_EXT, VIDEO_EXT, AUDIO_EXT,
} from './store.js';
import { tr } from '../i18n.js';

/** Найбільше фото, яке шлемо другові з іншого вузла (воно йде всередині листа). */
export const MAIL_PHOTO_MB = 4;
const PHOTO_EXT = IMAGE_EXT;
/** Відео й аудіо, які можна надіслати файлом (стиснені сервером — mp4 і m4a; решта — як є). */
const FILE_EXT = {
  video: [...VIDEO_EXT, 'mkv', 'ogv', 'avi', '3gp', 'wmv', 'mpg', 'mpeg', 'flv', 'ts', 'mts'],
  audio: AUDIO_EXT,
  file: ['bin'],
};
const THUMB_KB = 512;
const BATCH = 100;
const BATCH_BYTES = 6 * 1024 * 1024;
const KEEP_DAYS = 30;
const MB = 1024 * 1024;
const fileLimit = (kind) => (kind === 'file' ? config.maxFileMB : kind === 'video' ? config.maxVideoMB : config.maxAudioMB) * MB;

const inList = (list) => JSON.stringify(list);

/** Друг нашої людини userId з іншого вузла (за ключем особи). */
const remoteFriend = (userId, personId) => q.get(
  'SELECT u.* FROM users u JOIN friends f ON f.friend_id = u.id AND f.user_id = ? WHERE u.p2p_id = ? AND u.is_remote = 1', userId, personId,
);

/** Сертифікати пристроїв особи, для яких можна шифрувати (з ключем box; прибраних особою — ні). */
function devicesOf(personId) {
  return q.all(`SELECT j.cert FROM p2p_journals j WHERE j.id = ? AND ${LIVE}`, personId).map((r) => JSON.parse(r.cert)).filter((c) => c.box);
}

export const canMail = (peerUser) => !!peerUser.p2p_id && devicesOf(peerUser.p2p_id).length > 0;

function keep(env, own) {
  const blobs = Array.isArray(env.blobs) ? env.blobs.map((b) => b.hash) : [];
  q.run('INSERT OR IGNORE INTO p2p_mail(id, k, from_id, to_id, body, own, created_at, blobs) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
    env.id, env.k, env.from, env.to, JSON.stringify(env), own ? 1 : 0, now(), inList(blobs));
}

// Після перезапуску або появи ключів повторюємо спробу під час наступного обміну.
let sealingGroups = false;
async function flushGroupMail() {
  if (!config.p2p || sealingGroups) return;
  sealingGroups = true;
  try {
    for (const table of ['chat_outbox', 'playlist_outbox']) await sealOutbox(table);
  } catch (e) {
    console.error(tr('P2P: не вдалося зашифрувати лист групи'), e.message);
  } finally {
    sealingGroups = false;
  }
}

async function sealOutbox(table) {
  let offset = 0;
  while (true) {
    const batch = q.all(`SELECT o.*, u.p2p_id FROM ${table} o JOIN users u ON u.id = o.recipient
      JOIN friends f ON f.friend_id = u.id AND f.user_id = o.sender
      WHERE o.id > ? AND u.is_remote = 1 ORDER BY o.id LIMIT 64`, offset);
    if (!batch.length) break;
    for (const row of batch) {
      offset = row.id;
      const devices = devicesOf(row.p2p_id).filter((c) => !row.device || c.dev === row.device);
      if (!devices.length) continue;
      const me = await identity(row.sender);
      const env = await sealMessage(me, {
        k: 'group', to: row.p2p_id, devices, content: JSON.parse(row.payload),
      });
      const saved = tx(() => {
        if (!remoteFriend(row.sender, row.p2p_id) || devices.some((c) => isRemoved(c.dev, row.p2p_id))) return false;
        if (!q.run(`DELETE FROM ${table} WHERE id = ?`, row.id).changes) return false;
        keep(env, true);
        return true;
      });
      if (saved) events.emit('local', row.sender);
    }
  }
}
events.on('group_outbox', flushGroupMail);

/** Файли листів ids більше не потрібні (адресат їх уже має): прибрати, якщо на них не чекає інший лист. */
function dropMailBlobs(ids) {
  if (!ids.length) return;
  const list = inList(ids);
  const hashes = new Set(q.all("SELECT j.value AS hash FROM p2p_mail m, json_each(m.blobs) j WHERE m.id IN (SELECT value FROM json_each(?))", list).map((r) => r.hash));
  if (!hashes.size) return;
  q.run("UPDATE p2p_mail SET blobs = '[]' WHERE id IN (SELECT value FROM json_each(?))", list);
  for (const h of hashes) {
    if (q.get('SELECT 1 FROM p2p_mail m, json_each(m.blobs) j WHERE j.value = ?', h) || q.get('SELECT 1 FROM p2p_secrets WHERE hash = ?', h)) continue;
    dropBlob(h);
  }
}

/* ---------- Файли листів ---------- */

const fileAad = (mailId) => Buffer.from(`ft-file|${mailId}`);

/**
 * Зашифрувати файл для листа mailId: iv (12) ‖ шифротекст ‖ тег (16) — так само, як AES-GCM у WebCrypto.
 * Кладе результат у p2p/<sha256>.enc. Повертає { hash, size, key }.
 */
async function encryptFile(rel, mailId) {
  const key = crypto.randomBytes(32);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(fileAad(mailId));
  const h = crypto.createHash('sha256');
  const tmp = path.join(UPLOAD_DIR, 'p2p', `${crypto.randomUUID()}.tmp`);
  let size = 0;
  const put = (buf) => {
    h.update(buf);
    size += buf.length;
    return buf;
  };
  try {
    await pipeline(fs.createReadStream(path.join(UPLOAD_DIR, rel)), cipher, async function* (src) {
      yield put(iv);
      for await (const chunk of src) yield put(chunk);
      yield put(cipher.getAuthTag());
    }, fs.createWriteStream(tmp));
  } catch (e) {
    fs.rmSync(tmp, { force: true });
    throw e;
  }
  const hash = h.digest('hex');
  const file = `p2p/${hash}.enc`;
  fs.renameSync(tmp, path.join(UPLOAD_DIR, file));
  q.run('INSERT OR REPLACE INTO p2p_blobs(hash, file, size) VALUES (?, ?, ?)', hash, file, size);
  return { hash, size, key: key.toString('base64url') };
}

/** Розшифрувати файл листа в dest (шлях від uploads). Зіпсований чи чужий файл — виняток. */
async function decryptFile(src, dest, key, mailId) {
  const size = fs.statSync(src).size;
  if (size <= 28) throw new Error(tr('порожній файл'));
  const fd = fs.openSync(src, 'r');
  const iv = Buffer.alloc(12);
  const tag = Buffer.alloc(16);
  try {
    fs.readSync(fd, iv, 0, 12, 0);
    fs.readSync(fd, tag, 0, 16, size - 16);
  } finally {
    fs.closeSync(fd);
  }
  const d = crypto.createDecipheriv('aes-256-gcm', Buffer.from(key, 'base64url'), iv);
  d.setAAD(fileAad(mailId));
  d.setAuthTag(tag);
  const out = path.join(UPLOAD_DIR, dest);
  try {
    await pipeline(fs.createReadStream(src, { start: 12, end: size - 17 }), d, fs.createWriteStream(`${out}.part`));
    fs.renameSync(`${out}.part`, out);
  } catch (e) {
    fs.rmSync(`${out}.part`, { force: true });
    throw e;
  }
}

/** Файл із нашого повідомлення: завантажений прямо в розмову чи відео / трек із бібліотеки. */
export function attachmentOf(m) {
  if (m.media) {
    return { rel: m.media, kind: m.media_kind, name: m.media_name, duration: m.media_duration, thumb: m.media_thumb, status: m.media_status };
  }
  if (m.video_id) {
    const v = q.get('SELECT * FROM videos WHERE id = ?', m.video_id);
    return v && { rel: v.file, kind: 'video', name: v.title, duration: v.duration, thumb: v.thumb, status: v.status };
  }
  if (m.audio_id) {
    const a = q.get('SELECT * FROM audios WHERE id = ?', m.audio_id);
    return a && { rel: a.file, kind: 'audio', name: [a.artist, a.title].filter(Boolean).join(' — '), duration: a.duration, status: a.status };
  }
  return null;
}

/** Чи можна вже надіслати файл з повідомлення (null — можна; рядок — чому ні). */
export function attachmentProblem(m) {
  const att = attachmentOf(m);
  if (!att) return m.video_id || m.audio_id ? tr('Цей файл уже видалено') : null;
  if (att.status === 'fetch') return tr('Цей файл ще не завантажився з пристрою друга');
  if (!FILE_EXT[att.kind]?.includes(extOf(att.rel))) return tr('Такий формат другові з іншого пристрою не надіслати');
  return null;
}

/** Невелика обкладинка відео — всередині листа. */
function inlineThumb(rel) {
  const ext = extOf(rel);
  if (!rel || !PHOTO_EXT.includes(ext)) return undefined;
  try {
    const buf = fs.readFileSync(path.join(UPLOAD_DIR, rel));
    return buf.length <= THUMB_KB * 1024 ? { ext, data: buf.toString('base64url') } : undefined;
  } catch {
    return undefined;
  }
}

/** Сповістити messages.js: нове вхідне (msg_new), змінився стан своїх (msg_changed), друг прочитав (msg_read). */
const changed = (ids) => ids.length && events.emit('msg_changed', ids);

/* ---------- Відправити ---------- */

export const photoExt = (file) => path.extname(file || '').slice(1).toLowerCase().replace('jpeg', 'jpg');
export const mailPhotoOk = (file) => PHOTO_EXT.includes(photoExt(file));

/**
 * Запечатати наше повідомлення m (рядок messages другові з іншого вузла) у лист: текст, фото всередині,
 * відео чи аудіо — окремим зашифрованим файлом. Рядок отримує gid = id листа.
 */
export async function sendMessage(m) {
  const peer = q.get('SELECT * FROM users WHERE id = ?', m.to_id);
  if (!peer?.p2p_id) fail(400, tr('Це не друг з іншого вузла'));
  const devices = devicesOf(peer.p2p_id);
  if (!devices.length) fail(409, tr('Ще немає ключів друга — зачекайте, поки ваші пристрої побачать одне одного'));
  const problem = attachmentProblem(m);
  if (problem) fail(400, problem);
  const me = await identity(m.from_id);
  const id = randomId();
  const content = { text: m.text, reply: m.reply_gid || undefined };
  if (m.photo) content.photo = { ext: photoExt(m.photo), data: fs.readFileSync(path.join(UPLOAD_DIR, m.photo)).toString('base64url') };
  let blobs;
  const att = attachmentOf(m);
  if (att) {
    const enc = await encryptFile(att.rel, id);
    content.file = {
      kind: att.kind, name: att.name || '', ext: extOf(att.rel), size: fs.statSync(path.join(UPLOAD_DIR, att.rel)).size,
      duration: att.duration || 0, hash: enc.hash, key: enc.key, thumb: att.kind === 'video' ? inlineThumb(att.thumb) : undefined,
    };
    blobs = [{ hash: enc.hash, size: enc.size }];
  }
  let env;
  try {
    env = await sealMessage(me, { id, to: peer.p2p_id, devices, content, blobs, k: att?.kind === 'file' ? 'offer' : 'msg' });
  } catch (e) {
    if (blobs) dropBlob(blobs[0].hash);
    throw e;
  }
  const saved = tx(() => {
    if (!q.run('UPDATE messages SET gid = ? WHERE id = ? AND gid IS NULL', env.id, m.id).changes) return false;
    keep(env, true);
    return true;
  });
  if (!saved && blobs) dropBlob(blobs[0].hash); // повідомлення тим часом видалили чи вже надіслали
  if (saved) {
    events.emit('local', m.from_id);
    queueSync(m.from_id, m.id); // і своїм іншим пристроям
  }
  return saved;
}

/**
 * Наші повідомлення друзям з інших вузлів, які ще не стали листами: файл стискався, сервер перезапустили,
 * ключів друга ще не було. Що надіслати не можна — 'failed'.
 */
let sealing = Promise.resolve();
export function sealWaiting() {
  sealing = sealing.then(async () => {
    const rows = q.all(`SELECT m.* FROM messages m JOIN users t ON t.id = m.to_id AND t.is_remote = 1
      WHERE m.gid IS NULL AND m.p2p_state = 'wait' ORDER BY m.id LIMIT 50`);
    const failed = [];
    for (const m of rows) {
      if (attachmentOf(m)?.status === 'queued') continue; // ще стискається
      try {
        await sendMessage(m);
      } catch (e) {
        if (e.status === 409) continue; // ключі друга прийдуть, коли пристрої побачать одне одного
        console.error(tr('P2P: повідомлення не надіслано:'), e.message);
        q.run("UPDATE messages SET p2p_state = 'failed' WHERE id = ?", m.id);
        failed.push(m.id);
      }
    }
    changed(failed);
  }).catch((e) => console.error('P2P:', e));
  return sealing;
}

/** «Доставлено» / «прочитано» для листів ids від друга personId. */
export async function sendReceipt(userId, personId, k, ids) {
  if (!ids.length) return;
  const me = await identity(userId);
  for (let i = 0; i < ids.length; i += 1000) keep(await signMail(me, { k, to: personId, ids: ids.slice(i, i + 1000) }), true);
  events.emit('local', userId);
}

/* ---------- Віддати (запити від інших вузлів) ---------- */

/** Пачка листів (сирий JSON) і чи є ще. */
function pack(rows) {
  const items = [];
  let size = 0;
  for (const r of rows.slice(0, BATCH)) {
    if (items.length && size + r.body.length > BATCH_BYTES) break;
    items.push(r);
    size += r.body.length;
  }
  return { items, more: items.length < rows.length };
}
const toJson = ({ items, more }) => `{"items":[${items.map((r) => r.body).join(',')}],"more":${more}}`;

/**
 * Листи для пристрою dev особи reader: свої й ті, що ми везем. Повідомлення — лише ті, які зашифровано й для цього
 * пристрою (решту забере інший пристрій особи й перешле сам); листи між своїми пристроями — кожному окремо.
 */
export function mailFor(reader, dev) {
  return toJson(pack(q.all(`SELECT id, body FROM p2p_mail m WHERE to_id = ?1 AND done_at = 0 AND (
      (k = 'sync' AND EXISTS (SELECT 1 FROM p2p_mail_devs d WHERE d.mail_id = m.id AND d.dev = ?2 AND d.acked = 0))
      OR (k IN ('msg','group','offer') AND json_extract(body, '$.keys."' || ?2 || '"') IS NOT NULL)
      OR k NOT IN ('sync', 'msg', 'group', 'offer'))
    ORDER BY created_at, rowid LIMIT ?3`, reader, dev, BATCH + 1)));
}

/** Пристрій dev особи reader забрав листи ids: більше їх не віддаємо; свої повідомлення — доставлено. */
export function ackMail(reader, dev, ids) {
  const list = (Array.isArray(ids) ? ids : []).filter(isMailId).slice(0, 1000);
  if (!list.length) return 0;
  const done = tx(() => {
    // лист своїм пристроям: забрав саме цей; конверт більше не потрібен, коли забрали всі
    q.run(`UPDATE p2p_mail_devs SET acked = 1 WHERE dev = ? AND mail_id IN (SELECT id FROM p2p_mail WHERE to_id = ? AND k = 'sync'
      AND id IN (SELECT value FROM json_each(?)))`, dev, reader, inList(list));
    q.run(`UPDATE p2p_mail SET done_at = ?, body = '' WHERE to_id = ? AND k = 'sync' AND done_at = 0 AND id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM p2p_mail_devs d WHERE d.mail_id = p2p_mail.id AND d.acked = 0)`, now(), reader, inList(list));
    const own = q.all("SELECT id FROM p2p_mail WHERE to_id = ? AND own = 1 AND k IN ('msg','offer') AND done_at = 0 AND id IN (SELECT value FROM json_each(?))", reader, inList(list)).map((r) => r.id);
    q.run("UPDATE p2p_mail SET done_at = ?, body = '' WHERE to_id = ? AND k != 'sync' AND done_at = 0 AND id IN (SELECT value FROM json_each(?))", now(), reader, inList(list));
    return markState(own, 'done');
  });
  changed(done);
  return list.length;
}

/** Свої листи, які спільний друг carrier може передати: обидві сторони назвали його другом. */
export function carryFor(carrier) {
  const rows = q.all(`SELECT m.id, m.k, m.body FROM p2p_mail m
    WHERE m.own = 1 AND m.done_at = 0 AND m.to_id != ?1 AND m.k NOT IN ('sync','offer')
      AND EXISTS (SELECT 1 FROM p2p_friends f WHERE f.id = m.from_id AND f.friend = ?1)
      AND EXISTS (SELECT 1 FROM p2p_friends f WHERE f.id = m.to_id AND f.friend = ?1)
      AND NOT EXISTS (SELECT 1 FROM p2p_carriers c WHERE c.mail_id = m.id AND c.carrier = ?1)
    ORDER BY m.created_at, m.rowid LIMIT ?2`, carrier, BATCH + 1);
  const res = pack(rows);
  const moved = tx(() => {
    for (const r of res.items) q.run('INSERT OR IGNORE INTO p2p_carriers(mail_id, carrier) VALUES (?, ?)', r.id, carrier);
    return markState(res.items.filter((r) => r.k === 'msg').map((r) => r.id), 'carry');
  });
  changed(moved);
  return toJson(res);
}

/** Стан своїх повідомлень: wait → carry → done (назад не йде). Повертає id змінених рядків messages. */
function markState(gids, state) {
  if (!gids.length) return [];
  const from = state === 'done' ? "('wait', 'carry')" : "('wait')";
  const rows = q.all(`SELECT id FROM messages WHERE p2p_state IN ${from} AND gid IN (SELECT value FROM json_each(?))`, inList(gids));
  if (rows.length) q.run(`UPDATE messages SET p2p_state = ? WHERE id IN (SELECT value FROM json_each(?))`, state, inList(rows.map((r) => r.id)));
  return rows.map((r) => r.id);
}

/* ---------- Забрати (ми питаємо сусіда) ---------- */

const receipts = new Map(); // `${userId}|${personId}` → Set(id листа)

function queueReceipt(userId, personId, mailId) {
  const key = `${userId}|${personId}`;
  if (!receipts.has(key)) receipts.set(key, new Set());
  receipts.get(key).add(mailId);
}

/** Картинка, вкладена в лист ({ ext, data }), → файл у messages/. */
function writeInline(p, maxBytes) {
  if (!p || !PHOTO_EXT.includes(p.ext) || typeof p.data !== 'string') return null;
  const buf = Buffer.from(p.data, 'base64url');
  if (!buf.length || buf.length > maxBytes) return null;
  const rel = `messages/${crypto.randomUUID()}.${p.ext}`;
  fs.writeFileSync(path.join(UPLOAD_DIR, rel), buf);
  return rel;
}

/** Опис файлу з листа: що й куди класти, чим розшифрувати. null — не такий файл. */
function fileOf(c, env) {
  const f = c.file;
  if (!f || typeof f !== 'object' || !Object.hasOwn(FILE_EXT, f.kind) || !FILE_EXT[f.kind].includes(f.ext) || !isHash(f.hash)) return null;
  if ((f.kind === 'file') !== (env.k === 'offer')) return null;
  const blob = Array.isArray(env.blobs) && env.blobs.find((b) => b.hash === f.hash);
  if (f.kind === 'file' && (!blob || !Number.isSafeInteger(f.size) || f.size <= 0 || blob.size !== f.size + 28 || f.size > config.maxFileMB * MB)) return null;
  if (!blob || blob.size > fileLimit(f.kind) + 64 || typeof f.key !== 'string' || Buffer.from(f.key, 'base64url').length !== 32) return null;
  return {
    kind: f.kind, ext: f.ext, hash: f.hash, key: f.key, encSize: blob.size, size: Math.max(0, Math.min(blob.size, Number(f.size) || 0)),
    name: str(f.name, 200) || (f.kind === 'video' ? tr('Відео') : tr('Аудіо')), duration: Math.max(0, Math.min(1e6, Number(f.duration) || 0)),
  };
}

/**
 * Лист для нашої людини me. 'ok' / 'drop' — обидва можна підтвердити; 'skip' — не для цього пристрою
 * (його забере інший пристрій людини), не підтверджуємо; виняток — спробуємо ще.
 */
async function receive(me, env) {
  if (!(await checkMail(env)) || env.to !== me.id.pub) return 'drop';
  if (isRemoved(env.dev, env.from)) return 'drop'; // від пристрою, який його власник прибрав
  if (env.k === 'sync') return receiveSync(me, env);
  if (['msg', 'group', 'offer'].includes(env.k) && !env.keys?.[me.dev.pub]) return 'skip';
  const sender = remoteFriend(me.userId, env.from);
  if (!sender) return 'drop'; // лише від друзів
  if (env.k === 'group') {
    const data = await openMessage(env, me.dev.pub, me.box.key);
    if (!data || !remoteFriend(me.userId, env.from) || isRemoved(env.dev, env.from)) return 'drop';
    if (data.playlist) events.emit('playlist_mail', { uid: me.userId, sender: sender.id, device: env.dev, data: data.playlist });
    else receiveGroup(me.userId, sender, env.dev, data);
    queueReceipt(me.userId, env.from, env.id);
    return 'ok';
  }
  if (env.k === 'accepted' || env.k === 'declined') {
    const gid = env.ids?.[0];
    if (!isMailId(gid)) return 'drop';
    const m = q.get(`SELECT id FROM messages WHERE gid = ? AND from_id = ? AND to_id = ?
      AND media_kind = 'file' AND file_state = 'offered'`, gid, me.userId, sender.id);
    if (m) {
      q.run('UPDATE messages SET file_state = ? WHERE id = ?', env.k, m.id);
      if (env.k === 'declined') dropMailBlobs([gid]);
      changed([m.id]);
    }
    return 'ok';
  }
  if (env.k === 'msg' || env.k === 'offer') {
    if (!q.get('SELECT 1 FROM messages WHERE gid = ?', env.id)) {
      const c = await openMessage(env, me.dev.pub, me.box.key);
      if (!c || typeof c !== 'object' || !remoteFriend(me.userId, env.from) || isRemoved(env.dev, env.from)) return 'drop';
      if (q.get('SELECT 1 FROM messages WHERE gid = ?', env.id)) return 'ok';
      const text = typeof c.text === 'string' ? c.text.slice(0, 20000) : '';
      const file = fileOf(c, env);
      if (env.k === 'offer' && !file) {
        await sendReceipt(me.userId, env.from, 'declined', [env.id]);
        return 'drop';
      }
      const photo = env.k === 'offer' ? null : writeInline(c.photo, MAIL_PHOTO_MB * MB);
      if (!text && !photo && !file) return 'drop';
      const at = Math.min(now(), Math.max(0, Math.round(env.at / 1000)));
      const id = tx(() => {
        if (!file) {
          return q.run('INSERT INTO messages(from_id, to_id, text, photo, created_at, gid) VALUES (?, ?, ?, ?, ?, ?)', sender.id, me.userId, text, photo, at, env.id).id;
        }
        // файл заберемо окремо за хешем; поки його немає — 'fetch'
        const dest = file.kind === 'file' ? `.private/${crypto.randomUUID()}.bin` : `messages/${crypto.randomUUID()}.${file.ext}`;
        const thumb = file.kind === 'video' ? writeInline(c.file.thumb, THUMB_KB * 1024) : null;
        const mid = q.run(`INSERT INTO messages(from_id, to_id, text, photo, media, media_kind, media_name, media_thumb, media_duration, media_status, media_size,
          created_at, gid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'fetch', ?, ?, ?)`,
        sender.id, me.userId, text, photo, dest, file.kind, file.name, thumb, file.duration, file.size, at, env.id).id;
        q.run('INSERT INTO p2p_secrets(hash, key, dest, message_id, mail_id, sender, user_id) VALUES (?, ?, ?, ?, ?, ?, ?)',
          file.hash, file.key, dest, mid, env.id, env.from, me.userId);
        if (file.kind === 'file') {
          q.run("UPDATE messages SET file_state = 'offered', media_status = 'offered' WHERE id = ?", mid);
          return mid;
        }
        q.run('INSERT INTO p2p_need(hash, file, size) VALUES (?, ?, ?) ON CONFLICT(hash) DO UPDATE SET size = excluded.size',
          file.hash, `p2p/${file.hash}.enc`, file.encSize);
        return mid;
      });
      if (isMailId(c.reply)) q.run('UPDATE messages SET reply_gid = ? WHERE id = ?', c.reply, id);
      events.emit('msg_new', id);
      if (!file) queueSync(me.userId, id); // з файлом — своїм пристроям, коли файл буде тут
      // файл уже тут (наприклад, ми його й везли)
      if (file && file.kind !== 'file' && fs.existsSync(path.join(UPLOAD_DIR, `p2p/${file.hash}.enc`))) openFile(file.hash).catch(logOpen);
    }
    // «доставлено» — навіть якщо вже мали (відповідь могла загубитися); з файлом — коли файл уже тут
    if (!q.get('SELECT 1 FROM p2p_secrets WHERE mail_id = ?', env.id)) queueReceipt(me.userId, env.from, env.id);
    return 'ok';
  }
  if (env.k === 'recv' || env.k === 'read') {
    const res = ownReceipt(me.userId, env.k, env.ids, sender);
    // своїм іншим пристроям — теж: друг відповів лише одному з них
    if (res.length) sendSync(me.userId, [{ k: env.k, ids: q.all('SELECT gid FROM messages WHERE id IN (SELECT value FROM json_each(?))', inList(res)).map((r) => r.gid) }]).catch(logSync);
    return 'ok';
  }
  return 'drop';
}

/**
 * Друг отримав (recv) чи прочитав (read) наші листи ids. sender — він (рядок users); без нього — це переслав
 * свій інший пристрій. Повертає id змінених рядків messages.
 */
function ownReceipt(userId, k, ids, sender) {
  const list = inList(ids);
  const res = tx(() => {
    const to = sender ? ' AND to_id = ?' : '';
    const args = sender ? [sender.p2p_id] : [];
    // свої листи, про які друг уже відповів, більше нікому не віддаємо
    q.run(`UPDATE p2p_mail SET done_at = ?, body = '' WHERE own = 1 AND k IN ('msg','group') AND done_at = 0${to} AND id IN (SELECT value FROM json_each(?))`, now(), ...args, list);
    // файли — лише після «доставлено»: його надсилають, коли файл уже на місці («прочитано» буває й раніше)
    if (k === 'recv') dropMailBlobs(q.all(`SELECT id FROM p2p_mail WHERE own = 1 AND k IN ('msg','offer')${to} AND id IN (SELECT value FROM json_each(?))`, ...args, list).map((r) => r.id));
    const peer = sender ? ' AND to_id = ?' : '';
    const upd = q.all(`SELECT id FROM messages WHERE from_id = ?${peer} AND gid IN (SELECT value FROM json_each(?))
      AND (p2p_state != 'done'${k === 'read' ? ' OR is_read = 0' : ''})`, userId, ...(sender ? [sender.id] : []), list).map((r) => r.id);
    if (upd.length) {
      q.run(`UPDATE messages SET p2p_state = 'done'${k === 'read' ? ', is_read = 1' : ''} WHERE id IN (SELECT value FROM json_each(?))`, inList(upd));
    }
    return upd;
  });
  changed(res);
  if (k === 'read') {
    const rows = q.all('SELECT id, to_id FROM messages WHERE id IN (SELECT value FROM json_each(?))', inList(res));
    for (const [peerId, messages] of Map.groupBy(rows, (row) => row.to_id)) {
      events.emit('msg_read', { userId, peerId, ids: messages.map((m) => m.id) });
    }
  }
  return res;
}

/** Чужий лист, який нам дав спільний друг: адресат тут — віддаємо одразу, інакше везем далі. */
async function take(me, env) {
  if (env?.k === 'sync' || env?.k === 'offer' || !(await checkMail(env)) || q.get('SELECT 1 FROM p2p_mail WHERE id = ?', env.id) || isRemoved(env.dev, env.from)) return;
  const local = localByPub(env.to);
  if (local) {
    await receive(local, env).catch(() => {});
    return;
  }
  const named = (who) => q.get('SELECT 1 FROM p2p_friends WHERE id = ? AND friend = ?', who, me.id.pub);
  if (!named(env.to) || !named(env.from)) return;
  tx(() => {
    keep(env, false);
    // файли листа теж везем: заберемо в того, хто дав лист (чи в іншого сусіда, в кого вони є)
    for (const b of Array.isArray(env.blobs) ? env.blobs : []) {
      q.run('INSERT OR IGNORE INTO p2p_need(hash, file, size) VALUES (?, ?, ?)', b.hash, `p2p/${b.hash}.enc`, b.size);
    }
    // адресат уже отримав ці листи — їхні копії, які ми везем йому, більше не потрібні
    if (env.k === 'recv' || env.k === 'read') {
      const list = inList(env.ids);
      q.run("UPDATE p2p_mail SET done_at = ?, body = '' WHERE own = 0 AND done_at = 0 AND to_id = ? AND id IN (SELECT value FROM json_each(?))", now(), env.from, list);
      if (env.k === 'recv') dropMailBlobs(q.all('SELECT id FROM p2p_mail WHERE own = 0 AND to_id = ? AND id IN (SELECT value FROM json_each(?))', env.from, list).map((r) => r.id));
    }
  });
}

/* ---------- Файл листа докачано ---------- */

const logOpen = (e) => console.error(tr('P2P: файл листа не відкрито:'), e.message);
const opening = new Set();

/** Розшифрувати файл листа для нашої людини, показати його в розмові й відповісти «доставлено». */
async function openFile(hash) {
  const s = q.get('SELECT * FROM p2p_secrets WHERE hash = ?', hash);
  if (!s || opening.has(hash)) return;
  if (q.val('SELECT media_status FROM messages WHERE id = ?', s.message_id) !== 'fetch') return;
  opening.add(hash);
  try {
    const src = path.join(UPLOAD_DIR, `p2p/${hash}.enc`);
    let ok = true;
    try {
      await decryptFile(src, s.dest, s.key, s.mail_id);
    } catch (e) {
      ok = false;
      console.error(tr('P2P: файл листа не розшифровано:'), e.message);
    }
    if (!q.get('SELECT 1 FROM p2p_secrets WHERE hash = ? AND message_id = ?', hash, s.message_id)) {
      if (ok) fs.rmSync(path.join(UPLOAD_DIR, s.dest), { force: true });
      return;
    }
    tx(() => {
      if (ok) q.run("UPDATE messages SET media_status = 'ready', media_size = ? WHERE id = ?", fs.statSync(path.join(UPLOAD_DIR, s.dest)).size, s.message_id);
      else q.run("UPDATE messages SET media_status = 'failed' WHERE id = ?", s.message_id);
      q.run('DELETE FROM p2p_secrets WHERE hash = ?', hash);
      // шифрована копія потрібна, лише якщо ми її ще комусь везем
      if (!q.get('SELECT 1 FROM p2p_mail m, json_each(m.blobs) j WHERE j.value = ?', hash)) dropBlob(hash);
    });
    events.emit('msg_media', s.message_id);
    if (s.sync) {
      // файл від свого іншого пристрою: коли з того листа нічого більше не чекаємо — кажемо «отримав»
      if (!q.get('SELECT 1 FROM p2p_secrets WHERE mail_id = ? AND sync = 1', s.mail_id)) await sendSync(s.user_id, [{ k: 'got', ids: [s.mail_id] }]);
    } else {
      await sendReceipt(s.user_id, s.sender, 'recv', [s.mail_id]);
      queueSync(s.user_id, s.message_id); // тепер, з файлом, — і своїм іншим пристроям
    }
  } finally {
    opening.delete(hash);
  }
}

export function acceptFile(m, secret) {
  const rel = `p2p/${secret.hash}.enc`;
  q.run("UPDATE messages SET media_status = 'fetch' WHERE id = ?", m.id);
  if (fs.existsSync(path.join(UPLOAD_DIR, rel))) {
    setImmediate(() => openFile(secret.hash).catch(logOpen));
  } else {
    q.run(`INSERT INTO p2p_need(hash, file, size, want_at) VALUES (?, ?, ?, ?)
      ON CONFLICT(hash) DO UPDATE SET tries = 0, want_at = excluded.want_at`, secret.hash, rel, m.media_size + 28, now());
  }
}

events.on('blob', ({ hash, file }) => {
  if (file.endsWith('.enc')) openFile(hash).catch(logOpen);
});

async function flushReceipts() {
  const list = [...receipts];
  receipts.clear();
  for (const [key, ids] of list) {
    const [userId, personId] = key.split('|');
    await sendReceipt(Number(userId), personId, 'recv', [...ids]);
  }
}

/**
 * Обмін поштою з сусідом від імені нашої людини me. call(path, body) — підписаний запит до сусіда.
 * Забираємо листи для me, підтверджуємо їх, беремо листи, які можемо передати. Повертає кількість нових листів.
 */
export async function exchangeMail(me, call) {
  flushGroupMail();
  let got = 0;
  try {
    for (let round = 0; round < 50; round++) {
      const r = await call('/p2p/mail', {});
      const items = Array.isArray(r?.items) ? r.items : [];
      const ids = [];
      for (const env of items) {
        if (!env || !isMailId(env.id)) continue;
        try {
          const before = q.val('SELECT COUNT(*) FROM messages WHERE gid = ?', env.id);
          if ((await receive(me, env)) === 'skip') continue;
          if (env.k === 'msg' && !before && q.val('SELECT COUNT(*) FROM messages WHERE gid = ?', env.id)) got++;
          ids.push(env.id);
        } catch (e) {
          console.error(tr('P2P: лист не прийнято:'), e.message);
        }
      }
      if (ids.length) await call('/p2p/mail/ack', { ids });
      if (!r?.more || !ids.length) break;
    }
    const c = await call('/p2p/carry', {});
    for (const env of Array.isArray(c?.items) ? c.items : []) await take(me, env).catch(() => {});
  } finally {
    await flushReceipts();
  }
  return got;
}

/* ---------- Свої пристрої ---------- */

// Повідомлення з друзями з інших вузлів пристрій пересилає своїм іншим пристроям листом k = 'sync' (from = to —
// особа, вміст — { items } для їхніх ключів box). Пересилає лише той пристрій, що сам надіслав чи отримав
// повідомлення від друга, тож копії не ходять по колу. Види items:
//   { k: 'msg', id, peer, out, at, text, photo?, file?, state?, read } — повідомлення (id — id листа, тобто gid);
//   { k: 'recv' | 'read', ids } — друг отримав / прочитав наші; 'read' — ще й ми прочитали вхідні на іншому пристрої;
//   { k: 'got', ids } — файли з цих листів sync уже тут: їхні копії можна прибрати;
//   { k: 'tg', u, added, sub, t } — Telegram-канал людини і чи вона на нього підписана (channels.js);
//   { k: 'tg?' } — «надішли, які в тебе канали» (пристрій щойно оновився).
// Файл повідомлення шифрується для своїх пристроїв заново (додаткові дані — ft-file|<id листа sync>).
const SYNC_ITEMS = 50;
const SYNC_BYTES = 2.5 * MB; // вміст листа до шифрування (base64 двічі — і він ще влазить у 8 МБ)
const STATES = ['wait', 'carry', 'done', 'failed'];
const logSync = (e) => console.error(tr('P2P: свої пристрої не отримали повідомлення:'), e.message);

/** Запечатати пачку для своїх пристроїв targets і покласти її в p2p_mail: кожен із них забере її сам. */
async function sealSync(me, batch, targets) {
  let env;
  try {
    env = await sealMessage(me, {
      id: batch.id, to: me.id.pub, devices: targets, content: { items: batch.items }, blobs: batch.blobs.length ? batch.blobs : undefined, k: 'sync',
    });
  } catch (e) {
    for (const b of batch.blobs) dropBlob(b.hash);
    throw e;
  }
  tx(() => {
    keep(env, true);
    // Для позиції з чергою достатньо останнього листа. Старі великі черги
    // інакше накопичувалися б кожні 15 секунд, доки телефон без зв’язку.
    const item = batch.items.length === 1 && batch.items[0];
    if (item?.k === 'music' && item.position != null && !batch.blobs.length) {
      q.run(`DELETE FROM p2p_mail WHERE id = (SELECT mail_id FROM music_resume_mail WHERE user_id = ?)
        AND k = 'sync' AND own = 1`, me.userId);
      q.run('INSERT OR REPLACE INTO music_resume_mail VALUES (?, ?)', me.userId, env.id);
    }
    for (const dev of Object.keys(env.keys)) {
      q.run('INSERT OR IGNORE INTO p2p_mail_devs(mail_id, dev, got) VALUES (?, ?, ?)', env.id, dev, batch.blobs.length ? 0 : 1);
    }
  });
  events.emit('local', me.userId);
}

/** Короткі записи (стан, «отримав») — усім своїм іншим пристроям. */
async function sendSync(userId, items) {
  const me = await identity(userId);
  const targets = siblingsOf(me.id.pub, me.dev.pub);
  if (targets.length && items.length) await sealSync(me, { id: randomId(), items, blobs: [] }, targets);
}

/** Повідомлення m (рядок messages) → запис для своїх пристроїв; файл шифруємо для листа batch.id. */
async function msgItem(userId, m, batch) {
  if (m.media_kind === 'file') return null; // згода стосується лише пристрою, який отримав пропозицію
  const out = m.from_id === userId;
  const other = q.get('SELECT p2p_id, is_remote FROM users WHERE id = ?', out ? m.to_id : m.from_id);
  if (!m.gid || !other?.is_remote || !other.p2p_id) return null;
  const item = {
    k: 'msg', id: m.gid, reply: m.reply_gid || undefined, peer: other.p2p_id, out, at: m.created_at, text: m.text || '', read: !!m.is_read, state: out ? m.p2p_state || 'wait' : undefined,
  };
  if (m.photo) {
    try {
      const buf = fs.readFileSync(path.join(UPLOAD_DIR, m.photo));
      if (buf.length <= MAIL_PHOTO_MB * MB) item.photo = { ext: photoExt(m.photo), data: buf.toString('base64url') };
    } catch {}
  }
  const att = attachmentOf(m);
  if (att && att.status === 'ready' && FILE_EXT[att.kind]?.includes(extOf(att.rel)) && fs.existsSync(path.join(UPLOAD_DIR, att.rel))) {
    const enc = await encryptFile(att.rel, batch.id);
    item.file = {
      kind: att.kind, name: att.name || '', ext: extOf(att.rel), size: fs.statSync(path.join(UPLOAD_DIR, att.rel)).size,
      duration: att.duration || 0, hash: enc.hash, key: enc.key, thumb: att.kind === 'video' ? inlineThumb(att.thumb) : undefined,
    };
    batch.blobs.push({ hash: enc.hash, size: enc.size });
  }
  return item;
}

/** Повідомлення rows — своїм пристроям targets (типово — усім іншим), пачками. */
async function syncMessages(userId, rows, targets) {
  const me = await identity(userId);
  const to = targets || siblingsOf(me.id.pub, me.dev.pub);
  if (!to.length || !rows.length) return;
  let batch = null;
  for (const m of rows) {
    const withFile = !!attachmentOf(m);
    if (batch && (batch.items.length >= SYNC_ITEMS || batch.size >= SYNC_BYTES || (withFile && batch.blobs.length >= MAIL_BLOBS))) {
      await sealSync(me, batch, to);
      batch = null;
    }
    batch ||= { id: randomId(), items: [], blobs: [], size: 0 };
    const item = await msgItem(userId, m, batch);
    if (!item) continue;
    batch.items.push(item);
    batch.size += JSON.stringify(item).length;
  }
  if (batch?.items.length) await sealSync(me, batch, to);
  else for (const b of batch?.blobs || []) dropBlob(b.hash);
}

/** Чергу «переслати своїм» обробляємо по черзі й пачками: файл шифрується не в запиті, що надсилає повідомлення. */
const syncQueue = new Map(); // userId → Set(id повідомлення)
let syncTimer = null;
let syncing = Promise.resolve();

/**
 * Короткі записи для своїх інших пристроїв від інших модулів (канали Telegram) — у тій самій черзі.
 * Проміс виконується, коли лист уже лежить у p2p_mail, і відхиляється, якщо записати його не вдалося.
 */
export function syncOwn(userId, items) {
  if (!config.p2p || !items.length) return Promise.resolve();
  const run = syncing.then(() => sendSync(userId, items));
  syncing = run.catch(logSync); // черга йде далі й після помилки
  return run;
}

export function queueSync(userId, messageId) {
  if (!syncQueue.has(userId)) syncQueue.set(userId, new Set());
  syncQueue.get(userId).add(messageId);
  clearTimeout(syncTimer);
  syncTimer = setTimeout(() => {
    syncing = syncing.then(flushSync).catch(logSync);
  }, 200);
}

async function flushSync() {
  const list = [...syncQueue];
  syncQueue.clear();
  for (const [userId, ids] of list) {
    if (!siblingsOf(localMe(userId)?.id.pub, localMe(userId)?.dev.pub).length) continue;
    const rows = q.all('SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id', inList([...ids]));
    await syncMessages(userId, rows).catch(logSync);
  }
}

/** Ми прочитали вхідні від друзів з інших вузлів (gids) — свої інші пристрої теж позначать їх прочитаними. */
export function syncRead(userId, gids) {
  if (gids.length) sendSync(userId, [{ k: 'read', ids: gids }]).catch(logSync);
}

/** Новий свій пристрій dev (його приєднав цей): віддаємо йому всю переписку з друзями з інших вузлів. */
async function syncHistory(userId, dev) {
  const me = localMe(userId);
  const target = me && siblingsOf(me.id.pub, me.dev.pub).find((c) => c.dev === dev);
  if (!target) return;
  const rows = q.all(`SELECT m.* FROM messages m JOIN users u ON u.id = CASE WHEN m.from_id = ?1 THEN m.to_id ELSE m.from_id END AND u.is_remote = 1
    WHERE (m.from_id = ?1 AND m.del_from = 0 OR m.to_id = ?1 AND m.del_to = 0) AND m.gid IS NOT NULL
      AND (m.media_status IS NULL OR m.media_status != 'fetch') ORDER BY m.id`, userId);
  await syncMessages(userId, rows, [target]);
}

events.on('sibling', ({ userId, dev, by }) => {
  if (localMe(userId)?.dev.pub !== by) return;
  syncing = syncing.then(() => syncHistory(userId, dev)).catch(logSync);
});

/** Лист від свого іншого пристрою. */
async function receiveSync(me, env) {
  if (env.from !== me.id.pub || env.dev === me.dev.pub || !env.keys?.[me.dev.pub]) return 'drop';
  const c = await openMessage(env, me.dev.pub, me.box.key);
  if (!c || !Array.isArray(c.items)) return 'drop';
  const tg = [], music = [], collections = [];
  for (const it of c.items.slice(0, 1000)) {
    if (!it || typeof it !== 'object') continue;
    if (it.k === 'tg' || it.k === 'tg?') tg.push(it);
    else if (it.k === 'collection') collections.push(it);
    else if (it.k === 'music') music.push(it);
    else if (it.k === 'msg') syncedMessage(me, env, it);
    else if ((it.k === 'recv' || it.k === 'read' || it.k === 'got') && Array.isArray(it.ids)) {
      const ids = it.ids.filter(isMailId).slice(0, 1000);
      if (it.k === 'got') gotSync(env.dev, ids);
      else {
        ownReceipt(me.userId, it.k, ids, null);
        if (it.k === 'read') readHere(me.userId, ids);
      }
    }
  }
  if (collections.length) events.emit('own_collections', { userId: me.userId, items: collections });
  if (music.length) events.emit('own_music', { userId: me.userId, items: music });
  if (tg.length) events.emit('own_tg', { userId: me.userId, items: tg });
  // файлів чекати не треба (усе вже було) — одразу «отримав», щоб той пристрій прибрав свої копії
  if (env.blobs?.length && !q.get('SELECT 1 FROM p2p_secrets WHERE mail_id = ? AND sync = 1', env.id)) {
    await sendSync(me.userId, [{ k: 'got', ids: [env.id] }]);
  }
  return 'ok';
}

/** Повідомлення з іншого свого пристрою: таке, якого тут ще немає. */
function syncedMessage(me, env, it) {
  if (!isMailId(it.id) || !isPub(it.peer) || it.peer === me.id.pub || q.get('SELECT 1 FROM messages WHERE gid = ?', it.id)) return;
  const other = userByP2p(it.peer) || ensureRemoteUser(it.peer);
  if (!other.is_remote) return;
  const text = typeof it.text === 'string' ? it.text.slice(0, 20000) : '';
  const photo = writeInline(it.photo, MAIL_PHOTO_MB * MB);
  const file = it.file ? fileOf({ file: it.file }, env) : null;
  if (!text && !photo && !file) return;
  const out = !!it.out;
  const at = Math.min(now(), Math.max(0, Math.round(Number(it.at) || 0)));
  const [from, to] = out ? [me.userId, other.id] : [other.id, me.userId];
  const id = tx(() => {
    const mid = q.run(`INSERT INTO messages(from_id, to_id, text, photo, media, media_kind, media_name, media_thumb, media_duration, media_status, media_size,
      created_at, is_read, p2p_state, gid) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    from, to, text, photo, file ? `messages/${crypto.randomUUID()}.${file.ext}` : null, file?.kind || null, file?.name || '',
    file?.kind === 'video' ? writeInline(it.file.thumb, THUMB_KB * 1024) : null, file?.duration || 0, file ? 'fetch' : 'ready', file?.size || 0,
    at, it.read ? 1 : 0, out ? (STATES.includes(it.state) ? it.state : 'wait') : null, it.id).id;
    if (file) {
      q.run('INSERT OR REPLACE INTO p2p_secrets(hash, key, dest, message_id, mail_id, sender, user_id, sync) VALUES (?, ?, ?, ?, ?, ?, ?, 1)',
        file.hash, file.key, q.val('SELECT media FROM messages WHERE id = ?', mid), mid, env.id, '', me.userId);
      q.run('INSERT INTO p2p_need(hash, file, size) VALUES (?, ?, ?) ON CONFLICT(hash) DO UPDATE SET size = excluded.size',
        file.hash, `p2p/${file.hash}.enc`, file.encSize);
    }
    return mid;
  });
  if (isMailId(it.reply)) q.run('UPDATE messages SET reply_gid = ? WHERE id = ?', it.reply, id);
  events.emit(out ? 'msg_out' : 'msg_new', id);
  if (file && fs.existsSync(path.join(UPLOAD_DIR, `p2p/${file.hash}.enc`))) openFile(file.hash).catch(logOpen);
}

/** Вхідні ids прочитали на іншому своєму пристрої. */
function readHere(userId, ids) {
  const rows = q.all('SELECT id, from_id FROM messages WHERE to_id = ? AND is_read = 0 AND gid IN (SELECT value FROM json_each(?))', userId, inList(ids));
  if (!rows.length) return;
  q.run('UPDATE messages SET is_read = 1 WHERE id IN (SELECT value FROM json_each(?))', inList(rows.map((r) => r.id)));
  for (const [peerId, messages] of Map.groupBy(rows, (row) => row.from_id)) {
    events.emit('msg_seen', { userId, peerId, ids: messages.map((m) => m.id) });
  }
}

/** Свій пристрій dev уже має файли з наших листів ids: коли їх мають усі, кому лист, — копії прибираємо. */
function gotSync(dev, ids) {
  if (!ids.length) return;
  tx(() => {
    q.run(`UPDATE p2p_mail_devs SET got = 1 WHERE dev = ? AND mail_id IN (SELECT id FROM p2p_mail WHERE own = 1 AND k = 'sync'
      AND id IN (SELECT value FROM json_each(?)))`, dev, inList(ids));
    dropMailBlobs(q.all(`SELECT id FROM p2p_mail m WHERE own = 1 AND k = 'sync' AND id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM p2p_mail_devs d WHERE d.mail_id = m.id AND d.got = 0)`, inList(ids)).map((r) => r.id));
  });
}

/**
 * Свій пристрій dev прибрано: листи sync на нього більше не чекають. Коли решта своїх пристроїв уже забрала лист,
 * конверт прибираємо, а коли вони вже мають і файли з нього, — і шифровані копії файлів.
 */
export function forgetDevice(dev) {
  const ids = q.all('SELECT mail_id FROM p2p_mail_devs WHERE dev = ?', dev).map((r) => r.mail_id);
  if (!ids.length) return;
  const list = inList(ids);
  tx(() => {
    q.run('DELETE FROM p2p_mail_devs WHERE dev = ?', dev);
    q.run(`UPDATE p2p_mail SET done_at = ?, body = '' WHERE k = 'sync' AND done_at = 0 AND id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM p2p_mail_devs d WHERE d.mail_id = p2p_mail.id AND d.acked = 0)`, now(), list);
    dropMailBlobs(q.all(`SELECT id FROM p2p_mail m WHERE k = 'sync' AND id IN (SELECT value FROM json_each(?))
      AND NOT EXISTS (SELECT 1 FROM p2p_mail_devs d WHERE d.mail_id = m.id AND d.got = 0)`, list).map((r) => r.id));
  });
}

events.on('device_del', ({ dev }) => forgetDevice(dev));

/** Підтверджені й чужі давні листи прибираємо разом з їхніми файлами (свої недоставлені чекають, скільки треба). */
export function cleanupMail() {
  const old = now() - KEEP_DAYS * 86400;
  tx(() => {
    // листи своїм пристроям — теж не вічно: пристрій, якого місяць не було, отримає нове від друзів сам
    const ids = q.all(`SELECT id FROM p2p_mail WHERE (done_at > 0 AND done_at < ?1) OR (own = 0 AND created_at < ?1)
      OR (k = 'sync' AND created_at < ?1)`, old).map((r) => r.id);
    dropMailBlobs(ids);
    if (ids.length) q.run('DELETE FROM p2p_mail WHERE id IN (SELECT value FROM json_each(?))', inList(ids));
    // файли листів, на які вже ніхто не чекає (повідомлення видалили до того, як файл прийшов)
    q.run(`DELETE FROM p2p_need WHERE file LIKE 'p2p/%.enc' AND hash NOT IN (SELECT hash FROM p2p_secrets)
      AND hash NOT IN (SELECT j.value FROM p2p_mail m, json_each(m.blobs) j)`);
  });
}
