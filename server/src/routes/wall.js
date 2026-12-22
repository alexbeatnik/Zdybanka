import { Router } from 'express';
import { db, q, tx } from '../db.js';
import { requireAuth } from '../auth.js';
import {
  POST_SQL, hydratePosts, postReactions, deletePost, getUser, notify, unnotify, listComments,
  commentModerators, briefMap, systemAlbum, canSeePost, canSeeTarget, canSeeMedia, hiddenProfile, postSeenSql, reactionSeenSql, likesCount,
} from '../models.js';
import { REACTIONS } from '../../../web/js/reactions.js';
import { photoUpload, rel } from '../upload.js';
import { now, str, int, fail, page } from '../util.js';
import { config } from '../config.js';
import { record, p2pIdOf, sharePin, keepAvatar } from '../p2p/store.js';
import { sharePost } from '../p2p/share.js';
import { noteChannel } from '../p2p/channels.js';
import { refreshNews, telegramVideo, purgeRead, deleteReadOn } from '../telegram.js';
import { tr } from '../i18n.js';

const r = Router();
r.use(requireAuth);

const POST_MAX = 10000;

// «Новини» вперемішку: місце поста — хеш його номера й числа seed. Той самий seed — той самий порядок від сторінки
// до сторінки (offset), новий seed («Перемішати») — новий порядок
db.function('news_mix', { deterministic: true }, (id, seed) => {
  let h = (Number(id) ^ Math.imul(Number(seed) | 0, 0x9e3779b1)) >>> 0;
  h = Math.imul(h ^ (h >>> 16), 0x85ebca6b);
  h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
  return (h ^ (h >>> 16)) >>> 0;
});

/** Допис, який бачить глядач viewer (без нього — будь-який: так його шукають ті, хто й так може його змінити). */
function loadPost(id, viewer) {
  const p = q.get('SELECT * FROM posts WHERE id = ?', int(id));
  if (!p || (viewer && !canSeePost(viewer.id, p))) fail(404, tr('Запис не знайдено'));
  return p;
}

/** Стіна користувача. Стіну друга іншої людини пристрою бачать лише його друзі. */
r.get('/wall', (req, res) => {
  const ownerId = int(req.query.owner_id);
  const { offset, limit } = page(req, 10, 50);
  if (hiddenProfile(req.user.id, getUser(ownerId))) return res.json({ count: 0, items: [], hidden: true });
  const where = `p.owner_type = 'user' AND p.owner_id = ? AND ${postSeenSql('p')}`;
  const total = q.val(`SELECT COUNT(*) FROM posts p WHERE ${where}`, ownerId, req.user.id);
  const pinned = q.val('SELECT pinned_id FROM profile_layout WHERE user_id = ?', ownerId) || 0;
  const rows = q.all(`${POST_SQL} WHERE ${where} ORDER BY p.id = ? DESC, p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`, req.user.id, ownerId, req.user.id, pinned, limit, offset);
  for (const row of rows) row.pinned = row.id === pinned;
  res.json({ count: total, items: hydratePosts(rows, req.user) });
});

/** Стрічка: записи друзів, мої й новини каналів, на які я підписаний. */
r.get('/feed', (req, res) => {
  const { offset, limit } = page(req, 10, 50);
  const me = req.user.id;
  const { filter } = req.query;
  const friends = 'p.author_id IN (SELECT friend_id FROM friends WHERE user_id = ?)';
  let where = `(p.author_id = ? OR ${friends}
    OR (p.owner_type = 'community' AND p.owner_id IN (SELECT community_id FROM community_members WHERE user_id = ?))
    OR (p.owner_type = 'user' AND p.owner_id = ?))`;
  let args = [me, me, me, me];
  if (filter === 'friends' || filter === 'mine') {
    where = filter === 'friends' ? friends : 'p.author_id = ?';
    args = [me];
  } else if (filter === 'media') {
    const media = (alias) => `(${alias}.photo_id IS NOT NULL OR ${alias}.video_id IS NOT NULL OR ${alias}.audio_id IS NOT NULL)`;
    where += ` AND (${media('p')} OR EXISTS (SELECT 1 FROM posts o WHERE o.id = p.repost_id AND ${media('o')}))`;
  }
  const rows = q.all(
    `${POST_SQL} WHERE ${where} ORDER BY p.created_at DESC, p.id DESC LIMIT ? OFFSET ?`,
    me, ...args, limit, offset,
  );
  res.json({ items: hydratePosts(rows, req.user) });
});

