// Відео й музика людей цього вузла → їхні журнали (коли файл готовий, тобто вже стиснутий сервером).
// Друзі отримують опис ({ hash, ext, size }) і забирають файл за хешем, коли вузли поруч (див. net.js).
//
// Види записів: video / video_edit / video_del, audio / audio_edit / audio_del,
// audio_add / audio_remove (трек у «Моїй музиці» людини). Допис із відео чи треком несе їхній повний опис,
// тож друг побачить вкладення, навіть якщо журналу того, хто завантажив файл, у нього немає.
import { q } from '../db.js';
import { config } from '../config.js';
import { onProcessed } from '../media.js';
import {
  events, record, fileBlob, photoBlob, postPhotos, p2pIdOf, extOf, VIDEO_EXT, AUDIO_EXT, IMAGE_EXT,
} from './store.js';
import { tr } from '../i18n.js';

/* ---------- Черга: одна дія з одним об’єктом за раз ---------- */

const chains = new Map();
function serial(key, fn) {
  const run = (chains.get(key) || Promise.resolve()).then(fn);
  const tail = run.catch(() => {});
  chains.set(key, tail);
  tail.then(() => {
    if (chains.get(key) === tail) chains.delete(key);
  });
  return run;
}

const logError = (what) => (e) => console.error(`P2P: ${what}:`, e);

/** Людина цього вузла (не друг з іншого вузла й не бот новин). */
const localUser = (userId) => !!userId && !!q.get('SELECT 1 FROM users WHERE id = ? AND is_remote = 0 AND is_bot = 0', userId);

const EXTS = { video: VIDEO_EXT, audio: AUDIO_EXT };
const sqlExt = (exts) => `(${exts.map((e) => `lower(file) LIKE '%.${e}'`).join(' OR ')})`;

/* ---------- Опис для журналу ---------- */

/** Файл p2p/<hash>.<ext> — уже має хеш у назві (його ще можуть докачувати); свій файл — хешуємо. */
async function blobOf(rel, exts, size = 0) {
  const m = /^p2p\/([0-9a-f]{64})\.([a-z0-9]+)$/.exec(rel || '');
  if (m) return exts.includes(m[2]) ? { hash: m[1], ext: m[2], size } : null;
  return fileBlob(rel, exts);
}

function thumbOf(rel) {
  const m = /^p2p\/([0-9a-f]{64})\.([a-z0-9]+)$/.exec(rel || '');
  if (m) return IMAGE_EXT.includes(m[2]) ? { hash: m[1], ext: m[2] } : null;
  return rel ? photoBlob(rel) : null;
}

const ownerPub = (userId) => q.val('SELECT p2p_id FROM users WHERE id = ?', userId) || undefined;

/** Повний опис відео з gid (null — файл друзям не відтворити). */
export async function videoDesc(v) {
  if (!v?.gid) return null;
  const file = await blobOf(v.file, VIDEO_EXT, v.size);
  if (!file) return null;
  return {
    gid: v.gid, owner: ownerPub(v.owner_id), title: v.title, description: v.description || undefined,
    file, thumb: thumbOf(v.thumb) || undefined, duration: v.duration || 0,
  };
}

export async function audioDesc(a) {
  if (!a?.gid) return null;
  const file = await blobOf(a.file, AUDIO_EXT, a.size);
  if (!file) return null;
  return { gid: a.gid, owner: ownerPub(a.owner_id), artist: a.artist, title: a.title, album: a.album, track_no: a.track_no, file, duration: a.duration || 0 };
}

/* ---------- Свої відео й треки ---------- */

/** Відео людини цього вузла: перший раз — запис video, новий файл (після стиснення) — video_edit. */
export function publishVideo(id) {
  if (!config.p2p) return Promise.resolve();
  return serial(`v${id}`, async () => {
    const v = q.get('SELECT * FROM videos WHERE id = ?', id);
    if (!v || v.status !== 'ready' || !localUser(v.owner_id) || (v.gid && v.p2p_file === v.file)) return;
    const file = await fileBlob(v.file, VIDEO_EXT);
    if (!file) return; // формат, який друзям не відтворити без перетворення
    const thumb = v.thumb ? photoBlob(v.thumb) : null;
    if (!v.gid) {
      const gid = await record(v.owner_id, 'video', {
        title: v.title, description: v.description || undefined, file, thumb: thumb || undefined, duration: v.duration || 0,
      }, (g) => q.run('UPDATE videos SET gid = ?, p2p_file = ? WHERE id = ?', g, v.file, v.id));
      // відео видалили, поки рахували хеш, — друзям теж
      if (gid && !q.get('SELECT 1 FROM videos WHERE id = ?', v.id)) await record(v.owner_id, 'video_del', { gid });
    } else {
      await record(v.owner_id, 'video_edit', { gid: v.gid, file, thumb: thumb || undefined, duration: v.duration || 0 },
        () => q.run('UPDATE videos SET p2p_file = ? WHERE id = ?', v.file, v.id));
    }
    await flushPosts();
  });
}

