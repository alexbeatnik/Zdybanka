// P2P на цьому вузлі: ключі людей, журнали в SQLite (сховище для ядра) і запис власних дій у журнал.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { q, tx, getSetting, setSetting } from '../db.js';
import { config, UPLOAD_DIR } from '../config.js';
import { now, str } from '../util.js';
import { profileCover, PROFILE_FIELDS } from '../models.js';
import { newIdentity, newBoxKeys, makeCert, makeEntry, gidOf, randomHex, isPub, checkCert, checkEntry } from '../../../web/js/p2p/core.js';
import { tr } from '../i18n.js';

/** Події P2P: 'local' — у журнал людини цього вузла дописано запис. */
export const events = new EventEmitter();

/** Випадковий id цього вузла (не людини): за ним вузли впізнають одне одного. */
export function nodeId() {
  let id = getSetting('p2p_node');
  if (!id) {
    id = randomHex(16);
    setSetting('p2p_node', id);
  }
  return id;
}

/* ---------- Черги: записи одного журналу йдуть строго по одному ---------- */

const locks = new Map();
function locked(key, fn) {
  const run = (locks.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  locks.set(key, tail);
  tail.then(() => {
    if (locks.get(key) === tail) locks.delete(key);
  });
  return run;
}

/* ---------- Люди цього вузла ---------- */

const toMe = (r) => r && {
  userId: r.user_id, id: { pub: r.id_pub, key: r.id_key }, dev: { pub: r.dev_pub, key: r.dev_key }, box: { pub: r.box_pub, key: r.box_key }, cert: JSON.parse(r.cert),
};

/** Ключі людини цього вузла, якщо вже є. */
export const localMe = (userId) => toMe(q.get('SELECT * FROM p2p_local WHERE user_id = ?', userId));
export const localByPub = (pub) => toMe(q.get('SELECT * FROM p2p_local WHERE id_pub = ?', pub));
export const allLocal = () => q.all('SELECT l.* FROM p2p_local l JOIN users u ON u.id = l.user_id WHERE u.is_remote = 0').map(toMe);

/** Ключі людини цього вузла; при першій потребі створюються. */
export function identity(userId) {
  return localMe(userId) || locked(`u${userId}`, () => ensureIdentity(userId));
}

async function ensureIdentity(userId) {
  const have = localMe(userId);
  if (have) return have;
  const u = q.get('SELECT * FROM users WHERE id = ? AND is_remote = 0 AND is_bot = 0', userId);
  if (!u) throw new Error(tr`P2P: немає такої людини на вузлі (${userId})`);
  const n = await newIdentity(config.deviceName);
  const me = { userId, id: n.id, dev: n.dev, box: n.box, cert: n.cert };
  tx(() => {
    q.run('INSERT INTO p2p_local(user_id, id_pub, id_key, dev_pub, dev_key, box_pub, box_key, cert) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      userId, n.id.pub, n.id.key, n.dev.pub, n.dev.key, n.box.pub, n.box.key, JSON.stringify(n.cert));
    q.run('INSERT INTO p2p_journals(dev, id, cert) VALUES (?, ?, ?)', n.dev.pub, n.id.pub, JSON.stringify(n.cert));
    q.run('UPDATE users SET p2p_id = ? WHERE id = ?', n.id.pub, userId);
  });
  await backfill(me, u);
  return me;
}

/** Те, що людина вже мала до P2P: профіль, аватарка й записи на своїй стіні — щоб друзі побачили й їх. */
async function backfill(me, u) {
  await append(me, 'profile', profileOf(u));
  if (u.avatar) {
    const ph = u.avatar_photo_id && q.get('SELECT * FROM photos WHERE id = ?', u.avatar_photo_id);
    const blob = photoBlob(u.avatar, ph);
    if (blob) await append(me, 'avatar', { photo: blob }, (gid) => ph && q.run('UPDATE photos SET gid = ? WHERE id = ? AND gid IS NULL', `${gid}/p`, ph.id));
  }
  const posts = q.all(`SELECT * FROM posts WHERE author_id = ? AND owner_type = 'user' AND owner_id = ? AND gid IS NULL AND ext_id IS NULL
    AND repost_id IS NULL ORDER BY created_at DESC, id DESC LIMIT 300`, u.id, u.id).reverse();
  for (const p of posts) {
    const { photo, photos, mark } = postPhotos(p);
    if (!p.text && !photo) continue;
    await append(me, 'post', { text: p.text, photo, photos }, (gid) => {
      q.run('UPDATE posts SET gid = ? WHERE id = ?', gid, p.id);
      mark(gid);
    }, p.created_at * 1000);
  }
}

/** Профіль для журналу: те, що видно друзям на сторінці. */
export function profileOf(u) {
  const d = { status: u.status };
  for (const f of PROFILE_FIELDS) d[f] = u[f];
  return d;
}

/* ---------- Запис у свій журнал ---------- */

async function append(me, kind, data, onSaved, t = Date.now()) {
  const j = q.get('SELECT seq, hash FROM p2p_journals WHERE dev = ?', me.dev.pub);
  const { entry, hash } = await makeEntry(me.dev, j.seq ? j : null, kind, data, t);
  const gid = gidOf(entry);
  tx(() => {
    q.run('INSERT INTO p2p_entries(dev, seq, kind, t, body, state) VALUES (?, ?, ?, ?, ?, 1)', entry.dev, entry.seq, kind, entry.t, JSON.stringify(entry));
    q.run('UPDATE p2p_journals SET seq = ?, hash = ? WHERE dev = ?', entry.seq, hash, entry.dev);
    if (kind === 'friend') q.run('INSERT OR IGNORE INTO p2p_friends(id, friend) VALUES (?, ?)', me.id.pub, data.id);
    if (kind === 'unfriend') q.run('DELETE FROM p2p_friends WHERE id = ? AND friend = ?', me.id.pub, data.id);
    if (kind === 'device_del') markRemoved(me.id.pub, data.dev, data.seq, entry.t);
    // профіль і аватарка — «перемагає найновіше»: старіший запис з іншого свого пристрою не має їх затерти
    if (kind === 'profile' || kind === 'avatar') {
      q.run(`INSERT INTO p2p_people(id, ${kind}_t) VALUES (?, ?) ON CONFLICT(id) DO UPDATE SET ${kind}_t = MAX(${kind}_t, excluded.${kind}_t)`, me.id.pub, entry.t);
    }
    onSaved?.(gid);
  });
  return gid;
}

/**
 * Записати дію людини цього вузла в її журнал. onSaved(gid) виконується в тій самій транзакції —
 * там об’єкт отримує свій глобальний id. Помилка журналу не ламає саму дію: її лише видно в журналі сервера.
 */
export async function record(userId, kind, data, onSaved) {
  if (!config.p2p) return null;
  try {
    const gid = await locked(`u${userId}`, async () => append(await ensureIdentity(userId), kind, data, onSaved));
    events.emit('local', userId);
    return gid;
  } catch (e) {
    console.error(tr`P2P: не вдалося записати «${kind}» у журнал:`, e);
    return null;
  }
}

/** Пристрій, створений до пошти: даємо йому ключ для листів і перевипускаємо сертифікат (друзі заберуть його з heads). */
async function ensureBox(me) {
  const box = await newBoxKeys();
  const cert = await makeCert(me.id, me.dev.pub, me.cert.name, box.pub);
  tx(() => {
    q.run('UPDATE p2p_local SET box_pub = ?, box_key = ?, cert = ? WHERE user_id = ?', box.pub, box.key, JSON.stringify(cert), me.userId);
    q.run('UPDATE p2p_journals SET cert = ? WHERE dev = ?', JSON.stringify(cert), me.dev.pub);
  });
}

/** Інші пристрої особи personId (крім except), яким можна шифрувати листи: їхні сертифікати (прибраних — ні). */
export function siblingsOf(personId, except) {
  return q.all(`SELECT j.cert FROM p2p_journals j WHERE j.id = ? AND j.dev != ? AND ${LIVE}`, personId, except || '')
    .map((r) => JSON.parse(r.cert)).filter((c) => c.box);
}

/* ---------- Прибрані пристрої ---------- */

// Особа прибрала свій пристрій (запис device_del { dev, seq } з іншого її пристрою). Для решти він більше не існує:
// його немає в «Моїх пристроях», листи йому не шифруються, його запити відхиляються, а з його журналу приймаємо
// лише записи до seq — уже отримане лишається.

/** Умова для журналу з псевдонімом j: його пристрій не прибрано. */
export const LIVE = 'NOT EXISTS (SELECT 1 FROM p2p_removed r WHERE r.dev = j.dev AND r.person = j.id)';

/** Чи особа person прибрала свій пристрій dev. */
export const isRemoved = (dev, person) => !!q.get('SELECT 1 FROM p2p_removed WHERE dev = ? AND person = ?', dev, person);

/** До якого запису ще приймаємо журнал dev особи person (null — без обмежень). */
export const removedUpto = (dev, person) => q.val('SELECT upto FROM p2p_removed WHERE dev = ? AND person = ?', dev, person) ?? null;

/** Запам’ятати, що особа person прибрала пристрій dev; t — час запису (мс). Подія 'device_del' — для пошти. */
export function markRemoved(person, dev, seq, t) {
  if (!isPub(person) || !isPub(dev)) return;
  const upto = Math.max(0, Number.isSafeInteger(seq) ? seq : 0);
  q.run(`INSERT INTO p2p_removed(dev, person, upto, at) VALUES (?, ?, ?, ?)
    ON CONFLICT(dev, person) DO UPDATE SET upto = MAX(upto, excluded.upto), at = MIN(at, excluded.at)`, dev, person, upto, Math.round(t) || Date.now());
  events.emit('device_del', { dev, person });
}

/**
 * Доказ для самого прибраного пристрою: запис device_del про нього і сертифікат пристрою, що його написав.
 * Журналів прибраному вже ніхто не віддає, тож інакше він про це не дізнався б.
 */
export function removalProof(dev, person) {
  const r = q.get(`SELECT e.body, j.cert FROM p2p_entries e JOIN p2p_journals j ON j.dev = e.dev
    WHERE e.kind = 'device_del' AND j.id = ? AND json_extract(e.body, '$.d.dev') = ? ORDER BY e.t DESC LIMIT 1`, person, dev);
  return r ? { entry: JSON.parse(r.body), cert: JSON.parse(r.cert) } : null;
}

/**
 * Сусід відмовив нашому пристрою me, бо його прибрали. Повірити можна лише запису device_del про цей пристрій,
 * підписаному іншим пристроєм тієї самої особи (сертифікат підписала вона). Повертає true, якщо дізналися щойно.
 */
export async function learnRemoved(me, proof) {
  const { entry: e, cert } = proof && typeof proof === 'object' ? proof : {};
  if (!e || !cert || e.k !== 'device_del' || e.d?.dev !== me.dev.pub || e.dev === me.dev.pub) return false;
  if (cert.id !== me.id.pub || cert.dev !== e.dev || !(await checkCert(cert))) return false;
  if (!Number.isSafeInteger(e.seq) || e.seq < 1 || (await checkEntry(e, { seq: e.seq - 1, hash: e.prev }, e.dev))) return false;
  if (isRemoved(me.dev.pub, me.id.pub)) return false;
  markRemoved(me.id.pub, me.dev.pub, e.d.seq, e.t);
  return true;
}

/** Ключі для всіх людей цього вузла й записи про дружбу між ними (для їхніх майбутніх інших пристроїв). */
export async function ensureAll() {
  if (!config.p2p) return;
  for (const me of allLocal()) if (!me.box.pub) await locked(`u${me.userId}`, () => ensureBox(me));
  for (const { id } of q.all('SELECT id FROM users WHERE is_remote = 0 AND is_bot = 0 AND p2p_id IS NULL')) await identity(id);
  const missing = q.all(`SELECT a.id AS user_id, b.p2p_id AS friend FROM friends f
    JOIN users a ON a.id = f.user_id AND a.is_remote = 0 JOIN users b ON b.id = f.friend_id
    WHERE a.p2p_id IS NOT NULL AND b.p2p_id IS NOT NULL
      AND NOT EXISTS (SELECT 1 FROM p2p_friends p WHERE p.id = a.p2p_id AND p.friend = b.p2p_id)`);
  for (const m of missing) await record(m.user_id, 'friend', { id: m.friend });
  // обкладинку й закріплений допис обрали ще до того, як вони почали йти в журнал, — друзі їх так і не побачили б
  const layouts = q.all(`SELECT l.user_id, l.cover_id, l.pinned_id, u.p2p_id,
    (l.frame != 'none' OR l.backdrop != 'hills') AS decorated FROM profile_layout l
    JOIN users u ON u.id = l.user_id AND u.is_remote = 0 AND u.p2p_id IS NOT NULL WHERE l.cover_id IS NOT NULL
      OR l.pinned_id IS NOT NULL OR decorated`);
  const told = (id, kind) => q.get(`SELECT 1 FROM p2p_entries e JOIN p2p_journals j ON j.dev = e.dev WHERE j.id = ? AND e.kind = ? LIMIT 1`, id, kind);
  for (const l of layouts) {
    if ((l.cover_id || l.decorated) && !told(l.p2p_id, 'cover')) {
      await shareCover(l.user_id, l.cover_id ? q.get('SELECT * FROM photos WHERE id = ?', l.cover_id) : null);
    }
    if (l.pinned_id && !told(l.p2p_id, 'pin')) await sharePin(l.user_id, q.get('SELECT * FROM posts WHERE id = ?', l.pinned_id));
  }
}

/**
 * Обкладинка профілю — друзям і на свої інші пристрої. Фото йде разом із записом (як аватарка), бо це може бути
 * фото з альбому, якого в журналі немає. ref — те саме фото, якщо воно вже є в журналі (з допису): тоді копії не буде.
 */
export async function shareCover(userId, photo, style = profileCover(userId).style) {
  if (!photo) return record(userId, 'cover', { photo: null, style });
  const blob = photoBlob(photo.file, photo);
  if (!blob) return null;
  return record(userId, 'cover', { photo: blob, style, ...(photo.gid && { ref: photo.gid }) },
    (gid) => q.run('UPDATE photos SET gid = ? WHERE id = ? AND gid IS NULL', `${gid}/p`, photo.id));
}

/** Аватарка (фото людини з бази) — друзям і на свої інші пристрої; ref, як і в обкладинки, — щоб не робити копії. */
export async function shareAvatar(userId, photo) {
  const blob = photoBlob(photo.file, photo);
  if (!blob) return null;
  return record(userId, 'avatar', { photo: blob, ...(photo.gid && { ref: photo.gid }) },
    (gid) => q.run('UPDATE photos SET gid = ? WHERE id = ? AND gid IS NULL', `${gid}/p`, photo.id));
}

/** Виконати fn, що може видалити фото людини; якщо серед них була її аватарка — друзі теж її приберуть. */
export async function keepAvatar(userId, fn) {
  const avatar = () => q.val('SELECT avatar FROM users WHERE id = ? AND is_remote = 0', userId);
  const had = avatar();
  const res = fn();
  if (!had || avatar()) return res;
  await record(userId, 'avatar', { photo: null });
  return res;
}

/** Закріплений допис на своїй стіні — за його gid (допис без gid друзям не дістався, тож і закріплювати в них нічого). */
export async function sharePin(userId, post) {
  if (post && !post.gid) return null;
  return record(userId, 'pin', { post: post ? post.gid : null });
}

/* ---------- Файли за хешем ---------- */

export const IMAGE_EXT = ['jpg', 'png', 'gif', 'webp', 'avif'];
/** Відео й музика, які друзі відтворять без перетворення (стиснені сервером — mp4 і m4a). */
export const VIDEO_EXT = ['mp4', 'm4v', 'mov', 'webm'];
export const AUDIO_EXT = ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'wav', 'weba'];
/** Зашифрований файл листа (див. mail.js). */
export const MAIL_EXT = ['enc'];
export const isHash = (h) => typeof h === 'string' && /^[0-9a-f]{64}$/.test(h);
export const extOf = (rel) => path.extname(rel || '').slice(1).toLowerCase().replace('jpeg', 'jpg');

/** sha256 файлу потоком: відео не тримаємо в пам’яті цілим. */
export async function hashFile(full) {
  const h = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(full)) h.update(chunk);
  return h.digest('hex');
}