/**
 * Непрочитана новина p для людини ?1: новіша за «Позначити прочитаним» у її каналі й не прогорнута в «Новинах».
 */
const UNREAD_SQL = `p.id > COALESCE((SELECT last_id FROM news_read WHERE user_id = ?1 AND channel_id = p.owner_id), 0)
  AND NOT EXISTS (SELECT 1 FROM news_seen s WHERE s.user_id = ?1 AND s.post_id = p.id)`;

/** Скільки непрочитаних новин у людини userId — { id каналу: кількість }. */
function unreadCounts(userId) {
  return Object.fromEntries(q.all(`SELECT p.owner_id, COUNT(*) AS n FROM posts p
    WHERE p.owner_type = 'community' AND p.ext_id IS NOT NULL AND ${UNREAD_SQL} GROUP BY p.owner_id`, userId).map((r) => [r.owner_id, r.n]));
}

/**
 * Новини з Telegram-каналів: усі разом або ?channel=<id каналу>; ?order=random&seed=<число> — вперемішку;
 * ?unread=1 — лише непрочитані. Наступні сторінки — ?after=<id останнього показаного> (і ?after_t=<його created_at>
 * для «спершу нові»): прочитане тим часом не зсуває сторінок, як зсувало б offset.
 */
r.get('/news', (req, res) => {
  const { offset, limit } = page(req, 10, 50);
  const channel = int(req.query.channel);
  const random = req.query.order === 'random';
  const seed = Math.abs(int(req.query.seed)) % 2 ** 31;
  const after = int(req.query.after);
  const firstPage = !offset && !after;
  // «Видаляти прочитані»: прочитане (тут чи кимось іншим на пристрої) зникає, щойно «Новини» відкривають знову
  if (firstPage) purgeRead();
  const channels = q.all(
    `SELECT t.username, t.title, c.id, c.name, c.avatar,
       EXISTS(SELECT 1 FROM community_members m WHERE m.community_id = c.id AND m.user_id = ?) AS subscribed
     FROM tg_channels t JOIN communities c ON c.id = t.community_id ORDER BY t.added_at, t.username`, req.user.id,
  );
  if (firstPage) {
    const unread = unreadCounts(req.user.id);
    for (const c of channels) c.unread = unread[c.id] || 0;
  }
  const allowed = channels.map((c) => c.id);
  const onlyUnread = req.query.unread === '1';
  const ownerIds = channel ? allowed.filter((id) => id === channel) : allowed;
  const cursor = !after ? '' : random ? 'AND (news_mix(p.id, ?3), p.id) > (news_mix(?4, ?3), ?4)' : 'AND (p.created_at, p.id) < (?5, ?4)';
  const rows = ownerIds.length ? q.all(
    `${POST_SQL} WHERE p.owner_type = 'community' AND p.owner_id IN (SELECT value FROM json_each(?2)) AND p.ext_id IS NOT NULL
     ${onlyUnread ? `AND ${UNREAD_SQL}` : ''} ${cursor}
     ORDER BY ${random ? 'news_mix(p.id, ?3), p.id' : 'p.created_at DESC, p.id DESC'} LIMIT ?6 OFFSET ?7`,
    req.user.id, JSON.stringify(ownerIds), seed, after, int(req.query.after_t), limit, after ? 0 : offset,
  ) : [];
  // які з показаних ще не прочитані — застосунок позначає їх і рахує, прогорнуті
  const unreadIds = new Set(rows.length ? q.all(`SELECT p.id FROM posts p WHERE p.id IN (SELECT value FROM json_each(?2)) AND ${UNREAD_SQL}`,
    req.user.id, JSON.stringify(rows.map((p) => p.id))).map((p) => p.id) : []);
  res.json({
    channels: firstPage ? channels.map((c) => ({ id: c.id, name: c.name, unread: c.unread, username: c.username, avatar: c.avatar ? `/media/${c.avatar}` : null, subscribed: !!c.subscribed })) : undefined,
    delete_read: firstPage ? deleteReadOn() : undefined,
    // канали, які ще жодного разу не завантажились (одразу після запуску сервера чи додавання)
    loading: config.telegram ? q.val("SELECT COUNT(*) FROM tg_channels WHERE enabled = 1 AND community_id IS NULL AND last_error = ''") : 0,
    items: hydratePosts(rows, req.user).map((p) => (unreadIds.has(p.id) ? { ...p, unread: true } : p)),
  });
});

