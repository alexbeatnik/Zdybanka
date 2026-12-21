import fs from 'node:fs';
import path from 'node:path';
import { q } from './db.js';
import { profileStyle } from '../../web/js/profile-style.js';
import { UPLOAD_DIR } from './config.js';
import { now, mediaUrl, ids, removeUpload } from './util.js';
import { isConnected, emit, pushCounters } from './realtime.js';
import { waitOf } from './p2p/space.js';
import { stored, tr } from './i18n.js';

export const ONLINE_WINDOW = 5 * 60;

/** Друг з іншого вузла «онлайн», поки його вузол поруч: вузли перевіряють одне одного кожні 20 с. */
export const NEARBY_WINDOW = 90;

export function isOnline(u) {
  return isConnected(u.id) || now() - (u.last_seen || 0) < (u.is_remote ? NEARBY_WINDOW : ONLINE_WINDOW);
}

/* ---------- Користувачі ---------- */

const deleted = () => ({ id: 0, first_name: tr('Видалений'), last_name: tr('користувач'), name: tr('Видалений користувач'), avatar: null, online: false, sex: 0 });

export function brief(u) {
  if (!u) return deleted();
  return {
    id: u.id,
    first_name: u.first_name,
    last_name: u.last_name,
    name: `${u.first_name} ${u.last_name}`.trim(),
    avatar: mediaUrl(u.avatar),
    online: isOnline(u),
    sex: u.sex,
  };
}

export function profileCover(userId) {
  const row = q.get(`SELECT l.backdrop, l.frame, l.position, p.id, p.file
    FROM profile_layout l LEFT JOIN photos p ON p.id = l.cover_id AND p.owner_id = l.user_id
    WHERE l.user_id = ?`, userId);
  return { cover: mediaUrl(row?.file), cover_id: row?.id ?? null, style: profileStyle(row) };
}

export function saveCover(userId, photoId, style) {
  const { backdrop, frame, position } = profileStyle(style);
  q.run(`INSERT INTO profile_layout(user_id, cover_id, backdrop, frame, position) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id) DO UPDATE SET cover_id = excluded.cover_id, backdrop = excluded.backdrop,
    frame = excluded.frame, position = excluded.position`, userId, photoId, backdrop, frame, position);
}

export function getUser(id) {
  return q.get('SELECT * FROM users WHERE id = ?', id);
}

export function briefMap(list) {
  const map = new Map();
  if (!list.length) return map;
  for (const u of q.all('SELECT * FROM users WHERE id IN (SELECT value FROM json_each(?))', ids(list))) map.set(u.id, brief(u));
  return map;
}

export const THEMES = ['auto', 'light', 'dark'];
export const ACCENTS = ['teal', 'violet', 'coral', 'blue', 'rose'];

/** Власник пристрою — хто зареєструвався на ньому першим (найстарший адміністратор серед своїх людей). */
export function deviceOwnerId() {
  return q.val('SELECT id FROM users WHERE is_admin = 1 AND is_bot = 0 AND is_remote = 0 ORDER BY id LIMIT 1');
}

export function selfUser(u) {
  return {
    ...brief(u),
    login: u.login,
    is_admin: !!u.is_admin,
    is_owner: !!u.is_admin && u.id === deviceOwnerId(),
    theme: THEMES.includes(u.theme) ? u.theme : 'auto',
    accent: ACCENTS.includes(u.accent) ? u.accent : 'teal',
    status: u.status,
  };
}

export const PROFILE_FIELDS = [
  'first_name', 'last_name', 'sex', 'birthday', 'hometown', 'city', 'about', 'interests', 'activities',
  'music', 'movies', 'books', 'games', 'quotes', 'phone', 'site', 'school', 'university', 'job',
];

