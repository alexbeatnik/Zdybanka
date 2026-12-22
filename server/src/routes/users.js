import { Router } from 'express';
import { profileStyle } from '../../../web/js/profile-style.js';
import { closeRevokedSessions } from '../realtime.js';
import { q, tx } from '../db.js';
import { requireAuth, hashPassword, verifyPassword, revokeOtherTokens, sha256 } from '../auth.js';
import {
  profileCover, saveCover, brief, briefMap, getUser, selfUser, friendStatus, PROFILE_FIELDS, serPhoto, serVideo, serAudio, addedAudioSet,
  notify, systemAlbum, isOnline, THEMES, ACCENTS, hiddenProfile, postSeenSql, seenSql,
} from '../models.js';
import { photoUpload, firstFile, rel } from '../upload.js';
import { now, str, int, fail, page, mediaUrl } from '../util.js';
import { record, profileOf, photoBlob, shareCover } from '../p2p/store.js';
import { tr } from '../i18n.js';

const r = Router();
r.use(requireAuth);

function loadUser(id) {
  const u = getUser(int(id));
  if (!u) fail(404, tr('Користувача не знайдено'));
  return u;
}

/** Пошук людей. */
r.get('/users', (req, res) => {
  const { offset, limit } = page(req, 30);
  const text = str(req.query.q, 100).toLowerCase();
  // місто друга іншої людини пристрою — з його анкети, її бачать лише його друзі
  const where = `is_bot = 0 AND (instr(ulower(first_name || ' ' || last_name), ?) > 0 OR instr(ulower(last_name || ' ' || first_name), ?) > 0
    OR instr(ulower(login), ?) > 0 OR (instr(ulower(city), ?) > 0 AND ${seenSql('id')}))`;
  const args = [text, text, text, text, req.user.id];
  const total = q.val(`SELECT COUNT(*) FROM users WHERE ${where}`, ...args);
  const rows = q.all(`SELECT * FROM users WHERE ${where} ORDER BY last_seen DESC, id LIMIT ? OFFSET ?`, ...args, limit, offset);
  res.json({
    count: total,
    // друг іншої людини пристрою — лише ім’я й аватарка
    items: rows.map((u) => ({ ...brief(u), ...(!hiddenProfile(req.user.id, u) && { city: u.city, status: u.status }), friend_status: friendStatus(req.user.id, u.id) })),
  });
});

/** Фото або готовий фон профілю та оформлення аватара. */
r.put('/me/cover', async (req, res) => {
  const id = req.body?.photo_id;
  const photo = id === null ? null : q.get('SELECT * FROM photos WHERE id = ? AND owner_id = ?', int(id), req.user.id);
  if (id !== null && !photo) fail(400, tr('Оберіть власне фото'));
  // Попередні клієнти та сторінка фотографії надсилають лише photo_id.
  const previous = profileCover(req.user.id);
  const style = req.body.style === undefined
    ? { ...previous.style, position: previous.cover_id === id ? previous.style.position : 50 }
    : profileStyle(req.body.style);
  if (req.body.style !== undefined && Object.keys(style).some((k) => req.body.style?.[k] !== style[k])) {
    fail(400, tr('Перевірте фон, рамку та положення фото'));
  }
  saveCover(req.user.id, photo?.id ?? null, style);
  await shareCover(req.user.id, photo, style);
  res.json({ ok: true });
});

/** Профіль друга іншої людини пристрою: ім’я, аватарка й спільні друзі, без анкети, дописів, фото, відео й музики. */
function hiddenUser(u, me, mutual) {
  const info = {};
  for (const f of PROFILE_FIELDS) info[f] = f === 'first_name' || f === 'last_name' || f === 'sex' ? u[f] : '';
  return {
    ...brief(u), ...info, status: '', is_admin: false, created_at: u.created_at, last_seen: u.last_seen, online: isOnline(u),
    friend_status: friendStatus(me.id, u.id), hidden: true,
    counters: { friends: 0, online_friends: 0, mutual: mutual.length, photos: 0, albums: 0, videos: 0, audios: 0, posts: 0 },
    friends: [], friends_online: [], mutual_friends: mutual.slice(0, 6), cover: null, photos: [], albums: [], videos: [], audios: [],
  };
}