/** Прогорнуті в «Новинах» пости ({ ids }) — прочитані; у відповіді — скільки непрочитаних тепер у кожному каналі. */
r.post('/news/seen', (req, res) => {
  const ids = [...new Set((Array.isArray(req.body?.ids) ? req.body.ids : []).map(Number))].filter((n) => Number.isInteger(n) && n > 0).slice(0, 500);
  if (ids.length) {
    q.run(`INSERT OR IGNORE INTO news_seen(user_id, post_id)
      SELECT ?1, p.id FROM posts p JOIN tg_channels t ON t.community_id = p.owner_id
      WHERE p.id IN (SELECT value FROM json_each(?2)) AND p.owner_type = 'community' AND p.ext_id IS NOT NULL AND ${UNREAD_SQL}`,
    req.user.id, JSON.stringify(ids));
  }
  res.json({ unread: unreadCounts(req.user.id) });
});

/** «Підвантажити нові»: забрати свіжі пости каналу channel (чи всіх) з Telegram зараз — { added, failed, wifi? }. */
r.post('/news/read', (req, res) => {
  const channel = int(req.body?.channel);
  if (channel < 0 || (req.body?.channel !== 0 && !channel)) fail(400, tr('Виберіть канал'));
  q.run(`INSERT INTO news_read(user_id, channel_id, last_id)
    SELECT ?, p.owner_id, MAX(p.id) FROM posts p JOIN tg_channels t ON t.community_id = p.owner_id
    WHERE p.owner_type = 'community' AND p.ext_id IS NOT NULL AND (? = 0 OR p.owner_id = ?)
    GROUP BY p.owner_id ON CONFLICT(user_id, channel_id) DO UPDATE SET last_id = excluded.last_id`,
    req.user.id, channel, channel);
  // прогорнуте до цієї позначки вже нічого не додає
  q.run(`DELETE FROM news_seen WHERE user_id = ?1 AND post_id IN (SELECT p.id FROM posts p
    JOIN news_read r ON r.user_id = ?1 AND r.channel_id = p.owner_id WHERE p.id <= r.last_id)`, req.user.id);
  res.json({ ok: true });
});

r.post('/news/refresh', async (req, res) => {
  if (!config.telegram) fail(409, tr('Новини з Telegram вимкнено на сервері'));
  res.json(await refreshNews(int((req.body || {}).channel)));
});

/** Відео поста з Telegram: сервер забирає його й дає адресу файлу — { url }. */
r.post('/news/:id/video', async (req, res) => {
  const p = loadPost(req.params.id);
  res.json({ url: `/media/${await telegramVideo(p)}` });
});

/** Підписка на канал: його новини з’являються ще й у стрічці. */
function loadChannel(id) {
  const c = q.get("SELECT c.*, t.username FROM communities c JOIN tg_channels t ON t.community_id = c.id WHERE c.id = ?", int(id));
  if (!c) fail(404, tr('Канал не знайдено'));
  return c;
}

