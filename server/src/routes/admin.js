import fs from 'node:fs';
import path from 'node:path';
import { Router } from 'express';
import { q, tx, getSetting, setSetting } from '../db.js';
import { requireAdmin, hashPassword, verifyPassword, loginThrottle } from '../auth.js';
import { resetDevice } from '../reset.js';
import { brief, getUser, deletePost, deletePhoto, deleteVideo, deleteAudio, deviceOwnerId } from '../models.js';
import { config, UPLOAD_DIR } from '../config.js';
import { int, str, fail, removeUpload, isLocalRequest } from '../util.js';
import { mediaCaps, queueLength } from '../media.js';
import { closeRevokedSessions } from '../realtime.js';
import { entertainment } from '../entertainment.js';
import { clearTelegramPosts, normalizeUsername, importChannel, removeChannel, runAll, telegramState, MOBILE_MODES, networkChanged, setDeleteRead } from '../telegram.js';
import { noteChannel } from '../p2p/channels.js';
import { sweepPodcasts } from '../podcasts.js';
import { tr } from '../i18n.js';

const r = Router();
r.use('/admin', requireAdmin); // лише для /admin/…, інакше чужі адреси отримували б 403 замість 404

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

r.get('/admin/stats', (req, res) => {
  const c = (t) => q.val(`SELECT COUNT(*) FROM ${t}`);
  const disk = dirSize(UPLOAD_DIR);
  res.json({
    users: q.val('SELECT COUNT(*) FROM users WHERE is_bot = 0 AND is_remote = 0'), posts: c('posts'), comments: c('comments'), messages: c('messages'), channels: q.val('SELECT COUNT(*) FROM tg_channels'),
    photos: c('photos'), videos: c('videos'), audios: c('audios'),
    disk_bytes: disk.total, files: disk.files, data_dir: config.dataDir,
    media: { ...mediaCaps(), enabled: config.compress, queue: queueLength() },
  });
});

/**
 * «Очистити профіль»: стерти з цього пристрою все й почати з нуля (src/reset.js). Лише власник пристрою, лише з ним
 * самим у руках (не з браузера іншого пристрою, підключеного до цього) і з паролем.
 */