const keepBlob = (hash, rel, size) => q.run(
  'INSERT INTO p2p_blobs(hash, file, size) VALUES (?, ?, ?) ON CONFLICT(hash) DO UPDATE SET file = excluded.file, size = excluded.size', hash, rel, size,
);

/** Опис відео- чи аудіофайлу для журналу ({ hash, ext, size }); файл стає доступним друзям за хешем. */
export async function fileBlob(rel, exts) {
  const ext = extOf(rel);
  if (!rel || !exts.includes(ext)) return null;
  const full = path.join(UPLOAD_DIR, rel);
  let size;
  try {
    size = fs.statSync(full).size;
  } catch {
    return null;
  }
  const have = q.get('SELECT hash, size FROM p2p_blobs WHERE file = ?', rel);
  if (have && have.size === size) return { hash: have.hash, ext, size };
  const hash = await hashFile(full);
  keepBlob(hash, rel, size);
  return { hash, ext, size };
}

/** Файл за хешем більше не потрібен: прибрати, якщо це наша копія чужого (p2p/…). */
export function dropBlob(hash) {
  const row = isHash(hash) && q.get('SELECT file FROM p2p_blobs WHERE hash = ?', hash);
  q.run('DELETE FROM p2p_need WHERE hash = ?', hash);
  if (!row) return;
  q.run('DELETE FROM p2p_blobs WHERE hash = ?', hash);
  if (row.file.startsWith('p2p/')) fs.rm(path.join(UPLOAD_DIR, row.file), { force: true }, () => {});
}