r.post('/news/:id/subscribe', (req, res) => {
  const c = loadChannel(req.params.id);
  q.run("INSERT OR IGNORE INTO community_members(community_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)", c.id, req.user.id, now());
  noteChannel(req.user.id, c.username, { added: true, sub: true }); // підписка однакова на всіх пристроях людини
  res.json({ id: c.id, subscribed: true });
});

r.delete('/news/:id/subscribe', (req, res) => {
  const c = loadChannel(req.params.id);
  q.run("DELETE FROM community_members WHERE community_id = ? AND user_id = ? AND role = 'member'", c.id, req.user.id);
  noteChannel(req.user.id, c.username, { added: true, sub: false });
  res.json({ id: c.id, subscribed: false });
});

// Пошук за буквальним текстом. Сторінки стіни й новин загальнодоступні для зареєстрованих.
r.get('/search/content', (req, res) => {
  const term = str(req.query.q, 100).toLowerCase();
  if (!term) return res.json({ posts: [], news: [], messages: [] });
  const me = req.user.id;
  const { limit, offset } = page(req, 12, 50);
  const section = req.query.section;
  const include = (key) => !section || section === key;
  const posts = (news) => q.all(`SELECT p.id, p.created_at, p.text,
      CASE WHEN p.owner_type = 'community' THEN c.name ELSE u.first_name || ' ' || u.last_name END AS name
    FROM posts p JOIN users u ON u.id = p.author_id
    LEFT JOIN communities c ON p.owner_type = 'community' AND c.id = p.owner_id
    WHERE p.ext_id IS ${news ? 'NOT' : ''} NULL AND instr(ulower(p.text), ?) > 0 AND ${postSeenSql('p')}
    ORDER BY p.id DESC LIMIT ? OFFSET ?`, term, me, limit + 1, offset);
  const messages = include('messages') ? q.all(`SELECT id, created_at, text, CASE WHEN from_id = ? THEN to_id ELSE from_id END AS peer_id
    FROM messages WHERE ((from_id = ? AND del_from = 0) OR (to_id = ? AND del_to = 0))
      AND instr(ulower(text), ?) > 0 ORDER BY id DESC LIMIT ? OFFSET ?`, me, me, me, term, limit + 1, offset) : [];
  const peers = briefMap(messages.map((m) => m.peer_id));
  const snippet = (r) => {
    const at = Math.max(0, r.text.toLowerCase().indexOf(term) - 60);
    return { ...r, text: (at ? '…' : '') + r.text.slice(at, at + 200) + (r.text.length > at + 200 ? '…' : '') };
  };
  const results = { posts: include('posts') ? posts(false) : [], news: include('news') ? posts(true) : [], messages };
  const more = {};
  for (const [key, rows] of Object.entries(results)) {
    more[key] = rows.length > limit;
    results[key] = rows.slice(0, limit).map(snippet);
  }
  for (const m of results.messages) m.name = peers.get(m.peer_id)?.name;
  res.set('Cache-Control', 'private, no-store').json({ ...results, more });
});

r.put('/me/pin', async (req, res) => {
  const id = req.body?.post_id;
  if (id !== null) {
    const p = loadPost(id);
    if (p.owner_type !== 'user' || p.owner_id !== req.user.id) fail(403, tr('Закріплювати можна лише на своїй стіні'));
  }
  q.run(`INSERT INTO profile_layout(user_id, pinned_id) VALUES (?, ?)
    ON CONFLICT(user_id) DO UPDATE SET pinned_id = excluded.pinned_id`, req.user.id, int(id) || null);
  await sharePin(req.user.id, id === null ? null : q.get('SELECT * FROM posts WHERE id = ?', int(id)));
  res.json({ ok: true });
});

