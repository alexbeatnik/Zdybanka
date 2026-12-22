import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { UPLOAD_DIR } from '../config.js';
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireAuth } from '../auth.js';
import {
  brief, briefMap, getUser, serVideo, loadMediaFlags, videoThumbUrl, likeInfo, listComments, deleteVideo, removeFile, isRemoteUser,
  canSeeRemote, canSeeMedia, seenSql,
} from '../models.js';
import { photoUpload, videoUpload, firstFile, rel } from '../upload.js';
import { removeUpload, now, str, int, fail, page } from '../util.js';
import { enqueue, initialStatus } from '../media.js';
import { publishVideo, videoEdited, mediaDeleted } from '../p2p/share.js';
import { importProgress } from '../diskvideos.js';
import { SEEN_DAYS, seenSince } from '../watch.js';
import { telegramVideo, VIDEO_MARK } from '../telegram.js';
import { tr } from '../i18n.js';

const r = Router();
r.use(requireAuth);

/** Відео; з viewer — лише те, яке глядач бачить (відео друга іншої людини пристрою — лише його друзі чи з видимого допису). */
function loadVideo(id, viewer) {
  const v = q.get('SELECT * FROM videos WHERE id = ?', int(id));
  if (!v || (viewer && !canSeeMedia(viewer.id, 'video', v))) fail(404, tr('Відеозапис не знайдено'));
  return v;
}

/** Змінювати відео може власник (зокрема те, що він завантажив на іншому своєму пристрої) чи власник цього пристрою —
 * але не відео друга з іншого вузла: правка лишилася б лише тут. */
function canEdit(v, user) {
  return v.owner_id === user.id || (!!user.is_owner && !isRemoteUser(v.owner_id));
}
const noEdit = (v) => (isRemoteUser(v.owner_id) ? tr('Це відео друга з іншого пристрою — змінити його може лише він') : tr('Немає прав'));

const viewerJoin = ` FROM videos v LEFT JOIN video_episodes e ON e.video_id = v.id
  LEFT JOIN video_viewer w ON w.user_id = ? AND w.video_id = v.id`;
const fields = 'v.*, e.series, e.season, e.episode, w.later_at, w.position, w.duration AS elapsed_total, w.watched_at';

function forViewer(row) {
  const done = row.position >= row.elapsed_total * 0.95;
  return {
    ...serVideo(row), series: row.series || '', season: row.season, episode: row.episode,
    later: !!row.later_at,
    // seen — позначка «переглянуто» на картці: досмотрено за останні SEEN_DAYS днів
    watch: row.watched_at ? { position: row.position, duration: row.elapsed_total,
      done, seen: seenSince(done, row.watched_at), updated_at: row.watched_at } : null,
  };
}

function episodeInfo(body, title) {
  const auto = title?.match(/^(.+?)[ ._-]+S(\d{1,3})E(\d{1,4})(?!\d)/i);
  const series = str(body.series ?? auto?.[1], 120);
  if (!series) return null;
  const season = Number(body.season ?? auto?.[2]);
  const episode = Number(body.episode ?? auto?.[3]);
  if (!Number.isInteger(season) || season < 1 || season > 999 || !Number.isInteger(episode) || episode < 1 || episode > 9999) {
    if (body.series == null) return null;
    fail(400, tr('Вкажіть сезон від 1 до 999 і серію від 1 до 9999'));
  }
  return { series, season, episode };
}

function setEpisode(id, info) {
  if (!info) return q.run('DELETE FROM video_episodes WHERE video_id = ?', id);
  q.run('INSERT OR REPLACE INTO video_episodes(video_id, series, season, episode) VALUES (?,?,?,?)',
    id, info.series, info.season, info.episode);
}

