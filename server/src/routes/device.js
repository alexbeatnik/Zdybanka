import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { q, tx, getSetting, setSetting } from '../db.js';
import { requireOwner, verifyPassword, loginThrottle } from '../auth.js';
import { resetDevice } from '../reset.js';
import { deletePost, deletePhoto, deleteVideo, deleteAudio } from '../models.js';
import { config, UPLOAD_DIR } from '../config.js';
import { int, str, fail, removeUpload, isLocalRequest } from '../util.js';
import { mediaCaps, queueLength } from '../media.js';
import { entertainment } from '../entertainment.js';
import { clearTelegramPosts, normalizeUsername, importChannel, removeChannel, runAll, telegramState, MOBILE_MODES, networkChanged, setDeleteRead } from '../telegram.js';
import { noteChannel } from '../p2p/channels.js';
import { sweepPodcasts } from '../podcasts.js';
import { tr } from '../i18n.js';

const r = Router();
r.use('/device', requireOwner); // лише для /device/…, інакше чужі адреси отримували б 403 замість 404

function dirSize(dir) {
  let total = 0;
  let files = 0;
  let entries = [];
  // файли тим часом з’являються й зникають (стиснення, докачування) — зниклого просто не рахуємо
  try {
    entries = fs.readdirSync(dir, { withFileTypes: true });
  } catch {}
  for (const e of entries) {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) {
      const s = dirSize(p);
      total += s.total;
      files += s.files;
    } else {
      const s = fs.statSync(p, { throwIfNoEntry: false });
      if (!s) continue;
      total += s.size;
      files++;
    }
  }
  return { total, files };
}

r.get('/device/stats', (req, res) => {
  const c = (t) => q.val(`SELECT COUNT(*) FROM ${t}`);
  const disk = dirSize(UPLOAD_DIR);
  res.json({
    friends: q.val('SELECT COUNT(*) FROM friends WHERE user_id = ?', req.user.id), posts: c('posts'), comments: c('comments'), messages: c('messages'), channels: q.val('SELECT COUNT(*) FROM tg_channels'),
    photos: c('photos'), videos: c('videos'), audios: c('audios'),
    disk_bytes: disk.total, files: disk.files, data_dir: config.dataDir,
    media: { ...mediaCaps(), enabled: config.compress, queue: queueLength() },
  });
});

/**
 * «Очистити профіль»: стерти з цього пристрою все й почати з нуля (src/reset.js). Лише власник пристрою, лише з ним
 * самим у руках (не з браузера іншого пристрою, підключеного до цього) і з паролем.
 */
r.post('/device/reset', (req, res) => {
  if (!config.hostRestart) fail(409, tr('Очистити профіль можна лише в застосунку на комп’ютері чи телефоні. Звичайний сервер зупиніть і видаліть теку з даними.'));
  if (!isLocalRequest(req)) fail(403, tr('Очистити профіль можна лише на самому пристрої, у його застосунку'));
  const th = loginThrottle(req.ip);
  if (th.blocked) fail(429, tr('Забагато спроб. Спробуйте за 10 хвилин'));
  if (!verifyPassword(String((req.body || {}).password || ''), req.user.password_hash)) {
    th.fail();
    fail(400, tr('Пароль введено неправильно'));
  }
  th.ok();
  console.log(tr`  Власник (${req.user.login}) очищає профіль на цьому пристрої.`);
  res.json({ ok: true });
  resetDevice();
});

r.get('/device/settings', (req, res) => {
  res.json({ site_name: getSetting('site_name', config.siteName) });
});

r.patch('/device/settings', (req, res) => {
  const b = req.body || {};
  if (b.site_name !== undefined) setSetting('site_name', str(b.site_name, 50) || config.siteName);
  res.json({ site_name: getSetting('site_name', config.siteName) });
});

/** Повне видалення користувача з усіма його файлами. */
export function deleteUserCompletely(uid) {
  tx(() => {
    for (const p of q.all("SELECT * FROM posts WHERE author_id = ? OR (owner_type = 'user' AND owner_id = ?)", uid, uid)) deletePost(p);
    for (const p of q.all('SELECT * FROM photos WHERE owner_id = ?', uid)) deletePhoto(p);
    for (const v of q.all('SELECT * FROM videos WHERE owner_id = ?', uid)) deleteVideo(v);
    // аудіо видаляємо, лише якщо воно більше нікому не потрібне
    for (const a of q.all('SELECT * FROM audios WHERE owner_id = ?', uid)) {
      if (!q.get('SELECT 1 FROM user_audios WHERE audio_id = ? AND user_id != ?', a.id, uid)) deleteAudio(a);
    }
    for (const m of q.all('SELECT photo, media, media_thumb FROM messages WHERE from_id = ? OR to_id = ?', uid, uid)) {
      removeUpload(m.photo);
      removeUpload(m.media);
      removeUpload(m.media_thumb);
    }
    const pictures = q.all(`SELECT file FROM family_entries WHERE kind = 'photo' AND
      (author_id = ? OR family_id IN (SELECT id FROM families WHERE owner_id = ?))`, uid, uid);
    q.run("DELETE FROM family_entries WHERE author_id = ? AND kind = 'photo'", uid);
    q.run('DELETE FROM users WHERE id = ?', uid);
    for (const p of pictures) removeUpload(p.file);
  });
  sweepPodcasts(); // випуски, які зберіг лише цей користувач, більше нікому не потрібні
}