r.post('/admin/reset', (req, res) => {
  if (!config.hostRestart) fail(409, tr('Очистити профіль можна лише в застосунку на комп’ютері чи телефоні. Звичайний сервер зупиніть і видаліть теку з даними.'));
  if (!isLocalRequest(req)) fail(403, tr('Очистити профіль можна лише на самому пристрої, у його застосунку'));
  if (req.user.id !== deviceOwnerId()) fail(403, tr('Очистити профіль може лише власник пристрою — хто зареєструвався на ньому першим'));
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

r.get('/admin/settings', (req, res) => {
  res.json({ registration: getSetting('registration', config.registration), site_name: getSetting('site_name', config.siteName) });
});

r.patch('/admin/settings', (req, res) => {
  const b = req.body || {};
  if (b.registration !== undefined) {
    if (!['open', 'closed'].includes(b.registration)) fail(400, 'registration: open | closed');
    setSetting('registration', b.registration);
  }
  if (b.site_name !== undefined) setSetting('site_name', str(b.site_name, 50) || config.siteName);
  res.json({ registration: getSetting('registration', config.registration), site_name: getSetting('site_name', config.siteName) });
});

r.get('/admin/users', (req, res) => {
  const rows = q.all('SELECT * FROM users WHERE is_bot = 0 AND is_remote = 0 ORDER BY id');
  res.json({ items: rows.map((u) => ({ ...brief(u), login: u.login, is_admin: !!u.is_admin, created_at: u.created_at, last_seen: u.last_seen })) });
});

/** Створити користувача вручну (коли реєстрацію закрито). */
r.post('/admin/users', (req, res) => {
  const b = req.body || {};
  const login = str(b.login, 64);
  const password = String(b.password || '');
  const first = str(b.first_name, 50);
  if (!/^[\p{L}\p{N}_.\-@]{3,64}$/u.test(login)) fail(400, tr('Логін: від 3 символів, лише літери, цифри та _ . - @'));
  if (password.length < 6) fail(400, tr('Пароль має містити щонайменше 6 символів'));
  if (!first) fail(400, tr("Вкажіть ім'я"));
  if (q.get('SELECT 1 FROM users WHERE login = ?', login)) fail(409, tr('Такий логін уже зайнятий'));
  const t = Math.floor(Date.now() / 1000);
  const { id } = q.run('INSERT INTO users(login, password_hash, first_name, last_name, sex, created_at) VALUES (?, ?, ?, ?, ?, ?)',
    login, hashPassword(password), first, str(b.last_name, 50), [0, 1, 2].includes(int(b.sex)) ? int(b.sex) : 0, t);
  res.status(201).json(brief(getUser(id)));
});

/** Людина з обліковим записом тут: не канал і не друг з іншого вузла (входу в них немає, а їхнє видаляють не звідси). */
function account(id) {
  const u = getUser(int(id));
  if (!u || u.is_bot || u.is_remote) fail(404, tr('Користувача не знайдено'));
  return u;
}

r.post('/admin/users/:id/password', (req, res) => {
  const u = account(req.params.id);
  const pw = String((req.body || {}).password || '');
  if (pw.length < 6) fail(400, tr('Пароль має містити щонайменше 6 символів'));
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(pw), u.id);
  q.run('DELETE FROM tokens WHERE user_id = ?', u.id);
  closeRevokedSessions(u.id);
  res.json({ ok: true });
});

r.post('/admin/users/:id/admin', (req, res) => {
  const u = account(req.params.id);
  const on = !!(req.body || {}).is_admin;
  if (!on && u.id === req.user.id) fail(400, tr('Не можна зняти права адміністратора із себе'));
  // інакше інший адміністратор став би власником (найстаршим адміністратором) і зміг би очистити пристрій
  if (!on && u.id === deviceOwnerId()) fail(400, tr('Не можна зняти права з власника пристрою'));
  q.run('UPDATE users SET is_admin = ? WHERE id = ?', on ? 1 : 0, u.id);
  res.json({ ok: true });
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

r.delete('/admin/users/:id', (req, res) => {
  const u = account(req.params.id);
  if (u.id === req.user.id) fail(400, tr('Не можна видалити самого себе'));
  if (u.id === deviceOwnerId()) fail(400, tr('Не можна видалити власника пристрою'));
  deleteUserCompletely(u.id);
  closeRevokedSessions(u.id);
  res.json({ ok: true });
});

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

r.get('/admin/telegram', (req, res) => {
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

/** Додати канал: «@name», «name» або посилання t.me/name. Перший імпорт — одразу, у фоні. */
r.post('/admin/telegram', (req, res) => {
  const username = normalizeUsername((req.body || {}).username);
  if (!username) fail(400, tr('Вкажіть публічний канал: @назва або посилання t.me/назва'));
  if (q.get('SELECT 1 FROM tg_channels WHERE username = ?', username)) fail(409, tr('Цей канал уже в списку'));
  q.run('INSERT INTO tg_channels(username, added_at) VALUES (?, ?)', username, Math.floor(Date.now() / 1000));
  if (config.telegram) importChannel(username).catch(() => {}); // з TELEGRAM=0 сервер у Telegram не ходить
  noteChannel(req.user.id, username, { added: true, sub: false }); // і на інших пристроях цієї людини
  res.status(201).json({ ...telegramState(), entertainment, items: channelList() });
});

r.post('/admin/telegram/entertainment', (req, res) => {
  const added = tx(() => entertainment.filter(({ username }) =>
    q.run('INSERT OR IGNORE INTO tg_channels(username, added_at) VALUES (?, ?)', username, Math.floor(Date.now() / 1000)).changes));
  for (const { username } of added) {
    noteChannel(req.user.id, username, { added: true, sub: false });
    if (config.telegram) importChannel(username).catch(() => {});
  }
  res.json({ ...telegramState(), entertainment, items: channelList(), added: added.length });
});

r.post('/admin/telegram/clear', (req, res) => {
  // Лише явно переданий 0 означає «усі канали».
  const channel = req.body?.channel;
  if (!Number.isSafeInteger(channel) || channel < 0) fail(400, tr('Укажіть канал для очищення'));
  if (channel && !q.get('SELECT 1 FROM tg_channels WHERE community_id = ?', channel)) fail(404, tr('Канал не знайдено'));
  res.json({ removed: clearTelegramPosts(channel) });
});

/** Налаштування новин: mobile — що можна через мобільний інтернет (off | text | full; має сенс на телефоні). */
r.patch('/admin/telegram', (req, res) => {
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

r.patch('/admin/telegram/:username', (req, res) => {
  const ch = q.get('SELECT * FROM tg_channels WHERE username = ?', req.params.username);
  if (!ch) fail(404, tr('Канал не знайдено'));
  if ((req.body || {}).enabled !== undefined) q.run('UPDATE tg_channels SET enabled = ? WHERE username = ?', req.body.enabled ? 1 : 0, ch.username);
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

/** Прибрати канал разом з його дописами (крім тих, якими поділилися). */
r.delete('/admin/telegram/:username', (req, res) => {
  const username = q.val('SELECT username FROM tg_channels WHERE username = ?', req.params.username);
  if (!username || !removeChannel(username)) fail(404, tr('Канал не знайдено'));
  noteChannel(req.user.id, username, { added: false, sub: false });
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

/** Оновити всі канали зараз (у фоні; стан — у GET /admin/telegram). */
r.post('/admin/telegram/refresh', (req, res) => {
  if (!config.telegram) fail(400, tr('Новини з Telegram вимкнено на сервері (TELEGRAM=0)'));
  runAll().catch(() => {}); // стан (оновлюємо чи чекаємо на Wi‑Fi) видно одразу
  res.json({ ...telegramState(), entertainment, items: channelList() });
});

export default r;