r.get('/users/:id', (req, res) => {
  const u = loadUser(req.params.id);
  const me = req.user;
  const mutualOf = () => [...briefMap(q.all(
    'SELECT a.friend_id FROM friends a JOIN friends b ON b.friend_id = a.friend_id AND b.user_id = ? WHERE a.user_id = ? LIMIT 100', me.id, u.id,
  ).map((x) => x.friend_id)).values()];
  if (hiddenProfile(me.id, u)) return res.json(hiddenUser(u, me, mutualOf()));

  const friendIds = q.all('SELECT friend_id FROM friends WHERE user_id = ? ORDER BY random() LIMIT 300', u.id).map((x) => x.friend_id);
  const friendsAll = [...briefMap(friendIds).values()];
  const online = friendsAll.filter((f) => f.online);

  const photos = q.all(
    "SELECT p.* FROM photos p JOIN albums a ON a.id = p.album_id WHERE p.owner_id = ? ORDER BY p.id DESC LIMIT 6", u.id,
  ).map(serPhoto);
  const albums = q.all(
    `SELECT a.*, (SELECT COUNT(*) FROM photos p WHERE p.album_id = a.id) AS cnt,
       (SELECT file FROM photos p WHERE p.album_id = a.id ORDER BY p.id DESC LIMIT 1) AS cover
     FROM albums a WHERE a.owner_id = ? ORDER BY a.updated_at DESC LIMIT 3`, u.id,
  ).map((a) => ({ id: a.id, title: a.title, count: a.cnt, cover: mediaUrl(a.cover), updated_at: a.updated_at }));
  const videos = q.all('SELECT * FROM videos WHERE owner_id = ? ORDER BY id DESC LIMIT 2', u.id).map(serVideo);
  const audioRows = q.all(
    'SELECT a.* FROM audios a JOIN user_audios ua ON ua.audio_id = a.id WHERE ua.user_id = ? ORDER BY ua.added_at DESC LIMIT 3', u.id,
  );
  const added = addedAudioSet(me.id, audioRows.map((a) => a.id));

  const mutual = me.id !== u.id ? mutualOf() : [];

  const info = {};
  for (const f of PROFILE_FIELDS) info[f] = u[f];

  res.json({
    ...brief(u),
    ...info,
    status: u.status,
    is_admin: !!u.is_admin,
    created_at: u.created_at,
    last_seen: u.last_seen,
    online: isOnline(u),
    friend_status: friendStatus(me.id, u.id),
    counters: {
      friends: q.val('SELECT COUNT(*) FROM friends WHERE user_id = ?', u.id),
      online_friends: online.length,
      mutual: mutual.length,
      photos: q.val('SELECT COUNT(*) FROM photos WHERE owner_id = ?', u.id),
      albums: q.val('SELECT COUNT(*) FROM albums WHERE owner_id = ?', u.id),
      videos: q.val('SELECT COUNT(*) FROM videos WHERE owner_id = ?', u.id),
      audios: q.val('SELECT COUNT(*) FROM user_audios WHERE user_id = ?', u.id),
      posts: q.val(`SELECT COUNT(*) FROM posts p WHERE p.owner_type = 'user' AND p.owner_id = ? AND ${postSeenSql('p')}`, u.id, me.id),
    },
    friends: friendsAll.slice(0, 6),
    friends_online: online.slice(0, 6),
    mutual_friends: mutual.slice(0, 6),
    ...profileCover(u.id),
    avatar_photo_id: u.avatar_photo_id,
    photos,
    albums,
    videos,
    audios: audioRows.map((a) => serAudio(a, added.has(a.id))),
  });
});

/** Редагування профілю. */
r.patch('/me', async (req, res) => {
  const b = req.body || {};
  const sets = [];
  const vals = [];
  for (const f of PROFILE_FIELDS) {
    if (!(f in b)) continue;
    let v;
    if (f === 'sex') v = Math.max(0, Math.min(2, int(b[f])));
    else v = str(b[f], f === 'about' || f === 'quotes' ? 3000 : 500);
    if (f === 'first_name' && !v) fail(400, tr("Ім'я не може бути порожнім"));
    // довше — не обрізаємо мовчки (людина бачила б «збережено», а потім інше ім’я), а кажемо
    if ((f === 'first_name' || f === 'last_name') && v.length > 50) fail(400, f === 'first_name' ? tr('Ім’я — не довше 50 символів') : tr('Прізвище — не довше 50 символів'));
    sets.push(`${f} = ?`);
    vals.push(v);
  }
  if (sets.length) {
    q.run(`UPDATE users SET ${sets.join(', ')} WHERE id = ?`, ...vals, req.user.id);
    await record(req.user.id, 'profile', profileOf(getUser(req.user.id)));
  }
  res.json({ user: selfUser(getUser(req.user.id)) });
});

r.put('/me/status', async (req, res) => {
  const status = str((req.body || {}).status, 160).replace(/\n/g, ' ');
  q.run('UPDATE users SET status = ? WHERE id = ?', status, req.user.id);
  await record(req.user.id, 'profile', profileOf(getUser(req.user.id)));
  res.json({ status });
});