/** Опис фото для журналу ({ hash, ext, size, width, height }); файл стає доступним друзям за хешем. */
// Перше фото сумісне з попередніми версіями журналу.
export function postPhotos(p) {
  const first = p.photo_id && q.get('SELECT * FROM photos WHERE id = ?', p.photo_id);
  const other = q.all(`SELECT ph.* FROM post_photos a JOIN photos ph ON ph.id = a.photo_id
    WHERE a.post_id = ? ORDER BY ph.id LIMIT 8`, p.id);
  const files = [first, ...other].filter(Boolean).map((ph) => ({ ph, blob: photoBlob(ph.file, ph) })).filter((f) => f.blob);
  return {
    photo: files[0]?.blob,
    photos: files.length > 1 ? files.slice(1).map((f) => f.blob) : undefined,
    mark(gid) {
      files.forEach(({ ph }, i) => {
        if (!ph.gid) q.run('UPDATE photos SET gid = ? WHERE id = ? AND gid IS NULL', gid + '/p' + (i ? String.fromCharCode(96 + i) : ''), ph.id);
      });
    },
  };
}

export function photoBlob(rel, photo) {
  const ext = extOf(rel);
  if (!rel || !IMAGE_EXT.includes(ext)) return null;
  const full = path.join(UPLOAD_DIR, rel);
  let buf;
  try {
    buf = fs.readFileSync(full);
  } catch {
    return null;
  }
  const hash = crypto.createHash('sha256').update(buf).digest('hex');
  keepBlob(hash, rel, buf.length);
  return { hash, ext, size: buf.length, width: photo?.width || 0, height: photo?.height || 0 };
}

