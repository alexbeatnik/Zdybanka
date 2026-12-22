// Записи з журналів друзів → звичайні таблиці: профілі, дописи, фото, відео, музика, коментарі, вподобання, дружба.
// Так решта сервера й веб-клієнт працюють із друзями з інших вузлів так само, як із місцевими.
import { REACTIONS } from '../../../web/js/reactions.js';
import { q, tx } from '../db.js';
import { config } from '../config.js';
import { now, str, int } from '../util.js';
import {
  saveCover, PROFILE_FIELDS, notify, unnotify, deletePost, systemAlbum, commentModerators, pushCounters, deleteVideo, deleteAudio, removeFile,
} from '../models.js';
import { isGid, gidDev, isPub } from '../../../web/js/p2p/core.js';
import { emit } from '../realtime.js';
import {
  blobFile, haveFile, userByP2p, ensureRemoteUser, events, markRemoved, removedUpto, VIDEO_EXT, AUDIO_EXT,
} from './store.js';
import { noticeRenewed } from './renewed.js';
import { tr } from '../i18n.js';

const WAIT = 0; // залежить від того, чого ще немає, — спробуємо після наступної синхронізації
const OK = 1;
const SKIP = 2; // неможливо чи заборонено — пропускаємо назавжди
const UNKNOWN = 3; // вид записів новішої версії — спробуємо після оновлення

// годинник на пристрої друга може поспішати: написане «в майбутньому» ставимо на час, коли воно до нас дійшло
const sec = (t) => Math.min(Math.floor(t / 1000), now());
const TABLES = { post: 'posts', photo: 'photos', video: 'videos', comment: 'comments' };
const byGid = (table, gid) => (isGid(gid) ? q.get(`SELECT * FROM ${table} WHERE gid = ?`, gid) : null);
const gone = (gid) => q.run('INSERT OR IGNORE INTO p2p_gone(gid) VALUES (?)', gid);

/** Об’єкта з таким gid ще немає: дочекатися його чи вже не буде. */
function missing(gid) {
  if (!isGid(gid) || q.get('SELECT 1 FROM p2p_gone WHERE gid = ?', gid)) return SKIP;
  const dev = gidDev(gid);
  const seq = int(gid.slice(44));
  if (!q.get('SELECT 1 FROM p2p_journals WHERE dev = ?', dev)) return SKIP; // цього журналу нам не дають — не дочекаємося
  const state = q.val('SELECT state FROM p2p_entries WHERE dev = ? AND seq = ?', dev, seq);
  return state === undefined || state === WAIT ? WAIT : SKIP;
}

/** Ціль коментаря чи вподобання: { type, gid } → рядок таблиці. */
function target(t, types) {
  if (!t || !types.includes(t.type) || !isGid(t.gid)) return { res: SKIP };
  const row = byGid(TABLES[t.type], t.gid);
  return row ? { row } : { res: missing(t.gid) };
}

function person(id) {
  q.run('INSERT OR IGNORE INTO p2p_people(id) VALUES (?)', id);
  return q.get('SELECT * FROM p2p_people WHERE id = ?', id);
}

function insertPhoto(author, kind, blob, gid, t) {
  const file = blobFile(blob);
  if (!file) return null;
  const have = byGid('photos', gid);
  if (have) return have.id;
  const album = systemAlbum(author.id, kind);
  const { id } = q.run('INSERT INTO photos(owner_id, album_id, file, width, height, created_at, gid) VALUES (?, ?, ?, ?, ?, ?, ?)',
    author.id, album.id, file, int(blob.width), int(blob.height), sec(t), gid);
  q.run('UPDATE albums SET updated_at = ? WHERE id = ?', sec(t), album.id);
  return id;
}