r.get('/bookmark-collections', (req, res) => {
  const uid = req.user.id;
  const counts = new Map(q.all(`SELECT b.collection_id, COUNT(*) AS n FROM bookmarks b JOIN posts p ON b.post_id = p.id
    WHERE b.user_id = ? AND ${postSeenSql('p')} GROUP BY b.collection_id`, uid, uid).map((r) => [r.collection_id, r.n]));
  const items = q.all('SELECT id, title FROM bookmark_collections WHERE user_id = ? ORDER BY id', uid);
  res.json({ items: items.map((c) => ({ ...c, count: counts.get(c.id) || 0 })), unfiled: counts.get(null) || 0 });
});

function requireCollection(uid, id) {
  if (!q.get('SELECT 1 FROM bookmark_collections WHERE user_id = ? AND id = ?', uid, id)) fail(404, tr('Колекцію не знайдено'));
}

function collectionTitle(req, except = 0) {
  const title = str(req.body?.title, 51).replace(/\s+/g, ' ');
  if (!title || title.length > 50) fail(400, tr('Вкажіть назву від 1 до 50 символів'));
  if (q.get('SELECT 1 FROM bookmark_collections WHERE user_id = ? AND ulower(title) = ? AND id != ?',
    req.user.id, title.toLowerCase(), except)) fail(409, tr('Колекція з такою назвою вже є'));
  return title;
}

r.post('/bookmark-collections', (req, res) => {
  const title = collectionTitle(req);
  const { id } = q.run('INSERT INTO bookmark_collections(user_id, title) VALUES (?, ?)', req.user.id, title);
  res.status(201).json({ id, title });
});

r.patch('/bookmark-collections/:id', (req, res) => {
  const id = int(req.params.id);
  requireCollection(req.user.id, id);
  const title = collectionTitle(req, id);
  q.run('UPDATE bookmark_collections SET title = ? WHERE id = ? AND user_id = ?', title, id, req.user.id);
  res.json({ id, title });
});

r.delete('/bookmark-collections/:id', (req, res) => {
  const id = int(req.params.id);
  requireCollection(req.user.id, id);
  q.run('DELETE FROM bookmark_collections WHERE id = ? AND user_id = ?', id, req.user.id);
  res.json({ ok: true });
});

r.patch('/posts/:id/bookmark', (req, res) => {
  const id = req.body?.collection_id;
  if (id !== null) {
    if (!Number.isSafeInteger(id) || id < 1) fail(400, tr('Оберіть колекцію'));
    requireCollection(req.user.id, id);
  }
  const p = loadPost(req.params.id, req.user);
  const result = q.run('UPDATE bookmarks SET collection_id = ? WHERE user_id = ? AND post_id = ?', id, req.user.id, p.id);
  if (!result.changes) fail(404, tr('Закладку не знайдено'));
  res.json({ collection_id: id });
});

r.get('/bookmarks', (req, res) => {
  const { offset, limit } = page(req, 10, 50);
  const args = [req.user.id, req.user.id, req.user.id];
  let filter = '';
  if (req.query.collection !== undefined) {
    if (req.query.collection === '0') filter += ' AND b.collection_id IS NULL';
    else {
      const id = int(req.query.collection);
      requireCollection(req.user.id, id);
      filter += ' AND b.collection_id = ?';
      args.push(id);
    }
  }
  const text = str(req.query.q, 100).toLowerCase();
  if (text) {
    filter += ' AND instr(ulower(p.text), ?) > 0';
    args.push(text);
  }
  const rows = q.all(`${POST_SQL} JOIN bookmarks b ON b.post_id = p.id
    WHERE b.user_id = ? AND ${postSeenSql('p')}${filter} ORDER BY b.created_at DESC, b.rowid DESC LIMIT ? OFFSET ?`,
    ...args, limit + 1, offset);
  res.json({ items: hydratePosts(rows.slice(0, limit), req.user), has_more: rows.length > limit });
});

r.post('/posts/:id/bookmark', (req, res) => {
  const p = loadPost(req.params.id, req.user);
  q.run('INSERT OR IGNORE INTO bookmarks(user_id, post_id, created_at) VALUES (?, ?, ?)', req.user.id, p.id, now());
  res.json({ bookmarked: true });
});