/**
 * Перевірити опис файлу з чужого журналу чи листа й повернути шлях, де лежатиме файл (його ще можуть докачувати).
 * exts — дозволені розширення (фото за замовчуванням).
 */
export function blobFile(b, exts = IMAGE_EXT) {
  if (!b || typeof b !== 'object' || !isHash(b.hash) || !exts.includes(b.ext)) return null;
  const have = q.get('SELECT file FROM p2p_blobs WHERE hash = ?', b.hash);
  if (have && fs.existsSync(path.join(UPLOAD_DIR, have.file))) return have.file;
  const file = `p2p/${b.hash}.${b.ext}`;
  if (fs.existsSync(path.join(UPLOAD_DIR, file))) {
    q.run('INSERT OR REPLACE INTO p2p_blobs(hash, file, size) VALUES (?, ?, ?)', b.hash, file, fs.statSync(path.join(UPLOAD_DIR, file)).size);
  } else {
    const size = Number.isSafeInteger(b.size) && b.size > 0 ? b.size : 0;
    q.run('INSERT INTO p2p_need(hash, file, size) VALUES (?, ?, ?) ON CONFLICT(hash) DO UPDATE SET size = MAX(size, excluded.size)', b.hash, file, size);
  }
  return file;
}

/** Чи файл уже лежить на цьому вузлі (а не чекає докачування). */
export const haveFile = (rel) => !!rel && fs.existsSync(path.join(UPLOAD_DIR, rel));