export function friendStatus(viewerId, userId) {
  if (viewerId === userId) return 'self';
  if (q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', viewerId, userId)) return 'friends';
  if (q.get('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?', viewerId, userId)) return 'requested';
  if (q.get('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?', userId, viewerId)) return 'incoming';
  return 'none';
}

export function areFriends(a, b) {
  return !!q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', a, b);
}

/* ---------- Хто що бачить на пристрої, яким користуються кілька людей ---------- */

// Дописи, фото, відео й музика друга з іншого пристрою лежать тут, бо з ним дружить хтось із людей цього пристрою.
// Решта людей пристрою бачить їх так само, як бачила б на своєму пристрої: лише якщо теж дружить із ним.

/** Люди з інших пристроїв, яких глядач не бачить, бо вони не його друзі. SQL; параметр — id глядача. */
const UNSEEN = `SELECT u.id FROM users u WHERE u.is_remote = 1
  AND NOT EXISTS (SELECT 1 FROM friends f WHERE f.user_id = ? AND f.friend_id = u.id)`;
const REMOTE = 'SELECT id FROM users WHERE is_remote = 1';

/** SQL: вміст людини col глядач бачить. Параметр — id глядача. */
export const seenSql = (col) => `${col} NOT IN (${UNSEEN})`;

/**
 * SQL: допис p глядач бачить — автора бачить, допис на стіні людини цього пристрою (його бачать усі, хто бачить
 * стіну) або новина каналу. Параметр — id глядача.
 */
export const postSeenSql = (p) => `(${p}.owner_type != 'user' OR ${p}.owner_id NOT IN (${REMOTE}) OR ${seenSql(`${p}.author_id`)})`;

/** Чий простір: стіна допису, власник фото чи відео; NULL — коментар (його вподобання видно лише за автором). */
const hostSql = (type, id) => `CASE ${type}
  WHEN 'post' THEN (SELECT CASE WHEN owner_type = 'user' THEN owner_id ELSE 0 END FROM posts WHERE id = ${id})
  WHEN 'photo' THEN (SELECT owner_id FROM photos WHERE id = ${id})
  WHEN 'video' THEN (SELECT owner_id FROM videos WHERE id = ${id}) END`;

/**
 * SQL: коментар чи вподобання людини who до об’єкта (type, id) глядач бачить — людину бачить або об’єкт
 * у просторі людини цього пристрою. Параметр — id глядача.
 */
export const reactionSeenSql = (who, type, id) => `(${seenSql(who)} OR ${hostSql(type, id)} NOT IN (${REMOTE}))`;

/** SQL: трек a глядач бачить — власника бачить або трек у музиці людини, яку бачить. Параметри — id глядача двічі. */
export const audioSeenSql = (a) => `(${seenSql(`${a}.owner_id`)}
  OR EXISTS (SELECT 1 FROM user_audios ua WHERE ua.audio_id = ${a}.id AND ${seenSql('ua.user_id')}))`;

/** Чи бачить viewerId вміст людини ownerId: свій, людей цього пристрою, а людей з інших пристроїв — лише друзів. */
export function canSeeRemote(viewerId, ownerId) {
  if (!ownerId || ownerId === viewerId) return true;
  return !q.get(`SELECT 1 FROM users u WHERE u.id = ? AND u.is_remote = 1
    AND NOT EXISTS (SELECT 1 FROM friends f WHERE f.user_id = ? AND f.friend_id = u.id)`, ownerId, viewerId);
}

export function canSeePost(viewerId, p) {
  return !!p && (p.owner_type !== 'user' || !isRemoteUser(p.owner_id) || canSeeRemote(viewerId, p.author_id));
}

const ATTACHED = {
  photo: 'p.photo_id = ? OR p.id IN (SELECT post_id FROM post_photos WHERE photo_id = ?)',
  video: 'p.video_id = ? OR p.video_id = ?',
  audio: 'p.audio_id = ? OR p.audio_id = ?',
};

/** Фото, відео чи трек (kind): власника бачить, воно в дописі, який бачить, а трек — ще й у музиці людини, яку бачить. */
export function canSeeMedia(viewerId, kind, row) {
  if (!row) return false;
  if (canSeeRemote(viewerId, row.owner_id)) return true;
  if (q.get(`SELECT 1 FROM posts p WHERE (${ATTACHED[kind]}) AND ${postSeenSql('p')} LIMIT 1`, row.id, row.id, viewerId)) return true;
  return kind === 'audio' && !!q.get(`SELECT 1 FROM user_audios ua WHERE ua.audio_id = ? AND ${seenSql('ua.user_id')} LIMIT 1`, row.id, viewerId);
}

/** Чи бачить глядач об’єкт коментарів і вподобань: post, photo, video чи comment. */
export function canSeeTarget(viewerId, type, id) {
  if (type === 'post') return canSeePost(viewerId, q.get('SELECT * FROM posts WHERE id = ?', id));
  if (type === 'photo' || type === 'video') return canSeeMedia(viewerId, type, q.get(`SELECT * FROM ${type}s WHERE id = ?`, id));
  if (type === 'comment') {
    const c = q.get('SELECT * FROM comments WHERE id = ?', id);
    return !!c && canSeeTarget(viewerId, c.target_type, c.target_id)
      && !!q.get(`SELECT 1 FROM comments c WHERE c.id = ? AND ${reactionSeenSql('c.author_id', 'c.target_type', 'c.target_id')}`, id, viewerId);
  }
  return false;
}

/** Людина з іншого пристрою, яка не друг глядача: її профіль — лише ім’я й аватарка. */
export const hiddenProfile = (viewerId, u) => !!u?.is_remote && !canSeeRemote(viewerId, u.id);

/* ---------- Лічильники та сповіщення ---------- */

export function counters(uid) {
  return {
    messages: q.val('SELECT COUNT(*) FROM messages WHERE to_id = ? AND is_read = 0 AND del_to = 0', uid)
      + q.val(`SELECT COALESCE(SUM(CASE WHEN m.state = 'invited' THEN 1 ELSE (
          SELECT COUNT(*) FROM chat_lines l WHERE l.chat_id = m.chat_id AND l.id > m.last_read
          AND l.version > m.since_version AND l.author != m.token) END), 0)
        FROM chat_members m WHERE m.user_id = ? AND m.state IN ('active','invited')`, uid),
    friends: q.val('SELECT COUNT(*) FROM friend_requests WHERE to_id = ?', uid),
    notifications: q.val('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND is_read = 0', uid),
  };
}

export { pushCounters };

export function notify(userId, actorId, type, objectType = '', objectId = 0, text = '') {
  if (!userId || userId === actorId) return;
  // друзі з інших вузлів отримують сповіщення на своїх вузлах
  if (q.val('SELECT is_remote FROM users WHERE id = ?', userId)) return;
  if (type === 'like') {
    // не дублюємо однакові вподобання
    q.run('DELETE FROM notifications WHERE user_id = ? AND actor_id = ? AND type = ? AND object_type = ? AND object_id = ?', userId, actorId, type, objectType, objectId);
  }
  q.run(
    'INSERT INTO notifications(user_id, actor_id, type, object_type, object_id, text, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    userId, actorId, type, objectType, objectId, String(text).slice(0, 300), now(),
  );
  emit(userId, 'notification', { type, actor: brief(getUser(actorId)), object_type: objectType, object_id: objectId, text: String(text).slice(0, 300) });
  pushCounters(userId);
}

export function unnotify(actorId, type, objectType, objectId) {
  q.run('DELETE FROM notifications WHERE actor_id = ? AND type = ? AND object_type = ? AND object_id = ?', actorId, type, objectType, objectId);
}

/* ---------- Медіа ---------- */

export function serPhoto(p) {
  if (!p) return null;
  return { id: p.id, url: mediaUrl(p.file), album_id: p.album_id, owner_id: p.owner_id, caption: p.caption, width: p.width, height: p.height, created_at: p.created_at };
}

/** Файл прийшов від друга з іншого вузла (лежить за хешем). */
export const fromFriend = (rel) => !!rel?.startsWith('p2p/');

/** Людина з іншого вузла (друг): її відео й треки змінює лише вона сама — у себе. Свої з іншого свого пристрою — можна. */
export const isRemoteUser = (id) => !!q.val('SELECT is_remote FROM users WHERE id = ?', id);

/** Файл від друга з іншого вузла (p2p/<хеш>) ще не докачано — не показуємо битою картинкою. */
const arrived = (rel) => !rel?.startsWith('p2p/') || fs.existsSync(path.join(UPLOAD_DIR, rel));

// Обчислюємо ознаки для всього списку до серіалізації, включно з недокачаними файлами.
export function loadMediaFlags(rows) {
  if (!rows.length) return;
  const remote = new Set(q.all('SELECT id FROM users WHERE is_remote = 1 AND id IN (SELECT value FROM json_each(?))',
    ids(rows.map((r) => r.owner_id))).map((u) => u.id));
  const files = rows.filter((r) => r.status === 'fetch').map((r) => r.file);
  const held = waitOf(files);
  for (const row of rows) {
    row.remote = remote.has(row.owner_id);
    row.wait = held.get(row.file) || '';
  }
}

export const videoThumbUrl = (thumb) => arrived(thumb) ? mediaUrl(thumb) : null;

/**
 * Відео чи трек з іншого пристрою, якого тут ще немає, і чому: held — завантажиться, лише якщо попросити («Завантажити»);
 * ask — бо це відео чи трек друга, а пристрій сам їх не завантажує; інакше — бо не вмістилося в місце на пристрої.
 */
function held(m) {
  const wait = m.status === 'fetch' ? m.wait ?? (waitOf([m.file]).get(m.file) || '') : '';
  return { held: !!wait, ask: wait === 'ask' };
}

export function serVideo(v) {
  if (!v) return null;
  return {
    id: v.id, owner_id: v.owner_id, title: stored(v.title), description: v.description, url: mediaUrl(v.file), thumb: videoThumbUrl(v.thumb),
    duration: v.duration, views: v.views, created_at: v.created_at, status: v.status || 'ready', size: v.size || 0,
    remote: v.remote ?? isRemoteUser(v.owner_id), // відео друга з іншого вузла: змінити його може лише він сам
    ...held(v),
  };
}

export function serAudio(a, added = false) {
  if (!a) return null;
  return {
    id: a.id, owner_id: a.owner_id, artist: stored(a.artist), title: stored(a.title), album: a.album, track_no: a.track_no, cover: mediaUrl(a.cover), url: mediaUrl(a.file), duration: a.duration,
    created_at: a.created_at, added: !!added, status: a.status || 'ready', size: a.size || 0, remote: a.remote ?? isRemoteUser(a.owner_id),
    ...held(a),
  };
}

export function addedAudioSet(viewerId, audioIds) {
  if (!audioIds.length) return new Set();
  return new Set(q.all('SELECT audio_id FROM user_audios WHERE user_id = ? AND audio_id IN (SELECT value FROM json_each(?))', viewerId, ids(audioIds)).map((r) => r.audio_id));
}

/* ---------- Канали Telegram (зберігаються в communities з kind = 'channel') ---------- */

export function communityBrief(c) {
  if (!c) return { id: 0, name: tr('Видалений канал'), avatar: null, kind: 'channel' };
  return { id: c.id, name: c.name, avatar: mediaUrl(c.avatar), kind: c.kind };
}

/* ---------- Лайки та коментарі ---------- */

/** Скільки вподобань об’єкта бачить глядач (без людей з інших пристроїв, яких він не бачить). */
export const likesCount = (type, id, viewerId) => q.val(`SELECT COUNT(*) FROM likes l WHERE l.target_type = ? AND l.target_id = ?
  AND ${reactionSeenSql('l.user_id', 'l.target_type', 'l.target_id')}`, type, id, viewerId);

export function likeInfo(type, id, viewerId) {
  return {
    likes: likesCount(type, id, viewerId),
    liked: !!q.get('SELECT 1 FROM likes WHERE target_type = ? AND target_id = ? AND user_id = ?', type, id, viewerId),
  };
}

function serComment(c, users, viewer, ownerIds) {
  return {
    id: c.id,
    author: users.get(c.author_id) || brief(null),
    text: c.text,
    created_at: c.created_at,
    can_delete: c.author_id === viewer.id || ownerIds.includes(viewer.id) || !!viewer.is_admin,
  };
}

/** Усі коментарі до об'єкта (ownerIds — хто ще може видаляти коментарі). */
export function listComments(type, targetId, viewer, ownerIds = []) {
  const rows = q.all(`SELECT * FROM comments c WHERE c.target_type = ? AND c.target_id = ?
    AND ${reactionSeenSql('c.author_id', 'c.target_type', 'c.target_id')} ORDER BY c.id`, type, targetId, viewer.id);
  const users = briefMap(rows.map((c) => c.author_id));
  return rows.map((c) => serComment(c, users, viewer, ownerIds));
}

/** Хто може модерувати коментарі до об'єкта. */
export function commentModerators(type, targetId) {
  if (type === 'post') {
    const p = q.get('SELECT * FROM posts WHERE id = ?', targetId);
    if (!p) return null;
    const list = [p.author_id];
    if (p.owner_type === 'user') list.push(p.owner_id);
    return { owner: p.owner_type === 'user' ? p.owner_id : p.author_id, mods: list, author: p.author_id };
  }
  const table = type === 'photo' ? 'photos' : type === 'video' ? 'videos' : null;
  if (!table) return null;
  const o = q.get(`SELECT owner_id FROM ${table} WHERE id = ?`, targetId);
  if (!o) return null;
  return { owner: o.owner_id, mods: [o.owner_id], author: o.owner_id };
}

export function deleteTargetExtras(type, id) {
  q.run('DELETE FROM comments WHERE target_type = ? AND target_id = ?', type, id);
  q.run('DELETE FROM likes WHERE target_type = ? AND target_id = ?', type, id);
  q.run('DELETE FROM notifications WHERE object_type = ? AND object_id = ?', type, id);
}

/* ---------- Записи на стіні ---------- */

export const POST_SQL = `SELECT p.*,
  (SELECT COUNT(*) FROM likes l WHERE l.target_type = 'post' AND l.target_id = p.id) AS likes_count,
  EXISTS(SELECT 1 FROM likes l WHERE l.target_type = 'post' AND l.target_id = p.id AND l.user_id = ?) AS liked,
  (SELECT COUNT(*) FROM comments c WHERE c.target_type = 'post' AND c.target_id = p.id) AS comments_count,
  (SELECT COUNT(*) FROM posts r WHERE r.repost_id = p.id) AS reposts_count
FROM posts p`;

export function postReactions(postIds, viewerId) {
  const result = new Map();
  for (const row of q.all(`SELECT target_id, reaction, COUNT(*) AS n, MAX(user_id = ?) AS mine
    FROM likes l WHERE target_type = 'post' AND target_id IN (SELECT value FROM json_each(?))
      AND ${reactionSeenSql('l.user_id', 'l.target_type', 'l.target_id')}
    GROUP BY target_id, reaction ORDER BY n DESC, reaction`, viewerId, ids(postIds), viewerId)) {
    const entry = result.get(row.target_id) || { reactions: [], reaction: null };
    if (row.mine) entry.reaction = row.reaction;
    entry.reactions.push({ emoji: row.reaction, count: row.n });
    result.set(row.target_id, entry);
  }
  return result;
}

export function hydratePosts(rows, viewer, { commentsLimit = 3 } = {}) {
  if (!rows.length) return [];
  const repostIds = rows.filter((r) => r.repost_id).map((r) => r.repost_id);
  // допис друга іншої людини пристрою, якого глядач не бачить, у репості — «недоступний», як і на своєму пристрої
  const originals = repostIds.length ? q.all(`${POST_SQL} WHERE p.id IN (SELECT value FROM json_each(?)) AND ${postSeenSql('p')}`,
    viewer.id, ids(repostIds), viewer.id) : [];
  const unseen = new Set(repostIds.length ? q.all(`SELECT id FROM posts p WHERE p.id IN (SELECT value FROM json_each(?)) AND NOT ${postSeenSql('p')}`,
    ids(repostIds), viewer.id).map((p) => p.id) : []);
  const origMap = new Map(originals.map((p) => [p.id, p]));
  const all = [...rows, ...originals];

  const seenComment = reactionSeenSql('c.author_id', 'c.target_type', 'c.target_id');
  let comments = [];
  if (commentsLimit > 0) {
    comments = q.all(
      `SELECT * FROM (
         SELECT c.*, ROW_NUMBER() OVER (PARTITION BY c.target_id ORDER BY c.id DESC) AS rn
         FROM comments c WHERE c.target_type = 'post' AND c.target_id IN (SELECT value FROM json_each(?)) AND ${seenComment}
       ) WHERE rn <= ? ORDER BY id`,
      ids(rows.map((r) => r.id)), viewer.id, commentsLimit,
    );
  } else if (commentsLimit < 0) {
    comments = q.all(`SELECT * FROM comments c WHERE c.target_type = 'post' AND c.target_id IN (SELECT value FROM json_each(?)) AND ${seenComment} ORDER BY c.id`,
      ids(rows.map((r) => r.id)), viewer.id);
  }
  // скільки коментарів глядач бачить (без людей з інших пристроїв, яких він не бачить)
  const commentsCount = new Map(q.all(`SELECT c.target_id, COUNT(*) AS n FROM comments c
    WHERE c.target_type = 'post' AND c.target_id IN (SELECT value FROM json_each(?)) AND ${seenComment} GROUP BY c.target_id`,
  ids(all.map((p) => p.id)), viewer.id).map((r) => [r.target_id, r.n]));

  const userIds = [];
  const communityIds = [];
  for (const p of all) {
    userIds.push(p.author_id);
    if (p.owner_type === 'user') userIds.push(p.owner_id);
    else communityIds.push(p.owner_id);
  }
  for (const c of comments) userIds.push(c.author_id);
  const users = briefMap(userIds);

  const communities = new Map();
  if (communityIds.length) {
    for (const c of q.all('SELECT * FROM communities WHERE id IN (SELECT value FROM json_each(?))', ids(communityIds))) communities.set(c.id, c);
  }

  const fetchMap = (table, list) => {
    const m = new Map();
    if (list.length) for (const r of q.all(`SELECT * FROM ${table} WHERE id IN (SELECT value FROM json_each(?))`, ids(list))) m.set(r.id, r);
    return m;
  };
  const postIds = all.map((p) => p.id);
  const reactions = postReactions(postIds, viewer.id);
  const saved = new Map(q.all('SELECT post_id, collection_id FROM bookmarks WHERE user_id = ? AND post_id IN (SELECT value FROM json_each(?))',
    viewer.id, ids(postIds)).map((r) => [r.post_id, r.collection_id]));
  const more = new Map();
  for (const { post_id, photo_id } of q.all('SELECT * FROM post_photos WHERE post_id IN (SELECT value FROM json_each(?)) ORDER BY photo_id', ids(postIds))) {
    if (!more.has(post_id)) more.set(post_id, []);
    more.get(post_id).push(photo_id);
  }
  const photoIds = (p) => [p.photo_id, ...(more.get(p.id) || [])].filter(Boolean);
  const photos = fetchMap('photos', all.flatMap(photoIds));
  const videos = fetchMap('videos', all.map((p) => p.video_id).filter(Boolean));
  const audios = fetchMap('audios', all.map((p) => p.audio_id).filter(Boolean));
  loadMediaFlags([...videos.values(), ...audios.values()]);
  const added = addedAudioSet(viewer.id, [...audios.keys()]);

  const commentsBy = new Map();
  for (const c of comments) {
    if (!commentsBy.has(c.target_id)) commentsBy.set(c.target_id, []);
    commentsBy.get(c.target_id).push(c);
  }

  const ser = (p, nested) => {
    const isOwnerUser = p.owner_type === 'user';
    const owner = isOwnerUser
      ? { type: 'user', ...(users.get(p.owner_id) || brief(null)) }
      : { type: 'community', ...communityBrief(communities.get(p.owner_id)) };
    const mods = [p.author_id];
    if (isOwnerUser) mods.push(p.owner_id);
    let repost = null;
    if (p.repost_id && !nested) {
      const o = origMap.get(p.repost_id);
      repost = o ? ser(o, true) : unseen.has(p.repost_id) ? { id: p.repost_id, hidden: true } : { id: p.repost_id, deleted: true };
    }
    const reacted = reactions.get(p.id);
    const a = p.audio_id && audios.get(p.audio_id);
    return {
      id: p.id,
      owner_type: p.owner_type,
      owner_id: p.owner_id,
      owner,
      author: users.get(p.author_id) || brief(null),
      text: p.text,
      created_at: p.created_at,
      // пост із Telegram: показуємо від імені каналу й даємо посилання на оригінал
      as_owner: !!p.ext_id,
      source: p.ext_id && p.ext_id.startsWith('tg:') ? `https://t.me/${p.ext_id.slice(3)}` : null,
      pinned: !!p.pinned,
      bookmarked: saved.has(p.id),
      collection_id: saved.get(p.id),
      ...reacted,
      photos: photoIds(p).map((id) => serPhoto(photos.get(id))).filter(Boolean),
      photo: serPhoto(photos.get(photoIds(p)[0])),
      video: serVideo(p.video_id && videos.get(p.video_id)),
      audio: a ? serAudio(a, added.has(a.id)) : null,
      repost,
      likes: reacted ? reacted.reactions.reduce((sum, r) => sum + r.count, 0) : 0,
      liked: !!p.liked,
      comments_count: commentsCount.get(p.id) || 0,
      reposts: p.reposts_count,
      comments: nested ? [] : (commentsBy.get(p.id) || []).map((c) => serComment(c, users, viewer, mods)),
      can_delete: mods.includes(viewer.id) || !!viewer.is_admin,
    };
  };
  return rows.map((p) => ser(p, false));
}

/** Повністю видалити запис з усіма коментарями та лайками. */
export function deletePost(post) {
  const attached = q.all('SELECT photo_id FROM post_photos WHERE post_id = ?', post.id);
  deleteTargetExtras('post', post.id);
  q.run('DELETE FROM posts WHERE id = ?', post.id);
  // фото, завантажене прямо на стіну, видаляємо разом із записом
  for (const photoId of [post.photo_id, ...attached.map((r) => r.photo_id)].filter(Boolean)) {
    const ph = q.get("SELECT p.* FROM photos p JOIN albums a ON a.id = p.album_id WHERE p.id = ? AND a.kind = 'wall'", photoId);
    if (ph && !q.get('SELECT 1 FROM posts WHERE photo_id = ?', ph.id) && !q.get('SELECT 1 FROM post_photos WHERE photo_id = ?', ph.id)) deletePhoto(ph);
  }
}

/**
 * Прибрати файл, на який більше ніщо не посилається. Файл від друга (p2p/<хеш>) може бути
 * водночас у кількох записах (те саме фото чи відео від різних людей) — тоді лишається.
 */
export function removeFile(rel) {
  if (!rel) return;
  if (rel.startsWith('p2p/')) {
    const used = q.get(`SELECT 1 FROM photos WHERE file = ?1 UNION ALL SELECT 1 FROM users WHERE avatar = ?1
      UNION ALL SELECT 1 FROM videos WHERE file = ?1 OR thumb = ?1 UNION ALL SELECT 1 FROM audios WHERE file = ?1 LIMIT 1`, rel);
    if (used) return;
    q.run('DELETE FROM p2p_need WHERE file = ?', rel);
    removeUpload(`${rel}.part`);
  }
  q.run('DELETE FROM p2p_blobs WHERE file = ?', rel);
  removeUpload(rel);
}

export function deletePhoto(photo) {
  deleteTargetExtras('photo', photo.id);
  q.run('UPDATE users SET avatar = NULL, avatar_photo_id = NULL WHERE avatar_photo_id = ?', photo.id);
  q.run('DELETE FROM photos WHERE id = ?', photo.id);
  removeFile(photo.file);
}

export function deleteVideo(video) {
  deleteTargetExtras('video', video.id);
  q.run('DELETE FROM videos WHERE id = ?', video.id);
  removeFile(video.file);
  removeFile(video.thumb);
}

export function deleteAudio(audio) {
  q.run('DELETE FROM audios WHERE id = ?', audio.id);
  removeFile(audio.file);
  if (audio.cover) removeUpload(audio.cover);
}

/** Системний альбом користувача ('profile' або 'wall'), створюється при першій потребі. */
export function systemAlbum(userId, kind) {
  const a = q.get('SELECT * FROM albums WHERE owner_id = ? AND kind = ?', userId, kind);
  if (a) return a;
  const title = kind === 'profile' ? 'Фотографії з профілю' : 'Фотографії на стіні'; // i18n-skip
  const t = now();
  const { id } = q.run('INSERT INTO albums(owner_id, title, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', userId, title, kind, t, t);
  return q.get('SELECT * FROM albums WHERE id = ?', id);
}