/** Трек людини цього вузла: audio (він же — у її музиці), після стиснення — audio_edit. */
export function publishAudio(id) {
  if (!config.p2p) return Promise.resolve();
  return serial(`a${id}`, async () => {
    const a = q.get('SELECT * FROM audios WHERE id = ?', id);
    if (!a || a.status !== 'ready' || !localUser(a.owner_id) || (a.gid && a.p2p_file === a.file)) return;
    const file = await fileBlob(a.file, AUDIO_EXT);
    if (!file) return;
    if (!a.gid) {
      const gid = await record(a.owner_id, 'audio', { artist: a.artist, title: a.title, album: a.album, track_no: a.track_no, file, duration: a.duration || 0 }, (g) => {
        q.run('UPDATE audios SET gid = ?, p2p_file = ? WHERE id = ?', g, a.file, a.id);
        q.run('UPDATE user_audios SET gid = ? WHERE user_id = ? AND audio_id = ?', g, a.owner_id, a.id);
      });
      if (gid) events.emit('audio_gid', { id: a.id, gid });
      if (gid && !q.get('SELECT 1 FROM audios WHERE id = ?', a.id)) await record(a.owner_id, 'audio_del', { gid });
    } else {
      await record(a.owner_id, 'audio_edit', { gid: a.gid, file, duration: a.duration || 0 },
        () => q.run('UPDATE audios SET p2p_file = ? WHERE id = ?', a.file, a.id));
    }
    await shareAdds();
    await flushPosts();
  });
}

/** Назва чи опис змінилися (file — новий кадр-обкладинка). */
export async function videoEdited(v, { thumb = false } = {}) {
  if (!v.gid || !localUser(v.owner_id)) return;
  const d = { gid: v.gid, title: v.title, description: v.description || '' };
  if (thumb) {
    const t = thumbOf(v.thumb);
    if (t) Object.assign(d, { thumb: t, duration: v.duration || 0 });
  }
  await record(v.owner_id, 'video_edit', d);
}

export async function audioEdited(a) {
  if (a.gid && localUser(a.owner_id)) await record(a.owner_id, 'audio_edit', { gid: a.gid, artist: a.artist, title: a.title, album: a.album, track_no: a.track_no });
}

/** Відео чи трек видалено (рядок уже прибрано). */
export async function mediaDeleted(kind, row) {
  if (!row.gid) return;
  q.run('INSERT OR IGNORE INTO p2p_gone(gid) VALUES (?)', row.gid);
  if (localUser(row.owner_id)) await record(row.owner_id, `${kind}_del`, { gid: row.gid });
}

/** Людина цього вузла прибрала трек зі своєї музики (gid — запис audio_add чи сам трек). */
export async function audioRemoved(userId, a, uaGid) {
  if (uaGid && a.gid && localUser(userId)) await record(userId, 'audio_remove', { track: a.gid });
}

/** Треки, які люди цього вузла додали собі (свої й друзів), — у їхні журнали. */
let adding = Promise.resolve();
export function shareAdds() {
  if (!config.p2p) return Promise.resolve();
  adding = adding.then(async () => {
    const rows = q.all(`SELECT a.*, ua.user_id AS ua_user FROM user_audios ua JOIN audios a ON a.id = ua.audio_id JOIN users u ON u.id = ua.user_id
      WHERE ua.gid IS NULL AND a.gid IS NOT NULL AND u.is_remote = 0 AND u.is_bot = 0 ORDER BY ua.added_at LIMIT 200`);
    for (const r of rows) {
      const track = await audioDesc(r);
      if (!track) continue;
      await record(r.ua_user, 'audio_add', { track },
        (g) => q.run('UPDATE user_audios SET gid = ? WHERE user_id = ? AND audio_id = ?', g, r.ua_user, r.id));
    }
  }).catch(logError(tr('музика не записалася в журнал')));
  return adding;
}