/** Файл за хешем, якщо він є (для друзів). */
export function blobPath(hash) {
  const row = isHash(hash) && q.get('SELECT file FROM p2p_blobs WHERE hash = ?', hash);
  if (!row) return null;
  const full = path.join(UPLOAD_DIR, row.file);
  if (fs.existsSync(full)) return full;
  q.run('DELETE FROM p2p_blobs WHERE hash = ?', hash);
  return null;
}

/** Глобальний id людини (ключ особи); людям цього вузла ключі за потреби створюються. */
export async function p2pIdOf(userId) {
  if (!config.p2p) return null;
  const u = q.get('SELECT p2p_id, is_remote, is_bot FROM users WHERE id = ?', userId);
  if (!u || u.is_bot) return null;
  if (u.p2p_id || u.is_remote) return u.p2p_id;
  return (await identity(userId)).id.pub;
}

/* ---------- Друзі з інших вузлів ---------- */

export const userByP2p = (id) => (isPub(id) ? q.get('SELECT * FROM users WHERE p2p_id = ?', id) : null);

/** Рядок у users для людини з іншого вузла (увійти під ним не можна). */
export function ensureRemoteUser(id, profile = {}) {
  const u = userByP2p(id);
  if (u) return u;
  const t = now();
  const { id: uid } = q.run(
    "INSERT INTO users(login, password_hash, first_name, last_name, is_remote, p2p_id, created_at, last_seen) VALUES (?, '!', ?, ?, 1, ?, ?, ?)",
    `p2p:${id}`, str(profile.first_name, 50) || tr('Друг'), str(profile.last_name, 50), id, t, t, // знайомляться лише поруч — отже, онлайн
  );
  q.run('INSERT OR IGNORE INTO p2p_people(id) VALUES (?)', id);
  return q.get('SELECT * FROM users WHERE id = ?', uid);
}

