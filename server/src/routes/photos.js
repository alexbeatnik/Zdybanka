import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireAuth } from '../auth.js';
import {
  brief, getUser, serPhoto, likeInfo, listComments, deletePhoto, selfUser, canSeeRemote, canSeeMedia, hiddenProfile,
} from '../models.js';
import { uploader, rel } from '../upload.js';
import { config } from '../config.js';
import { now, str, int, fail, page, mediaUrl } from '../util.js';
import { shareAvatar, keepAvatar } from '../p2p/store.js';
import { stored, tr } from '../i18n.js';

const r = Router();
r.use(requireAuth);

/** Альбом; з viewer — лише той, який глядач бачить (альбоми друга іншої людини пристрою бачать лише його друзі). */
function loadAlbum(id, viewer) {
  const a = q.get('SELECT * FROM albums WHERE id = ?', int(id));
  if (!a || (viewer && !canSeeRemote(viewer.id, a.owner_id))) fail(404, tr('Альбом не знайдено'));
  return a;
}
/** Фото; з viewer — лише те, яке глядач бачить: у видимому альбомі чи у видимому дописі. */
function loadPhoto(id, viewer) {
  const p = q.get('SELECT * FROM photos WHERE id = ?', int(id));
  if (!p || (viewer && !canSeeMedia(viewer.id, 'photo', p))) fail(404, tr('Фотографію не знайдено'));
  return p;
}
const canEdit = (ownerId, user) => ownerId === user.id || !!user.is_owner;

const serAlbum = (a) => ({
  id: a.id, owner_id: a.owner_id, title: stored(a.title), description: a.description, kind: a.kind,
  count: a.cnt ?? q.val('SELECT COUNT(*) FROM photos WHERE album_id = ?', a.id),
  cover: mediaUrl(a.cover !== undefined ? a.cover : q.val('SELECT file FROM photos WHERE album_id = ? ORDER BY id DESC LIMIT 1', a.id)),
  created_at: a.created_at, updated_at: a.updated_at,
});

r.get('/users/:id/albums', (req, res) => {
  const u = getUser(int(req.params.id));
  if (!u) fail(404, tr('Користувача не знайдено'));
  if (hiddenProfile(req.user.id, u)) return res.json({ owner: brief(u), items: [], hidden: true });
  const rows = q.all(
    `SELECT a.*, (SELECT COUNT(*) FROM photos p WHERE p.album_id = a.id) AS cnt,
       (SELECT file FROM photos p WHERE p.album_id = a.id ORDER BY p.id DESC LIMIT 1) AS cover
     FROM albums a WHERE a.owner_id = ? ORDER BY a.updated_at DESC`, u.id,
  );
  res.json({ owner: brief(u), items: rows.map(serAlbum) });
});

r.get('/users/:id/photos', (req, res) => {
  const uid = int(req.params.id);
  const { offset, limit } = page(req, 40, 200);
  if (hiddenProfile(req.user.id, getUser(uid))) return res.json({ count: 0, items: [], hidden: true });
  const total = q.val('SELECT COUNT(*) FROM photos WHERE owner_id = ?', uid);
  const rows = q.all('SELECT * FROM photos WHERE owner_id = ? ORDER BY id DESC LIMIT ? OFFSET ?', uid, limit, offset);
  res.json({ count: total, items: rows.map(serPhoto) });
});

r.post('/albums', (req, res) => {
  const b = req.body || {};
  const title = str(b.title, 100);
  if (!title) fail(400, tr('Вкажіть назву альбому'));
  const t = now();
  const { id } = q.run('INSERT INTO albums(owner_id, title, description, created_at, updated_at) VALUES (?, ?, ?, ?, ?)', req.user.id, title, str(b.description, 2000), t, t);
  res.status(201).json(serAlbum(loadAlbum(id)));
});

r.get('/albums/:id', (req, res) => {
  const a = loadAlbum(req.params.id, req.user);
  const photos = q.all('SELECT * FROM photos WHERE album_id = ? ORDER BY id DESC', a.id).map(serPhoto);
  res.json({ ...serAlbum(a), owner: brief(getUser(a.owner_id)), photos, can_edit: canEdit(a.owner_id, req.user) });
});

r.patch('/albums/:id', (req, res) => {
  const a = loadAlbum(req.params.id);
  if (!canEdit(a.owner_id, req.user)) fail(403, tr('Немає прав'));
  const b = req.body || {};
  const title = b.title !== undefined ? str(b.title, 100) : a.title;
  if (!title) fail(400, tr('Вкажіть назву альбому'));
  q.run('UPDATE albums SET title = ?, description = ? WHERE id = ?', title, b.description !== undefined ? str(b.description, 2000) : a.description, a.id);
  res.json(serAlbum(loadAlbum(a.id)));
});