r.delete('/posts/:id/bookmark', (req, res) => {
  q.run('DELETE FROM bookmarks WHERE user_id = ? AND post_id = ?', req.user.id, int(req.params.id));
  res.json({ bookmarked: false });
});

r.get('/posts/:id', (req, res) => {
  const p = loadPost(req.params.id, req.user);
  const rows = q.all(`${POST_SQL} WHERE p.id = ?`, req.user.id, p.id);
  res.json(hydratePosts(rows, req.user, { commentsLimit: -1 })[0]);
});

/** Новий запис на стіні. multipart: text, owner_type, owner_id, video_id, audio_id, photo(файл) або photo_id */
r.post('/wall', photoUpload('photo', 'photos', 9), async (req, res) => {
  const b = req.body || {};
  const me = req.user;
  if (b.owner_type === 'community') fail(403, tr('У канал новини приходять автоматично з Telegram'));
  const ownerId = int(b.owner_id) || me.id;
  const text = str(b.text, POST_MAX);
  const owner = getUser(ownerId);
  if (!owner || hiddenProfile(me.id, owner)) fail(404, tr('Користувача не знайдено'));

  const files = req.files?.photo || [];
  // вкласти можна лише те, що бачиш сам
  const attach = (kind, id) => (int(id) && canSeeMedia(me.id, kind, q.get(`SELECT * FROM ${kind}s WHERE id = ?`, int(id))) ? int(id) : null);
  let photoId = attach('photo', b.photo_id);
  const videoId = attach('video', b.video_id);
  const audioId = attach('audio', b.audio_id);
  if (!text && !files.length && !photoId && !videoId && !audioId) fail(400, tr('Запис порожній'));

  const id = tx(() => {
    const t = now();
    const extra = [];
    if (files.length) {
      const album = systemAlbum(me.id, 'wall');
      for (const [i, file] of files.entries()) {
        const id = q.run('INSERT INTO photos(owner_id, album_id, file, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?)',
          me.id, album.id, rel(file), int([].concat(b.width)[i]), int([].concat(b.height)[i]), t).id;
        if (i === 0) photoId = id;
        else extra.push(id);
      }
      q.run('UPDATE albums SET updated_at = ? WHERE id = ?', t, album.id);
    }
    const postId = q.run("INSERT INTO posts(author_id, owner_type, owner_id, text, photo_id, video_id, audio_id, created_at) VALUES (?, 'user', ?, ?, ?, ?, ?, ?)",
      me.id, ownerId, text, photoId, videoId, audioId, t).id;
    for (const id of extra) q.run('INSERT INTO post_photos(post_id, photo_id) VALUES (?, ?)', postId, id);
    return postId;
  });

  if (ownerId !== me.id) notify(ownerId, me.id, 'wall_post', 'post', id, text);
  // друзям з інших вузлів (відео чи трек, які ще стискаються, — допис піде, коли вони будуть готові)
  await sharePost(id);
  const rows = q.all(`${POST_SQL} WHERE p.id = ?`, me.id, id);
  res.status(201).json(hydratePosts(rows, me)[0]);
});

r.delete('/posts/:id', async (req, res) => {
  const p = loadPost(req.params.id);
  const me = req.user;
  const allowed = p.author_id === me.id || me.is_owner
    || (p.owner_type === 'user' && p.owner_id === me.id);
  if (!allowed) fail(403, tr('Немає прав видалити цей запис'));
  await keepAvatar(p.author_id, () => tx(() => {
    deletePost(p);
    if (p.gid) q.run('INSERT OR IGNORE INTO p2p_gone(gid) VALUES (?)', p.gid);
  }));
  if (p.gid) await record(me.id, 'post_del', { gid: p.gid });
  res.json({ ok: true });
});