/** Фото аватарки чи обкладинки: ref — те саме фото, якщо воно вже прийшло з допису. → { id } або { res } — чому ні. */
function profilePhoto(d, author, gid, t) {
  const have = isGid(d.ref) && byGid('photos', d.ref);
  if (have && have.owner_id === author.id) return { id: have.id };
  // допис із цим фото ще в дорозі (gid фото — «gid допису/p…»)
  if (isGid(d.ref) && !have && missing(d.ref) === WAIT) return { res: WAIT };
  const id = insertPhoto(author, 'profile', d.photo, `${gid}/p`, t);
  return id ? { id } : { res: SKIP };
}

const likeOwner = (type, row) => (type === 'photo' || type === 'video' ? row.owner_id : row.author_id);

/* ---------- Відео й музика ---------- */

const MB = 1024 * 1024;
const isGone = (gid) => !!q.get('SELECT 1 FROM p2p_gone WHERE gid = ?', gid);
const seconds = (v) => Math.max(0, Math.min(1e6, Number(v) || 0));

/** Опис файлу з журналу → шлях у p2p/ (докачається, коли вузли поруч). null — не такий файл чи завеликий. */
function mediaFile(b, exts, maxMB) {
  if (!b || typeof b !== 'object' || !(int(b.size) > 0) || b.size > maxMB * MB) return null;
  return blobFile(b, exts);
}