/* ---------- Telegram-канали ---------- */

function channelList() {
  return q.all(
    `SELECT t.*, c.avatar, (SELECT COUNT(*) FROM posts p WHERE p.owner_type = 'community' AND p.owner_id = t.community_id) AS posts
     FROM tg_channels t LEFT JOIN communities c ON c.id = t.community_id ORDER BY t.added_at, t.username`,
  ).map((t) => ({
    username: t.username, title: t.title, enabled: !!t.enabled, community_id: t.community_id, posts: t.posts,
    avatar: t.avatar ? `/media/${t.avatar}` : null, checked_at: t.checked_at, last_error: t.last_error,
  }));
}

r.get('/device/telegram', (req, res) => {
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

/** Додати канал: «@name», «name» або посилання t.me/name. Перший імпорт — одразу, у фоні. */
r.post('/device/telegram', (req, res) => {
  const username = normalizeUsername((req.body || {}).username);
  if (!username) fail(400, tr('Вкажіть публічний канал: @назва або посилання t.me/назва'));
  if (q.get('SELECT 1 FROM tg_channels WHERE username = ?', username)) fail(409, tr('Цей канал уже в списку'));
  q.run('INSERT INTO tg_channels(username, added_at) VALUES (?, ?)', username, Math.floor(Date.now() / 1000));
  if (config.telegram) importChannel(username).catch(() => {}); // з TELEGRAM=0 сервер у Telegram не ходить
  noteChannel(req.user.id, username, { added: true, sub: false }); // і на інших пристроях цієї людини
  res.status(201).json({ ...telegramState(), entertainment, items: channelList() });
});

r.post('/device/telegram/entertainment', (req, res) => {
  const added = tx(() => entertainment.filter(({ username }) =>
    q.run('INSERT OR IGNORE INTO tg_channels(username, added_at) VALUES (?, ?)', username, Math.floor(Date.now() / 1000)).changes));
  for (const { username } of added) {
    noteChannel(req.user.id, username, { added: true, sub: false });
    if (config.telegram) importChannel(username).catch(() => {});
  }
  res.json({ ...telegramState(), entertainment, items: channelList(), added: added.length });
});

r.post('/device/telegram/clear', (req, res) => {
  // Лише явно переданий 0 означає «усі канали».
  const channel = req.body?.channel;
  if (!Number.isSafeInteger(channel) || channel < 0) fail(400, tr('Укажіть канал для очищення'));
  if (channel && !q.get('SELECT 1 FROM tg_channels WHERE community_id = ?', channel)) fail(404, tr('Канал не знайдено'));
  res.json({ removed: clearTelegramPosts(channel) });
});

/** Налаштування новин: mobile — що можна через мобільний інтернет (off | text | full; має сенс на телефоні). */
r.patch('/device/telegram', (req, res) => {
  const { mobile, delete_read: deleteRead } = req.body || {};
  if (mobile !== undefined) {
    if (!MOBILE_MODES.includes(mobile)) fail(400, `mobile: ${MOBILE_MODES.join(' | ')}`);
    setSetting('tg_mobile', mobile);
    networkChanged();
  }
  if (deleteRead !== undefined && typeof deleteRead !== 'boolean') fail(400, 'delete_read: true | false');
  // «Видаляти прочитані»: removed — скільки вже прочитаних новин стерто одразу
  const removed = deleteRead === undefined ? undefined : setDeleteRead(deleteRead);
  res.json({ ...telegramState(), entertainment, items: channelList(), removed });
});

r.patch('/device/telegram/:username', (req, res) => {
  const ch = q.get('SELECT * FROM tg_channels WHERE username = ?', req.params.username);
  if (!ch) fail(404, tr('Канал не знайдено'));
  if ((req.body || {}).enabled !== undefined) q.run('UPDATE tg_channels SET enabled = ? WHERE username = ?', req.body.enabled ? 1 : 0, ch.username);
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

/** Прибрати канал разом з його дописами (крім тих, якими поділилися). */
r.delete('/device/telegram/:username', (req, res) => {
  const username = q.val('SELECT username FROM tg_channels WHERE username = ?', req.params.username);
  if (!username || !removeChannel(username)) fail(404, tr('Канал не знайдено'));
  noteChannel(req.user.id, username, { added: false, sub: false });
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

/** Оновити всі канали зараз (у фоні; стан — у GET /device/telegram). */
r.post('/device/telegram/refresh', (req, res) => {
  if (!config.telegram) fail(400, tr('Новини з Telegram вимкнено на сервері (TELEGRAM=0)'));
  runAll().catch(() => {}); // стан (оновлюємо чи чекаємо на Wi‑Fi) видно одразу
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

export default r;