r.get('/videos/series', (req, res) => {
  const { limit, offset } = page(req, 48, 200);
  const query = ` FROM video_episodes e JOIN videos v ON v.id = e.video_id
    WHERE instr(ulower(e.series), ?) > 0 AND ${seenSql('v.owner_id')} GROUP BY v.owner_id, e.series`;
  const text = str(req.query.q, 120).toLowerCase();
  const rows = q.all(`SELECT grouped.owner_id, grouped.series, grouped.episodes, grouped.seasons, grouped.poster, poster.thumb FROM (
    SELECT v.owner_id, e.series, COUNT(*) AS episodes, COUNT(DISTINCT e.season) AS seasons, MAX(v.id) AS latest,
    COALESCE(MAX(CASE WHEN v.thumb IS NOT NULL THEN v.id END), MAX(v.id)) AS poster
    ${query} ORDER BY latest DESC LIMIT ? OFFSET ?
  ) grouped JOIN videos poster ON poster.id = grouped.poster ORDER BY grouped.latest DESC`, text, req.user.id, limit, offset);
  const owners = briefMap(rows.map((v) => v.owner_id));
  res.json({ count: q.val(`SELECT COUNT(*) FROM (SELECT 1${query})`, text, req.user.id),
    items: rows.map((row) => ({ ...row, owner: owners.get(row.owner_id), thumb: videoThumbUrl(row.thumb) })) });
});

/**
 * «Продовжити дивитися» в серіалі: серія, на якій людина зупинилася, або, якщо її досмотрено, — перша після неї
 * без позначки «переглянуто».
 */
function resumeSeries(userId, ownerId, series) {
  const from = `SELECT ${fields} ${viewerJoin} WHERE v.owner_id = ? AND e.series = ? AND v.status = 'ready' AND ${seenSql('v.owner_id')}`;
  const args = [userId, ownerId, series, userId];
  const last = q.get(`${from} AND w.watched_at > 0 ORDER BY w.watched_at DESC LIMIT 1`, ...args);
  if (!last || last.position < last.elapsed_total * 0.95) return last && forViewer(last);
  const next = q.get(`${from} AND (e.season, e.episode, v.id) > (?, ?, ?)
    AND NOT (COALESCE(w.watched_at, 0) > ? AND w.position >= w.duration * 0.95) ORDER BY e.season, e.episode, v.id LIMIT 1`,
  ...args, last.season, last.episode, last.id, Date.now() - SEEN_DAYS * 86400e3);
  return next && forViewer(next);
}