/** Відео з опису (у записі video чи вкладенням у дописі). Повертає id рядка videos або null. */
function ensureVideo(d, fallback, t) {
  if (!d || typeof d !== 'object' || !isGid(d.gid)) return null;
  const have = byGid('videos', d.gid);
  if (have) return have.id;
  if (isGone(d.gid)) return null;
  const file = mediaFile(d.file, VIDEO_EXT, config.maxVideoMB);
  if (!file) return null;
  const owner = (d.owner && userByP2p(d.owner)) || fallback;
  const thumb = d.thumb ? blobFile(d.thumb) : null;
  // p2p_file = file: відео вже в журналі (свого іншого пристрою чи друга) — вдруге його не публікуємо
  return q.run(`INSERT INTO videos(owner_id, title, description, file, thumb, duration, created_at, status, size, gid, p2p_file)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, owner.id, str(d.title, 200) || 'Без назви', str(d.description, 5000), file, thumb, // i18n-skip
  seconds(d.duration), sec(t), haveFile(file) ? 'ready' : 'fetch', int(d.file.size), d.gid, file).id;
}

const trackNumber = (v) => Math.max(0, Math.min(9999, int(v)));
function ensureAudio(d, fallback, t) {
  if (!d || typeof d !== 'object' || !isGid(d.gid)) return null;
  const have = byGid('audios', d.gid);
  if (have) return have.id;
  if (isGone(d.gid)) return null;
  const file = mediaFile(d.file, AUDIO_EXT, config.maxAudioMB);
  if (!file) return null;
  const owner = (d.owner && userByP2p(d.owner)) || fallback;
  return q.run('INSERT INTO audios(owner_id, artist, title, album, track_no, file, duration, created_at, status, size, gid, p2p_file) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    owner.id, str(d.artist, 200) || 'Невідомий виконавець', str(d.title, 200) || 'Без назви', // i18n-skip
    str(d.album, 200), trackNumber(d.track_no), file, seconds(d.duration), sec(t),
    haveFile(file) ? 'ready' : 'fetch', int(d.file.size), d.gid, file).id;
}

/** Новий файл відео чи треку від автора (після стиснення): старий прибираємо. */
function replaceFile(table, row, b, exts, maxMB) {
  const file = mediaFile(b, exts, maxMB);
  if (!file || file === row.file) return;
  q.run(`UPDATE ${table} SET file = ?, p2p_file = ?, size = ?, status = ? WHERE id = ?`, file, file, int(b.size), haveFile(file) ? 'ready' : 'fetch', row.id);
  removeFile(row.file);
}

/** Запис про зміну чи видалення того, чого в нас немає: дочекатися чи пропустити. */
function absent(gid, del) {
  const res = missing(gid);
  if (del && res !== WAIT && isGid(gid)) gone(gid);
  return res === WAIT ? WAIT : OK;
}

/** Трек у музиці людини; gid — запис, яким вона його додала. */
function keepAdded(author, audioId, gid, t) {
  q.run('INSERT OR IGNORE INTO user_audios(user_id, audio_id, added_at) VALUES (?, ?, ?)', author.id, audioId, sec(t));
  if (!q.get('SELECT 1 FROM user_audios WHERE gid = ?', gid)) q.run('UPDATE user_audios SET gid = ? WHERE user_id = ? AND audio_id = ? AND gid IS NULL', gid, author.id, audioId);
}

/** Свій інший пристрій назвав когось другом (on) чи перестав: тут — так само, без сповіщень (це ж ви самі). */
function ownFriend(local, id, on) {
  if (id === local.p2p_id) return;
  const other = userByP2p(id) || (on ? ensureRemoteUser(id) : null);
  if (!other || other.id === local.id) return;
  const pair = [local.id, other.id, other.id, local.id];
  if (!on) {
    q.run('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)', ...pair);
    q.run('DELETE FROM friend_requests WHERE from_id = ? AND to_id = ?', local.id, other.id);
  } else if (q.get('SELECT 1 FROM p2p_friends WHERE id = ? AND friend = ?', id, local.p2p_id)) {
    // друг уже назвав нас — значить, дружба взаємна
    q.run('DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)', ...pair);
    q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', local.id, other.id, now());
    q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', other.id, local.id, now());
  } else if (!q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', local.id, other.id)) {
    q.run('INSERT OR IGNORE INTO friend_requests(from_id, to_id, created_at) VALUES (?, ?, ?)', local.id, other.id, now());
  }
  pushCounters(local.id);
}

/** Наша людина й автор знайомі: після його згоди — друзі. */
function befriend(local, remote) {
  q.run('DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)', local.id, remote.id, remote.id, local.id);
  q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', local.id, remote.id, now());
  q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', remote.id, local.id, now());
  // «прийняв заявку» — лише якщо просили саме з цього пристрою (а не з іншого свого: тоді це давня дружба)
  const asked = q.get(`SELECT 1 FROM p2p_entries e JOIN p2p_local l ON l.dev_pub = e.dev WHERE l.user_id = ? AND e.kind = 'friend'
    AND json_extract(e.body, '$.d.id') = ?`, local.id, remote.p2p_id);
  if (asked) notify(local.id, remote.id, 'friend_accept', 'user', remote.id);
  noticeRenewed(local.id); // може, це той самий друг, що зареєструвався заново
  pushCounters(local.id);
}

export function unfriend(local, remote) {
  q.run('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)', local.id, remote.id, remote.id, local.id);
  pushCounters(local.id);
}

/** Що каже вузол друга: хто з його людей вважає нашу людину local другом (true/false). */
export function friendState(local, remote, isFriend) {
  const outgoing = q.get('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?', local.id, remote.id);
  const friends = q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', local.id, remote.id);
  // наша людина хоче дружити: просила сама або досі називає його другом у своєму журналі — дружбу розірвав він,
  // а тепер просить знову (тоді й у нього ми друзі одразу: наш журнал каже «друг»)
  const wants = outgoing || q.get('SELECT 1 FROM p2p_friends f JOIN users u ON u.p2p_id = f.id WHERE u.id = ? AND f.friend = ?', local.id, remote.p2p_id);
  if (isFriend && wants && !friends) tx(() => befriend(local, remote));
  else if (!isFriend && friends) tx(() => unfriend(local, remote));
}

/**
 * Чи маємо вже новіший запис цієї особи (видів kinds; about — лише про цю особу, d.id), ніж запис gid (t — його час).
 * Тоді цей — давній, і його не застосовуємо. Журнал друга часто доходить пізніше: скажімо, «розірвала дружбу» приходить
 * уже після нової заявки й нашої згоди — і стер би нову дружбу. Записи одного пристрою впорядковує seq, різних — час.
 */
function newerEntry(personId, kinds, gid, t, about = null) {
  const cut = gid.lastIndexOf(':');
  const dev = gid.slice(0, cut);
  const seq = Number(gid.slice(cut + 1));
  return !!q.get(`SELECT 1 FROM p2p_entries x JOIN p2p_journals j ON j.dev = x.dev
    WHERE j.id = ? AND x.kind IN (${kinds.map(() => '?').join(', ')}) AND (? IS NULL OR json_extract(x.body, '$.d.id') = ?)
      AND (CASE WHEN x.dev = ? THEN x.seq > ? ELSE json_extract(x.body, '$.t') > ? END) LIMIT 1`,
  personId, ...kinds, about, about, dev, seq, Number(t) || 0);
}
const newerFriendship = (personId, id, gid, t) => newerEntry(personId, ['friend', 'unfriend'], gid, t, id);
const setLayout = (userId, field, id) => q.run(`INSERT INTO profile_layout(user_id, ${field}) VALUES (?, ?)
  ON CONFLICT(user_id) DO UPDATE SET ${field} = excluded.${field}`, userId, id);

const handlers = {
  profile(e, d, author) {
    const p = person(author.p2p_id);
    if (e.t < p.profile_t) return OK;
    const sets = [];
    const vals = [];
    for (const f of [...PROFILE_FIELDS, 'status']) {
      if (!(f in d)) continue;
      let v = f === 'sex' ? Math.max(0, Math.min(2, int(d[f]))) : str(d[f], f === 'about' || f === 'quotes' ? 3000 : f === 'status' ? 160 : 500);
      if (f === 'first_name' || f === 'last_name') v = v.slice(0, 50);
      if (f === 'first_name' && !v) continue;
      sets.push(`${f} = ?`);
      vals.push(v);
    }
    if (sets.length) q.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...vals, author.id);
    q.run('UPDATE p2p_people SET profile_t = ? WHERE id = ?', e.t, author.p2p_id);
    // свій профіль змінено на іншому своєму пристрої (чи щойно приєдналися до себе) — відкритий тут застосунок перечитає ім’я
    if (!author.is_remote) emit(author.id, 'me_changed');
    return OK;
  },

  avatar(e, d, author, gid) {
    const p = person(author.p2p_id);
    if (e.t < p.avatar_t) return OK;
    if (d.photo) {
      const { id, res } = profilePhoto(d, author, gid, e.t);
      if (!id) return res;
      q.run('UPDATE users SET avatar = (SELECT file FROM photos WHERE id = ?), avatar_photo_id = ? WHERE id = ?', id, id, author.id);
    } else {
      q.run('UPDATE users SET avatar = NULL, avatar_photo_id = NULL WHERE id = ?', author.id);
    }
    q.run('UPDATE p2p_people SET avatar_t = ? WHERE id = ?', e.t, author.p2p_id);
    if (!author.is_remote) emit(author.id, 'me_changed');
    return OK;
  },

  /** Обкладинка профілю: фото йде разом із записом; ref — те саме фото, якщо воно вже прийшло з допису. */
  cover(e, d, author, gid) {
    if (newerEntry(author.p2p_id, ['cover'], gid, e.t)) return OK;
    let id = null;
    if (d.photo) {
      const photo = profilePhoto(d, author, gid, e.t);
      if (!photo.id) return photo.res;
      id = photo.id;
    }
    saveCover(author.id, id, d.style);
    return OK;
  },

  /** Закріплений допис на стіні автора (за gid) або null — відкріпив. */
  pin(e, d, author, gid) {
    if (newerEntry(author.p2p_id, ['pin'], gid, e.t)) return OK;
    let id = null;
    if (d.post !== null && d.post !== undefined) {
      const p = byGid('posts', d.post);
      if (!p) return missing(d.post);
      if (p.owner_type !== 'user' || p.owner_id !== author.id) return SKIP;
      id = p.id;
    }
    setLayout(author.id, 'pinned_id', id);
    return OK;
  },

  post(e, d, author, gid) {
    if (byGid('posts', gid)) return OK;
    if (q.get('SELECT 1 FROM p2p_gone WHERE gid = ?', gid)) return SKIP;
    const owner = d.owner ? userByP2p(d.owner) : author;
    if (!owner) return SKIP;
    let orig = null;
    if (d.repost) {
      orig = byGid('posts', d.repost);
      if (!orig) return missing(d.repost);
    }
    const text = str(d.text, 10000);
    const photoId = d.photo ? insertPhoto(author, 'wall', d.photo, `${gid}/p`, e.t) : null;
    const videoId = d.video ? ensureVideo(d.video, author, e.t) : null;
    const audioId = d.audio ? ensureAudio(d.audio, author, e.t) : null;
    if (!text && !photoId && !orig && !videoId && !audioId) return SKIP;
    const { id } = q.run(`INSERT INTO posts(author_id, owner_type, owner_id, text, photo_id, video_id, audio_id, repost_id, created_at, gid)
      VALUES (?, 'user', ?, ?, ?, ?, ?, ?, ?, ?)`, author.id, owner.id, text, photoId, videoId, audioId, orig?.id ?? null, sec(e.t), gid);
    if (photoId && Array.isArray(d.photos)) {
      for (const [i, blob] of d.photos.slice(0, 8).entries()) {
        const extra = insertPhoto(author, 'wall', blob, gid + '/p' + String.fromCharCode(97 + i), e.t);
        if (extra) q.run('INSERT INTO post_photos(post_id, photo_id) VALUES (?, ?)', id, extra);
      }
    }
    q.run('UPDATE posts SET received_at = ? WHERE id = ?', now(), id);
    if (owner.id !== author.id) notify(owner.id, author.id, 'wall_post', 'post', id, text);
    if (orig) notify(orig.author_id, author.id, 'repost', 'post', orig.id);
    return OK;
  },

  post_del(e, d, author) {
    const p = byGid('posts', d.gid);
    if (!p) {
      const res = missing(d.gid);
      if (res !== WAIT && isGid(d.gid)) gone(d.gid);
      return res === WAIT ? WAIT : OK;
    }
    if (p.author_id !== author.id && !(p.owner_type === 'user' && p.owner_id === author.id)) return SKIP;
    deletePost(p);
    gone(d.gid);
    return OK;
  },

  video(e, d, author, gid) {
    const have = byGid('videos', gid);
    if (have) {
      // уже створено з опису в чужому дописі — справжній автор і назва тут
      if (have.owner_id !== author.id) {
        q.run('UPDATE videos SET owner_id = ?, title = ?, description = ? WHERE id = ?', author.id, str(d.title, 200) || have.title, str(d.description, 5000), have.id);
        replaceFile('videos', have, d.file, VIDEO_EXT, config.maxVideoMB);
      }
      return OK;
    }
    if (isGone(gid)) return SKIP;
    return ensureVideo({ ...d, gid, owner: author.p2p_id }, author, e.t) ? OK : SKIP;
  },

  video_edit(e, d, author) {
    const v = byGid('videos', d.gid);
    if (!v) return absent(d.gid, false);
    if (v.owner_id !== author.id) return SKIP;
    q.run('UPDATE videos SET title = ?, description = ?, duration = ? WHERE id = ?', 'title' in d ? str(d.title, 200) || v.title : v.title,
      'description' in d ? str(d.description, 5000) : v.description, 'duration' in d ? seconds(d.duration) : v.duration, v.id);
    if (d.file) replaceFile('videos', v, d.file, VIDEO_EXT, config.maxVideoMB);
    if (d.thumb) {
      const thumb = blobFile(d.thumb);
      if (thumb && thumb !== v.thumb) {
        q.run('UPDATE videos SET thumb = ? WHERE id = ?', thumb, v.id);
        removeFile(v.thumb);
      }
    }
    return OK;
  },

  video_del(e, d, author) {
    const v = byGid('videos', d.gid);
    if (!v) return absent(d.gid, true);
    if (v.owner_id !== author.id) return SKIP;
    deleteVideo(v);
    gone(d.gid);
    return OK;
  },

  audio(e, d, author, gid) {
    const have = byGid('audios', gid);
    let id = have?.id;
    if (have && have.owner_id !== author.id) {
      // уже створено з опису в чужому записі — справжні дані від автора
      q.run('UPDATE audios SET owner_id = ?, artist = ?, title = ?, album = ?, track_no = ? WHERE id = ?',
        author.id, str(d.artist, 200) || have.artist, str(d.title, 200) || have.title, str(d.album, 200), trackNumber(d.track_no), id);
      replaceFile('audios', have, d.file, AUDIO_EXT, config.maxAudioMB);
    } else if (!have) {
      if (isGone(gid)) return SKIP;
      id = ensureAudio({ ...d, gid, owner: author.p2p_id }, author, e.t);
      if (!id) return SKIP;
    }
    // свій трек — одразу в музиці автора (gid — щоб свій інший пристрій не записав його ще раз як audio_add)
    keepAdded(author, id, gid, e.t);
    return OK;
  },

  audio_edit(e, d, author) {
    const a = byGid('audios', d.gid);
    if (!a) return absent(d.gid, false);
    if (a.owner_id !== author.id) return SKIP;
    q.run('UPDATE audios SET artist = ?, title = ?, album = ?, track_no = ?, duration = ? WHERE id = ?', 'artist' in d ? str(d.artist, 200) || a.artist : a.artist,
      'title' in d ? str(d.title, 200) || a.title : a.title, 'album' in d ? str(d.album, 200) : a.album,
      'track_no' in d ? trackNumber(d.track_no) : a.track_no, 'duration' in d ? seconds(d.duration) : a.duration, a.id);
    if (d.file) replaceFile('audios', a, d.file, AUDIO_EXT, config.maxAudioMB);
    return OK;
  },

  audio_del(e, d, author) {
    const a = byGid('audios', d.gid);
    if (!a) return absent(d.gid, true);
    if (a.owner_id !== author.id) return SKIP;
    q.run('DELETE FROM user_audios WHERE user_id = ? AND audio_id = ?', author.id, a.id);
    // хто тут уже додав трек собі, той його й лишає
    if (!q.get('SELECT 1 FROM user_audios WHERE audio_id = ?', a.id)) deleteAudio(a);
    gone(d.gid);
    return OK;
  },

  audio_add(e, d, author, gid) {
    const id = ensureAudio(d.track, author, e.t);
    if (!id) return SKIP;
    keepAdded(author, id, gid, e.t);
    return OK;
  },

  audio_remove(e, d, author) {
    const a = isGid(d.track) && byGid('audios', d.track);
    if (a) q.run('DELETE FROM user_audios WHERE user_id = ? AND audio_id = ?', author.id, a.id);
    return OK;
  },

  comment(e, d, author, gid) {
    if (byGid('comments', gid)) return OK;
    if (q.get('SELECT 1 FROM p2p_gone WHERE gid = ?', gid)) return SKIP;
    const text = str(d.text, 4000);
    if (!text) return SKIP;
    const { row, res } = target(d.target, ['post', 'photo', 'video']);
    if (!row) return res;
    const type = d.target.type;
    const { id: cid } = q.run('INSERT INTO comments(target_type, target_id, author_id, text, created_at, gid) VALUES (?, ?, ?, ?, ?, ?)',
      type, row.id, author.id, text, sec(e.t), gid);
    const m = commentModerators(type, row.id);
    const notified = new Set([author.id]);
    for (const uid of m ? [m.author, m.owner] : []) {
      if (notified.has(uid)) continue;
      notified.add(uid);
      notify(uid, author.id, 'comment', type, row.id, text);
    }
    const reply = d.reply && userByP2p(d.reply);
    if (reply && !notified.has(reply.id)) notify(reply.id, author.id, 'reply', type, row.id, text);
    return cid ? OK : SKIP;
  },

  comment_del(e, d, author) {
    const c = byGid('comments', d.gid);
    if (!c) {
      const res = missing(d.gid);
      if (res !== WAIT && isGid(d.gid)) gone(d.gid);
      return res === WAIT ? WAIT : OK;
    }
    const m = commentModerators(c.target_type, c.target_id);
    if (c.author_id !== author.id && !m?.mods.includes(author.id)) return SKIP;
    q.run('DELETE FROM comments WHERE id = ?', c.id);
    q.run("DELETE FROM likes WHERE target_type = 'comment' AND target_id = ?", c.id);
    gone(d.gid);
    return OK;
  },

  like(e, d, author) {
    const { row, res } = target(d.target, ['post', 'photo', 'video', 'comment']);
    if (!row) return res;
    const { changes } = q.run('INSERT OR IGNORE INTO likes(target_type, target_id, user_id, created_at) VALUES (?, ?, ?, ?)', d.target.type, row.id, author.id, sec(e.t));
    if (d.target.type === 'post') {
      const reaction = REACTIONS.includes(d.reaction) ? d.reaction : REACTIONS[0];
      q.run("UPDATE likes SET reaction = ? WHERE target_type = 'post' AND target_id = ? AND user_id = ?", reaction, row.id, author.id);
    }
    if (changes) notify(likeOwner(d.target.type, row), author.id, 'like', d.target.type, row.id);
    return OK;
  },

  unlike(e, d, author) {
    const { row, res } = target(d.target, ['post', 'photo', 'video', 'comment']);
    if (!row) return res === WAIT ? WAIT : OK;
    q.run('DELETE FROM likes WHERE target_type = ? AND target_id = ? AND user_id = ?', d.target.type, row.id, author.id);
    unnotify(author.id, 'like', d.target.type, row.id);
    return OK;
  },

  friend(e, d, author, gid) {
    if (!isPub(d.id)) return SKIP;
    if (newerFriendship(author.p2p_id, d.id, gid, e.t)) return OK;
    q.run('INSERT OR IGNORE INTO p2p_friends(id, friend) VALUES (?, ?)', author.p2p_id, d.id);
    if (!author.is_remote) {
      ownFriend(author, d.id, true); // запис з іншого свого пристрою
      return OK;
    }
    const local = q.get('SELECT u.* FROM users u JOIN p2p_local l ON l.user_id = u.id WHERE l.id_pub = ?', d.id);
    if (local) friendState(local, author, true);
    return OK;
  },

  unfriend(e, d, author, gid) {
    if (!isPub(d.id)) return SKIP;
    if (newerFriendship(author.p2p_id, d.id, gid, e.t)) return OK;
    q.run('DELETE FROM p2p_friends WHERE id = ? AND friend = ?', author.p2p_id, d.id);
    if (!author.is_remote) {
      ownFriend(author, d.id, false);
      return OK;
    }
    const local = q.get('SELECT u.* FROM users u JOIN p2p_local l ON l.user_id = u.id WHERE l.id_pub = ?', d.id);
    if (local) {
      // скасована заявка чи розірвана дружба
      q.run('DELETE FROM friend_requests WHERE from_id = ? AND to_id = ?', author.id, local.id);
      friendState(local, author, false);
      pushCounters(local.id);
    }
    return OK;
  },
};

Object.assign(handlers, {
  /** Новий пристрій особи: { name, by? } — by — пристрій, який його приєднав (той віддасть йому історію повідомлень). */
  device(e, d, author, gid) {
    if (!author.is_remote && typeof d.by === 'string') events.emit('sibling', { userId: author.id, dev: gidDev(gid), by: d.by });
    return OK;
  },

  /**
   * Особа прибрала свій пристрій: { dev, seq } — його журнал приймаємо лише до запису seq, листи йому більше не шифруються,
   * його запити відхиляємо. Пише інший пристрій тієї самої особи — себе прибрати не можна.
   */
  device_del(e, d, author, gid) {
    if (!isPub(d.dev) || d.dev === gidDev(gid) || !Number.isSafeInteger(d.seq) || d.seq < 0) return SKIP;
    markRemoved(author.p2p_id, d.dev, d.seq, e.t);
    // що він дописав пізніше й що прийшло в цю саму синхронізацію, але ще не застосовано, — не застосовуємо
    q.run(`UPDATE p2p_entries SET state = ${SKIP} WHERE dev = ? AND seq > ? AND state = ${WAIT}
      AND dev IN (SELECT dev FROM p2p_journals WHERE id = ?)`, d.dev, removedUpto(d.dev, author.p2p_id), author.p2p_id);
    if (!author.is_remote) emit(author.id, 'p2p', {});
    return OK;
  },
});

function applyOne(row) {
  const author = q.get('SELECT * FROM users WHERE p2p_id = ?', row.ident);
  if (!author) return SKIP;
  const h = handlers[row.kind];
  if (!h) return UNKNOWN;
  const e = JSON.parse(row.body);
  if (!e.d || typeof e.d !== 'object') return SKIP;
  return h(e, e.d, author, `${row.dev}:${row.seq}`);
}

const BATCH = 5000;

/**
 * Записи, які ще чекають, — частинами. Прибрані пристрої — першими: те, що прибраний дописав пізніше, застосовувати вже
 * не треба (наступні частини читаємо вже після них).
 */
function* waiting() {
  const rows = (where, ...args) => q.all(`SELECT e.dev, e.seq, e.kind, e.body, j.id AS ident FROM p2p_entries e JOIN p2p_journals j ON j.dev = e.dev
    WHERE e.state = ${WAIT} AND ${where} ORDER BY e.dev, e.seq LIMIT ${BATCH}`, ...args);
  yield* rows("e.kind = 'device_del'");
  let last = { dev: '', seq: 0 };
  for (;;) {
    const page = rows("e.kind != 'device_del' AND (e.dev, e.seq) > (?, ?)", last.dev, last.seq);
    yield* page;
    if (page.length < BATCH) return;
    last = page.at(-1);
  }
}

/** Застосувати все отримане, що ще не застосовано. Повертає кількість застосованих записів. */
export function applyPending() {
  let total = 0;
  for (let pass = 0; pass < 20; pass++) {
    let progress = 0;
    for (const row of waiting()) {
      // попередній device_del міг уже відкинути цей
      if (row.kind === 'device_del' && q.val('SELECT state FROM p2p_entries WHERE dev = ? AND seq = ?', row.dev, row.seq) !== WAIT) continue;
      let res;
      try {
        res = tx(() => {
          const r = applyOne(row);
          if (r !== WAIT) q.run('UPDATE p2p_entries SET state = ? WHERE dev = ? AND seq = ?', r, row.dev, row.seq);
          return r;
        });
      } catch (err) {
        console.error(tr`P2P: не вдалося застосувати «${row.kind}»:`, err);
        q.run('UPDATE p2p_entries SET state = ? WHERE dev = ? AND seq = ?', SKIP, row.dev, row.seq);
        res = SKIP;
      }
      if (res !== WAIT) progress++;
      if (res === OK) total++;
    }
    if (!progress) break;
  }
  return total;
}

/** Після оновлення сервера записи невідомих раніше видів пробуємо ще раз. */
export function retryUnknown() {
  q.run(`UPDATE p2p_entries SET state = ${WAIT} WHERE state = ${UNKNOWN}`);
}