/** «Розповісти друзям» — репост на свою стіну. */
r.post('/posts/:id/repost', async (req, res) => {
  let p = loadPost(req.params.id, req.user);
  if (p.repost_id && !p.text && !p.photo_id && !p.video_id && !p.audio_id) {
    const orig = q.get('SELECT * FROM posts WHERE id = ?', p.repost_id);
    if (orig) p = canSeePost(req.user.id, orig) ? orig : fail(404, tr('Запис не знайдено'));
  }
  const me = req.user;
  if (q.get("SELECT 1 FROM posts WHERE author_id = ? AND owner_type = 'user' AND owner_id = ? AND repost_id = ?", me.id, me.id, p.id)) {
    fail(409, tr('Ви вже поділились цим записом'));
  }
  const text = str((req.body || {}).text, POST_MAX);
  const { id } = q.run("INSERT INTO posts(author_id, owner_type, owner_id, text, repost_id, created_at) VALUES (?, 'user', ?, ?, ?, ?)",
    me.id, me.id, text, p.id, now());
  notify(p.author_id, me.id, 'repost', 'post', p.id);
  if (p.gid) await record(me.id, 'post', { text, repost: p.gid }, (gid) => q.run('UPDATE posts SET gid = ? WHERE id = ?', gid, id));
  const rows = q.all(`${POST_SQL} WHERE p.id = ?`, me.id, id);
  res.status(201).json(hydratePosts(rows, me)[0]);
});

/* ---------- Коментарі ---------- */

const TARGETS = ['post', 'photo', 'video'];

r.get('/comments', (req, res) => {
  const type = String(req.query.type);
  const id = int(req.query.id);
  if (!TARGETS.includes(type)) fail(400, tr('Невідомий тип'));
  const m = commentModerators(type, id);
  if (!m || !canSeeTarget(req.user.id, type, id)) fail(404, tr('Об’єкт не знайдено'));
  res.json({ items: listComments(type, id, req.user, m.mods) });
});

/** gid об’єкта для журналу (null — об’єкт не обмінюється між вузлами). */
const GID_TABLES = { post: 'posts', photo: 'photos', video: 'videos', comment: 'comments' };
const gidOfTarget = (type, id) => (GID_TABLES[type] ? q.val(`SELECT gid FROM ${GID_TABLES[type]} WHERE id = ?`, id) || null : null);

r.post('/comments', async (req, res) => {
  const b = req.body || {};
  const type = String(b.type);
  const id = int(b.id);
  const text = str(b.text, 4000);
  if (!TARGETS.includes(type)) fail(400, tr('Невідомий тип'));
  if (!text) fail(400, tr('Коментар порожній'));
  const m = commentModerators(type, id);
  if (!m || !canSeeTarget(req.user.id, type, id)) fail(404, tr('Об’єкт не знайдено'));
  const t = now();
  const { id: cid } = q.run('INSERT INTO comments(target_type, target_id, author_id, text, created_at) VALUES (?, ?, ?, ?, ?)', type, id, req.user.id, text, t);

  const notified = new Set([req.user.id]);
  for (const uid of [m.author, m.owner]) {
    if (!notified.has(uid)) {
      notified.add(uid);
      notify(uid, req.user.id, 'comment', type, id, text);
    }
  }
  // Відповідь: якщо коментар починається з «Ім'я,» — сповіщаємо того, кому відповідають
  const replyTo = q.val('SELECT id FROM users WHERE id = ? AND is_bot = 0', int(b.reply_to_user));
  if (replyTo && !notified.has(replyTo) && canSeeTarget(replyTo, type, id)) notify(replyTo, req.user.id, 'reply', type, id, text);
  const tgid = gidOfTarget(type, id);
  if (tgid) {
    const reply = replyTo ? await p2pIdOf(replyTo) : null;
    await record(req.user.id, 'comment', { target: { type, gid: tgid }, text, reply: reply || undefined },
      (gid) => q.run('UPDATE comments SET gid = ? WHERE id = ?', gid, cid));
  }

  const users = briefMap([req.user.id]);
  res.status(201).json({ id: cid, author: users.get(req.user.id), text, created_at: t, can_delete: true });
});