r.delete('/albums/:id', async (req, res) => {
  const a = loadAlbum(req.params.id);
  if (!canEdit(a.owner_id, req.user)) fail(403, tr('Немає прав'));
  await keepAvatar(a.owner_id, () => tx(() => {
    for (const p of q.all('SELECT * FROM photos WHERE album_id = ?', a.id)) deletePhoto(p);
    q.run('DELETE FROM albums WHERE id = ?', a.id);
  }));
  res.json({ ok: true });
});

/** Завантаження фотографій в альбом (до 50 за раз, поле photos). */
r.post('/albums/:id/photos', uploader({ photos: { kind: 'image', dir: 'photos', maxCount: 50 } }, config.maxPhotoMB), (req, res) => {
  const a = loadAlbum(req.params.id);
  if (a.owner_id !== req.user.id) fail(403, tr('Можна завантажувати лише у власні альбоми'));
  const files = (req.files && req.files.photos) || [];
  if (!files.length) fail(400, tr('Оберіть фотографії'));
  const t = now();
  const created = tx(() => {
    const list = files.map((f) => q.run('INSERT INTO photos(owner_id, album_id, file, created_at) VALUES (?, ?, ?, ?)', req.user.id, a.id, rel(f), t).id);
    q.run('UPDATE albums SET updated_at = ? WHERE id = ?', t, a.id);
    return list;
  });
  const rows = q.all('SELECT * FROM photos WHERE id IN (SELECT value FROM json_each(?)) ORDER BY id DESC', JSON.stringify(created));
  res.status(201).json({ items: rows.map(serPhoto) });
});

r.get('/photos/:id', (req, res) => {
  const p = loadPhoto(req.params.id, req.user);
  const album = loadAlbum(p.album_id);
  // Сусідні фото в альбомі (альбом показується від нових до старих). Фото друга іншої людини пристрою з допису,
  // який глядач бачить, — без решти альбому
  const ordered = canSeeRemote(req.user.id, p.owner_id)
    ? q.all('SELECT id FROM photos WHERE album_id = ? ORDER BY id DESC', album.id).map((x) => x.id) : [p.id];
  const idx = ordered.indexOf(p.id);
  res.json({
    ...serPhoto(p),
    ...likeInfo('photo', p.id, req.user.id),
    owner: brief(getUser(p.owner_id)),
    album: { id: album.id, title: stored(album.title), kind: album.kind },
    index: idx + 1,
    total: ordered.length,
    prev_id: ordered[(idx - 1 + ordered.length) % ordered.length],
    next_id: ordered[(idx + 1) % ordered.length],
    is_avatar: q.val('SELECT avatar_photo_id FROM users WHERE id = ?', p.owner_id) === p.id,
    can_edit: canEdit(p.owner_id, req.user),
    comments: listComments('photo', p.id, req.user, [p.owner_id]),
  });
});

r.patch('/photos/:id', (req, res) => {
  const p = loadPhoto(req.params.id);
  if (!canEdit(p.owner_id, req.user)) fail(403, tr('Немає прав'));
  const b = req.body || {};
  let albumId = p.album_id;
  if (b.album_id !== undefined) {
    const a = loadAlbum(b.album_id);
    if (a.owner_id !== p.owner_id) fail(400, tr('Альбом належить іншому користувачу'));
    albumId = a.id;
  }
  q.run('UPDATE photos SET caption = ?, album_id = ? WHERE id = ?', b.caption !== undefined ? str(b.caption, 2000) : p.caption, albumId, p.id);
  res.json(serPhoto(loadPhoto(p.id)));
});

r.delete('/photos/:id', async (req, res) => {
  const p = loadPhoto(req.params.id);
  if (!canEdit(p.owner_id, req.user)) fail(403, tr('Немає прав'));
  await keepAvatar(p.owner_id, () => tx(() => deletePhoto(p)));
  res.json({ ok: true });
});

/** Зробити фото головним (аватаром). */
r.post('/photos/:id/avatar', async (req, res) => {
  const p = loadPhoto(req.params.id);
  if (p.owner_id !== req.user.id) fail(403, tr('Це не ваше фото'));
  q.run('UPDATE users SET avatar = ?, avatar_photo_id = ? WHERE id = ?', p.file, p.id, req.user.id);
  await shareAvatar(req.user.id, p);
  res.json({ user: selfUser(getUser(req.user.id)) });
});

export default r;