r.get('/videos', (req, res) => {
  const { offset, limit } = page(req, 24, 200);
  const { user_id, list, filter, sort, series, season } = req.query;
  const where = ['1'];
  const args = [req.user.id];
  const add = (condition, ...values) => { where.push(condition); args.push(...values); };
  add(seenSql('v.owner_id'), req.user.id); // відео друзів інших людей пристрою — лише їхнім друзям
  if (user_id) add('v.owner_id = ?', int(user_id));
  if (series) add('e.series = ?', str(series, 120));
  const seasons = series ? q.all(`SELECT DISTINCT e.season ${viewerJoin} WHERE ${where.join(' AND ')} ORDER BY e.season`, ...args).map((s) => s.season) : [];
  if (season) add('e.season = ?', int(season));
  const search = str(req.query.q, 120).toLowerCase();
  if (search) add("instr(ulower(v.title || ' ' || COALESCE(v.description,'') || ' ' || COALESCE(e.series,'')), ?) > 0", search);
  if (list === 'later') add('w.later_at > 0');
  if (list === 'history') add('w.watched_at > 0');
  if (filter === 'ready') add("v.status = 'ready'");
  if (filter === 'unseen') add('COALESCE(w.watched_at,0) = 0');
  if (filter === 'continue' || filter === 'resume') add('w.watched_at > 0 AND w.position < w.duration * 0.95');
  if (filter === 'resume') add("v.status = 'ready' AND w.position > 0");
  // «Переглянуті» — ті, що з позначкою: досмотрені за останні SEEN_DAYS днів (давніші — в «Історії»)
  if (filter === 'done') add('w.watched_at > ? AND w.position >= w.duration * 0.95', Date.now() - SEEN_DAYS * 86400e3);
  const order = sort === 'title' ? 'ulower(v.title), v.id' : sort === 'views' ? 'v.views DESC, v.id DESC'
    : sort === 'duration' ? 'v.duration DESC, v.id DESC' : series ? 'e.season, e.episode, v.id'
    : list === 'later' ? 'w.later_at DESC, v.id DESC' : list === 'history' ? 'w.watched_at DESC, v.id DESC' : 'v.id DESC';
  const query = viewerJoin + ' WHERE ' + where.join(' AND ');
  const rows = q.all(`SELECT ${fields} ${query} ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, limit, offset);
  const owners = briefMap(rows.map((v) => v.owner_id));
  loadMediaFlags(rows);
  res.set('Cache-Control', 'private, no-store').json({ count: q.val('SELECT COUNT(*)' + query, ...args), seasons,
    resume: (series && user_id && resumeSeries(req.user.id, int(user_id), str(series, 120))) || null,
    items: rows.map((v) => ({ ...forViewer(v), owner: owners.get(v.owner_id) })) });
});

r.put('/videos/:id/later', (req, res) => {
  const { id } = loadVideo(req.params.id, req.user);
  const later = req.body?.later;
  if (typeof later !== 'boolean') fail(400, tr('Вкажіть, чи зберегти відео'));
  q.run(`INSERT INTO video_viewer(user_id,video_id,later_at) VALUES (?,?,?)
    ON CONFLICT(user_id,video_id) DO UPDATE SET later_at = excluded.later_at`, req.user.id, id, later ? Date.now() : 0);
  res.json({ later });
});

r.put('/videos/:id/watch', (req, res) => {
  const v = loadVideo(req.params.id, req.user);
  const { position, duration } = req.body || {};
  if (!Number.isFinite(duration) || duration <= 0 || !Number.isFinite(position) || position < 0 || position > duration) fail(400, tr('Некоректна позиція відео'));
  q.run(`INSERT INTO video_viewer(user_id,video_id,position,duration,watched_at) VALUES (?,?,?,?,?)
    ON CONFLICT(user_id,video_id) DO UPDATE SET position = excluded.position, duration = excluded.duration,
      watched_at = excluded.watched_at`, req.user.id, v.id, position, duration, Date.now());
  res.json({ ok: true });
});

r.delete('/videos/:id/watch', (req, res) => {
  q.run('UPDATE video_viewer SET position = 0, duration = 0, watched_at = 0 WHERE user_id = ? AND video_id = ?', req.user.id, int(req.params.id));
  res.json({ ok: true });
});

/** multipart: video (файл), thumb (кадр-обкладинка, необов'язково), title, description, duration */
r.post('/videos', videoUpload(), (req, res) => {
  const f = firstFile(req, 'video');
  const thumb = firstFile(req, 'thumb');
  if (!f) {
    removeUpload(rel(thumb));
    fail(400, tr('Оберіть відеофайл'));
  }
  const b = req.body || {};
  const title = str(b.title, 200) || str(f.originalname.replace(/\.[^.]+$/, ''), 200) || 'Без назви'; // i18n-skip
  const duration = Math.max(0, Number(b.duration) || 0);
  let info;
  try {
    info = episodeInfo(b, title);
  } catch (e) {
    removeUpload(rel(f));
    removeUpload(rel(thumb));
    throw e;
  }
  const id = tx(() => {
    const { id } = q.run('INSERT INTO videos(owner_id, title, description, file, thumb, duration, created_at, status, size) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      req.user.id, title, str(b.description, 5000), rel(f), rel(thumb), duration, now(), initialStatus('video'), f.size || 0);
    if (info) setEpisode(id, info);
    return id;
  });
  enqueue('video', id);
  // друзям з інших вузлів — коли файл готовий (якщо стискається — після стиснення)
  publishVideo(id).catch((e) => console.error(tr('P2P: відео не записалося в журнал:'), e));
  res.status(201).json(serVideo(loadVideo(id)));
});

/**
 * Відео з поста Telegram-каналу — до своїх відео: своя копія файлу (відео поста прибирається разом з постом),
 * обкладинка — та, що й у пості. Те саме відео вдруге не додається — тоді відповідь — уже додане.
 */
r.post('/videos/from-news/:postId', async (req, res) => {
  const p = q.get('SELECT * FROM posts WHERE id = ?', int(req.params.postId));
  if (!p) fail(404, tr('Запис не знайдено'));
  const src = await telegramVideo(p);
  const link = `https://t.me/${p.ext_id.slice(3)}`;
  const had = q.get("SELECT * FROM videos WHERE owner_id = ? AND status != 'failed' AND instr(description, ?) > 0", req.user.id, link);
  if (had) return res.json(serVideo(loadVideo(had.id)));
  const channel = q.val('SELECT name FROM communities WHERE id = ?', p.owner_id) || 'Telegram';
  const text = String(p.text || '').slice(0, -VIDEO_MARK.length).trim();
  const title = (text.split('\n').find((l) => l.trim()) || '').trim().slice(0, 120) || tr`Відео з «${channel}»`;
  const name = (dir, ext) => `${dir}/${crypto.randomBytes(16).toString('hex')}${ext}`;
  const file = name('videos', '.mp4');
  fs.mkdirSync(path.join(UPLOAD_DIR, 'videos'), { recursive: true });
  fs.copyFileSync(path.join(UPLOAD_DIR, src), path.join(UPLOAD_DIR, file));
  let thumb = null;
  const cover = p.photo_id && q.val('SELECT file FROM photos WHERE id = ?', p.photo_id);
  if (cover) {
    try {
      thumb = name('thumbs', path.extname(cover) || '.jpg');
      fs.mkdirSync(path.join(UPLOAD_DIR, 'thumbs'), { recursive: true });
      fs.copyFileSync(path.join(UPLOAD_DIR, cover), path.join(UPLOAD_DIR, thumb));
    } catch {
      thumb = null;
    }
  }
  const id = q.run('INSERT INTO videos(owner_id, title, description, file, thumb, duration, created_at, status, size) VALUES (?, ?, ?, ?, ?, 0, ?, ?, ?)',
    req.user.id, title, tr`З Telegram-каналу «${channel}»: ${link}`, file, thumb, now(), initialStatus('video'), fs.statSync(path.join(UPLOAD_DIR, file)).size).id;
  enqueue('video', id);
  publishVideo(id).catch((e) => console.error(tr('P2P: відео не записалося в журнал:'), e));
  res.status(201).json(serVideo(loadVideo(id)));
});

// Перегляд рахуємо раз на годину від кожної людини: оновили сторінку чи повернулися до неї — це той самий перегляд.
const VIEW_AGAIN = 3600e3;
// «людина:відео:коли створено» → коли зараховано. Коли створено — бо номер видаленого відео SQLite віддає
// новому, і переглянуте годину тому старе не має забрати перегляд у нового
const viewed = new Map();
function countView(userId, v) {
  const key = `${userId}:${v.id}:${v.created_at}`;
  const t = Date.now();
  if (t - (viewed.get(key) || 0) < VIEW_AGAIN) return;
  viewed.set(key, t);
  if (viewed.size > 10000) for (const [k, at] of viewed) if (t - at >= VIEW_AGAIN) viewed.delete(k);
  q.run('UPDATE videos SET views = views + 1 WHERE id = ?', v.id);
}
/** Відео видалили — забути, хто його дивився (і в ту саму секунду створене нове з тим самим номером рахується). */
function forgetViews(videoId) {
  for (const k of viewed.keys()) if (k.split(':')[1] === String(videoId)) viewed.delete(k);
}

r.get('/videos/:id', (req, res) => {
  const v = loadVideo(req.params.id, req.user);
  // решту відео друга іншої людини пристрою (з допису, який глядач бачить) — лише його друзям
  const others = canSeeRemote(req.user.id, v.owner_id);
  // peek — сторінка лише перевіряє, чи готове відео (поки воно додається з диска), а не показує його вдруге
  if (v.owner_id !== req.user.id && !req.query.peek) countView(req.user.id, v);
  const fresh = q.get(`SELECT ${fields} ${viewerJoin} WHERE v.id = ?`, req.user.id, v.id);
  const next = others && fresh.series && q.get(`SELECT ${fields} ${viewerJoin} WHERE v.owner_id = ? AND e.series = ?
    AND (e.season, e.episode, v.id) > (?, ?, ?) ORDER BY e.season, e.episode, v.id LIMIT 1`,
    req.user.id, v.owner_id, fresh.series, fresh.season, fresh.episode, v.id);
  const more = !others ? [] : q.all(`SELECT ${fields} ${viewerJoin} WHERE v.owner_id = ? AND v.id != ? AND v.id != ?
    ORDER BY v.id DESC LIMIT 6`, req.user.id, v.owner_id, v.id, next?.id || 0).map(forViewer);
  res.set('Cache-Control', 'private, no-store').json({
    ...forViewer(fresh), next: next ? forViewer(next) : null,
    ...likeInfo('video', v.id, req.user.id),
    owner: brief(getUser(v.owner_id)),
    can_edit: canEdit(v, req.user),
    can_delete: v.owner_id === req.user.id || !!req.user.is_owner,
    comments: listComments('video', v.id, req.user, [v.owner_id]),
    more,
    progress: fresh.status === 'importing' ? importProgress(v.id) : undefined, // відео з диска: скільки копії вже готово
  });
});

r.patch('/videos/:id', async (req, res) => {
  const v = loadVideo(req.params.id);
  if (!canEdit(v, req.user)) fail(403, noEdit(v));
  const b = req.body || {};
  const title = b.title !== undefined ? str(b.title, 200) : v.title;
  if (!title) fail(400, tr('Вкажіть назву'));
  tx(() => {
    if (b.series !== undefined) setEpisode(v.id, episodeInfo(b));
    q.run('UPDATE videos SET title = ?, description = ? WHERE id = ?', title, b.description !== undefined ? str(b.description, 5000) : v.description, v.id);
  });
  const fresh = loadVideo(v.id);
  await videoEdited(fresh);
  res.json(serVideo(fresh));
});

/** Замінити обкладинку відео. */
r.post('/videos/:id/thumb', photoUpload('thumb', 'thumbs'), async (req, res) => {
  const thumb = firstFile(req, 'thumb');
  let v;
  try {
    v = loadVideo(req.params.id);
    if (!canEdit(v, req.user)) fail(403, noEdit(v));
  } catch (e) {
    removeUpload(rel(thumb));
    throw e;
  }
  if (!thumb) fail(400, tr('Оберіть зображення'));
  removeFile(v.thumb);
  q.run('UPDATE videos SET thumb = ?, duration = CASE WHEN ? > 0 THEN ? ELSE duration END WHERE id = ?', rel(thumb), Number(req.body.duration) || 0, Number(req.body.duration) || 0, v.id);
  const fresh = loadVideo(v.id);
  await videoEdited(fresh, { thumb: true });
  res.json(serVideo(fresh));
});

r.delete('/videos/:id', async (req, res) => {
  const v = loadVideo(req.params.id);
  if (v.owner_id !== req.user.id && !req.user.is_owner) fail(403, tr('Немає прав'));
  tx(() => deleteVideo(v));
  forgetViews(v.id);
  await mediaDeleted('video', v);
  res.json({ ok: true });
});

export default r;