r.delete('/comments/:id', async (req, res) => {
  const c = q.get('SELECT * FROM comments WHERE id = ?', int(req.params.id));
  if (!c) fail(404, tr('Коментар не знайдено'));
  const m = commentModerators(c.target_type, c.target_id);
  const allowed = c.author_id === req.user.id || req.user.is_owner || (m && m.mods.includes(req.user.id));
  if (!allowed) fail(403, tr('Немає прав'));
  q.run('DELETE FROM comments WHERE id = ?', c.id);
  if (c.gid) {
    q.run('INSERT OR IGNORE INTO p2p_gone(gid) VALUES (?)', c.gid);
    await record(req.user.id, 'comment_del', { gid: c.gid });
  }
  res.json({ ok: true });
});

/* ---------- «Мені подобається» ---------- */

function likeTargetOwner(type, id) {
  if (type === 'post') return q.val('SELECT author_id FROM posts WHERE id = ?', id);
  if (type === 'photo') return q.val('SELECT owner_id FROM photos WHERE id = ?', id);
  if (type === 'video') return q.val('SELECT owner_id FROM videos WHERE id = ?', id);
  if (type === 'comment') return q.val('SELECT author_id FROM comments WHERE id = ?', id);
  return undefined;
}

r.post('/likes', async (req, res) => {
  const b = req.body || {};
  const type = String(b.type);
  const id = int(b.id);
  if (![...TARGETS, 'comment'].includes(type)) fail(400, tr('Невідомий тип'));
  const owner = likeTargetOwner(type, id);
  if (owner === undefined || !canSeeTarget(req.user.id, type, id)) fail(404, tr('Об’єкт не знайдено'));
  const me = req.user.id;
  if (b.reaction !== undefined && (type !== 'post' || !REACTIONS.includes(b.reaction))) fail(400, tr('Невідома реакція'));
  const reaction = b.reaction || REACTIONS[0];
  const exists = q.get('SELECT reaction FROM likes WHERE target_type = ? AND target_id = ? AND user_id = ?', type, id, me);
  const removing = exists && (!b.reaction || reaction === exists.reaction);
  if (exists && !removing) {
    q.run('UPDATE likes SET reaction = ? WHERE target_type = ? AND target_id = ? AND user_id = ?', reaction, type, id, me);
  } else if (removing) {
    q.run('DELETE FROM likes WHERE target_type = ? AND target_id = ? AND user_id = ?', type, id, me);
    unnotify(me, 'like', type, id);
  } else {
    q.run('INSERT INTO likes(target_type, target_id, user_id, created_at, reaction) VALUES (?, ?, ?, ?, ?)', type, id, me, now(), reaction);
    notify(owner, me, 'like', type, id);
  }
  const tgid = gidOfTarget(type, id);
  if (tgid) await record(me, removing ? 'unlike' : 'like', { target: { type, gid: tgid }, reaction: b.reaction });
  const stats = b.reaction ? postReactions([id], me).get(id) || { reactions: [], reaction: null } : {};
  res.json({ ...stats, liked: !removing, likes: likesCount(type, id, me) });
});

r.get('/likes', (req, res) => {
  const type = String(req.query.type);
  const id = int(req.query.id);
  if (!canSeeTarget(req.user.id, type, id)) fail(404, tr('Об’єкт не знайдено'));
  const rows = q.all(`SELECT l.user_id FROM likes l WHERE l.target_type = ? AND l.target_id = ?
    AND ${reactionSeenSql('l.user_id', 'l.target_type', 'l.target_id')} ORDER BY l.created_at DESC LIMIT 100`, type, id, req.user.id);
  const users = briefMap(rows.map((x) => x.user_id));
  res.json({ items: rows.map((x) => users.get(x.user_id)).filter(Boolean) });
});

export default r;