/* ---------- Сховище журналів для ядра ---------- */

const toJournal = (r) => r && { dev: r.dev, id: r.id, cert: JSON.parse(r.cert), seq: r.seq, hash: r.hash };

/** Чи потрібні нам журнали особи owner: свої (інші пристрої) і друзів людей цього вузла (та тих, кого ми попросили). */
function wants(owner) {
  if (q.get('SELECT 1 FROM p2p_local WHERE id_pub = ?', owner)) return true;
  return !!q.get(`SELECT 1 FROM users r WHERE r.p2p_id = ? AND r.is_remote = 1 AND (
      EXISTS (SELECT 1 FROM friends f JOIN users l ON l.id = f.user_id AND l.is_remote = 0 WHERE f.friend_id = r.id)
      OR EXISTS (SELECT 1 FROM friend_requests fr JOIN users l ON l.id = fr.from_id AND l.is_remote = 0 WHERE fr.to_id = r.id))`, owner);
}

/** Журнал прибраного пристрою іншим віддаємо лише до upto: що він писав далі, не приймає ніхто. */
const UPTO = '(SELECT r.upto FROM p2p_removed r WHERE r.dev = j.dev AND r.person = j.id)';

export const store = {
  journals: () => q.all(`SELECT j.*, ${UPTO} AS upto FROM p2p_journals j WHERE j.seq > 0`)
    .map((r) => ({ ...toJournal(r), seq: r.upto === null ? r.seq : Math.min(r.seq, r.upto) })).filter((j) => j.seq > 0),
  journal: (dev) => toJournal(q.get('SELECT * FROM p2p_journals WHERE dev = ?', dev)),
  range: (dev, from, limit) => q.all(`SELECT body FROM p2p_entries WHERE dev = ?1 AND seq >= ?2
    AND seq <= COALESCE((SELECT ${UPTO} FROM p2p_journals j WHERE j.dev = ?1), 9e15) ORDER BY seq LIMIT ?3`, dev, from, limit).map((r) => JSON.parse(r.body)),
  limit: removedUpto,
  append(j, entries, head) {
    // власний журнал пишемо лише самі
    if (q.get('SELECT 1 FROM p2p_local WHERE dev_pub = ?', j.dev)) return;
    tx(() => {
      q.run('INSERT OR IGNORE INTO p2p_journals(dev, id, cert) VALUES (?, ?, ?)', j.dev, j.id, JSON.stringify(j.cert));
      for (const e of entries) {
        q.run('INSERT OR IGNORE INTO p2p_entries(dev, seq, kind, t, body, state) VALUES (?, ?, ?, ?, ?, 0)', e.dev, e.seq, e.k, Math.round(e.t), JSON.stringify(e));
      }
      // два обміни водночас (забрали самі й сусід віддав сам) — голова журналу лише росте
      q.run('UPDATE p2p_journals SET seq = ?, hash = ? WHERE dev = ? AND seq < ?', head.seq, head.hash, j.dev, head.seq);
    });
  },
  canRead: (reader, owner) => reader === owner || !!q.get('SELECT 1 FROM p2p_friends WHERE id = ? AND friend = ?', owner, reader),
  wants,
  setCert(dev, cert) {
    if (!q.get('SELECT 1 FROM p2p_local WHERE dev_pub = ?', dev)) q.run('UPDATE p2p_journals SET cert = ? WHERE dev = ?', JSON.stringify(cert), dev);
  },
};