r.patch('/me/settings', (req, res) => {
  const b = req.body || {};
  if (b.theme !== undefined) {
    if (!THEMES.includes(b.theme)) fail(400, tr('Невідома тема'));
    q.run('UPDATE users SET theme = ? WHERE id = ?', b.theme, req.user.id);
  }
  if (b.accent !== undefined) {
    if (!ACCENTS.includes(b.accent)) fail(400, tr('Невідомий колір'));
    q.run('UPDATE users SET accent = ? WHERE id = ?', b.accent, req.user.id);
  }
  if (b.login !== undefined) {
    const login = str(b.login, 64);
    if (!/^[\p{L}\p{N}_.\-@]{3,64}$/u.test(login)) fail(400, tr('Логін: від 3 символів, лише літери, цифри та _ . - @'));
    const other = q.get('SELECT id FROM users WHERE login = ?', login);
    if (other && other.id !== req.user.id) fail(409, tr('Такий логін уже зайнятий'));
    q.run('UPDATE users SET login = ? WHERE id = ?', login, req.user.id);
  }
  res.json({ user: selfUser(getUser(req.user.id)) });
});

r.post('/me/password', (req, res) => {
  const b = req.body || {};
  if (!verifyPassword(String(b.old_password || ''), req.user.password_hash)) fail(400, tr('Старий пароль введено неправильно'));
  const np = String(b.new_password || '');
  if (np.length < 6) fail(400, tr('Новий пароль має містити щонайменше 6 символів'));
  q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(np), req.user.id);
  if (b.logout_others) {
    revokeOtherTokens(req.user.id, req.token);
    closeRevokedSessions(req.user.id);
  }
  res.json({ ok: true });
});

// Окремий непрозорий ідентифікатор для списку, без передачі хешу токена.
const sessionId = (hash) => sha256('session:' + hash);

r.get('/me/sessions', (req, res) => {
  const items = q.all('SELECT token_hash, device, created_at, last_used FROM tokens WHERE user_id = ? ORDER BY last_used DESC', req.user.id);
  const mine = sha256(req.token || '');
  res.set('Cache-Control', 'no-store').json({
    items: items.map(({ token_hash: h, ...s }) => ({ ...s, id: sessionId(h), current: h === mine })),
  });
});

r.delete('/me/sessions/:id', (req, res) => {
  const session = q.all('SELECT token_hash FROM tokens WHERE user_id = ?', req.user.id)
    .find((s) => sessionId(s.token_hash) === req.params.id);
  if (!session) fail(404, tr('Сеанс уже завершено або не знайдено'));
  if (session.token_hash === sha256(req.token)) fail(400, tr('Для цього сеансу скористайтеся виходом з облікового запису'));
  q.run('DELETE FROM tokens WHERE user_id = ? AND token_hash = ?', req.user.id, session.token_hash);
  closeRevokedSessions(req.user.id);
  res.json({ ok: true });
});

r.post('/me/sessions/logout-others', (req, res) => {
  revokeOtherTokens(req.user.id, req.token);
  closeRevokedSessions(req.user.id);
  res.json({ ok: true });
});

/** Завантаження нової фотографії профілю. */
r.post('/me/avatar', photoUpload('photo'), async (req, res) => {
  const f = firstFile(req, 'photo');
  if (!f) fail(400, tr('Оберіть фотографію'));
  const result = tx(() => {
    const album = systemAlbum(req.user.id, 'profile');
    const t = now();
    const { id } = q.run(
      'INSERT INTO photos(owner_id, album_id, file, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      req.user.id, album.id, rel(f), int(req.body.width), int(req.body.height), t,
    );
    q.run('UPDATE albums SET updated_at = ? WHERE id = ?', t, album.id);
    q.run('UPDATE users SET avatar = ?, avatar_photo_id = ? WHERE id = ?', rel(f), id, req.user.id);
    return id;
  });
  const blob = photoBlob(rel(f), { width: int(req.body.width), height: int(req.body.height) });
  if (blob) await record(req.user.id, 'avatar', { photo: blob }, (gid) => q.run('UPDATE photos SET gid = ? WHERE id = ?', `${gid}/p`, result));
  res.json({ user: selfUser(getUser(req.user.id)), photo_id: result });
});

r.delete('/me/avatar', async (req, res) => {
  q.run('UPDATE users SET avatar = NULL, avatar_photo_id = NULL WHERE id = ?', req.user.id);
  await record(req.user.id, 'avatar', { photo: null });
  res.json({ user: selfUser(getUser(req.user.id)) });
});

/** «Тикнути» — привіт зі старих часів. */
r.post('/users/:id/poke', (req, res) => {
  const u = loadUser(req.params.id);
  if (u.id === req.user.id) fail(400, tr('Не можна тикнути самого себе'));
  if (u.is_bot) fail(400, tr('Це службовий акаунт новин'));
  notify(u.id, req.user.id, 'poke', 'user', req.user.id);
  res.json({ ok: true });
});

export default r;