/* ---------- Дописи з відео чи треком ---------- */

/** Вкладення ще готується: своє відео чи трек стискається або от-от піде в журнал. */
function pending(kind, row) {
  if (row.gid || !localUser(row.owner_id)) return false;
  return row.status === 'queued' || (row.status === 'ready' && EXTS[kind].includes(extOf(row.file)));
}

/** Допис людини цього вузла → її журнал. Якщо вкладене відео ще стискається — допис чекає (p2p_wait). */
export function sharePost(postId) {
  if (!config.p2p) return Promise.resolve();
  return serial(`p${postId}`, async () => {
    const p = q.get('SELECT * FROM posts WHERE id = ?', postId);
    if (!p || p.gid || p.owner_type !== 'user' || !localUser(p.author_id)) return;
    const owner = p.owner_id === p.author_id ? undefined : await p2pIdOf(p.owner_id);
    if (p.owner_id !== p.author_id && !owner) return;
    const att = {};
    for (const [kind, table, id] of [['video', 'videos', p.video_id], ['audio', 'audios', p.audio_id]]) {
      const row = id && q.get(`SELECT * FROM ${table} WHERE id = ?`, id);
      if (!row) continue;
      if (pending(kind, row)) {
        q.run('UPDATE posts SET p2p_wait = 1 WHERE id = ?', p.id);
        return;
      }
      const d = await (kind === 'video' ? videoDesc : audioDesc)(row);
      if (d) att[kind] = d;
    }
    const { photo, photos, mark } = postPhotos(p);
    if (!p.text && !photo && !att.video && !att.audio) {
      q.run('UPDATE posts SET p2p_wait = 0 WHERE id = ?', p.id);
      return;
    }
    await record(p.author_id, 'post', { text: p.text, owner, photo, photos, ...att }, (gid) => {
      q.run('UPDATE posts SET gid = ?, p2p_wait = 0 WHERE id = ?', gid, p.id);
      mark(gid);
    });
  });
}

async function flushPosts() {
  for (const { id } of q.all('SELECT id FROM posts WHERE p2p_wait = 1 ORDER BY id LIMIT 200')) await sharePost(id);
}

/* ---------- Що не встигло піти в журнал (після запуску, помилки чи стиснення) ---------- */

export async function publishPending() {
  if (!config.p2p) return;
  const local = 'owner_id IN (SELECT id FROM users WHERE is_remote = 0 AND is_bot = 0)';
  const todo = (table, exts) => q.all(`SELECT id FROM ${table} WHERE status = 'ready' AND (gid IS NULL OR p2p_file IS NOT file)
    AND ${local} AND ${sqlExt(exts)} ORDER BY id LIMIT 50`);
  for (const { id } of todo('videos', VIDEO_EXT)) await publishVideo(id).catch(logError(tr('відео не записалося в журнал')));
  for (const { id } of todo('audios', AUDIO_EXT)) await publishAudio(id).catch(logError(tr('трек не записався в журнал')));
  await shareAdds();
  await flushPosts();
}

/** Пристрій приєднано до особи з іншого пристрою: своє, що вже було тут, — у новий журнал. */
export async function republish(userId) {
  const posts = q.all(`SELECT id FROM posts WHERE author_id = ? AND owner_type = 'user' AND gid IS NULL AND ext_id IS NULL AND repost_id IS NULL
    ORDER BY id`, userId);
  for (const { id } of posts) await sharePost(id).catch(logError(tr('допис не записався в журнал')));
  await publishPending();
}

/** Сервер стиснув своє відео чи трек — тепер він іде друзям. */
onProcessed((kind, id) => {
  if (kind === 'video') publishVideo(id).catch(logError(tr('відео не записалося в журнал')));
  if (kind === 'audio') publishAudio(id).catch(logError(tr('трек не записався в журнал')));
});

/* ---------- Файл від друга докачано ---------- */

events.on('blob', ({ file }) => {
  q.run("UPDATE videos SET status = 'ready' WHERE file = ? AND status = 'fetch'", file);
  q.run("UPDATE audios SET status = 'ready' WHERE file = ? AND status = 'fetch'", file);
});
