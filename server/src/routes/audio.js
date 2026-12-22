import { Router } from 'express';
import { audioLibrary } from './audio-library.js';
import { playlist } from './playlist-members.js';
import { q, tx } from '../db.js';
import { requireAuth } from '../auth.js';
import {
  serAudio, loadMediaFlags, getUser, brief, deleteAudio, isRemoteUser, canSeeMedia, hiddenProfile, audioSeenSql,
} from '../models.js';
import { photoUpload, audioUpload, firstFile, rel } from '../upload.js';
import { removeUpload, now, str, int, fail, page, ids } from '../util.js';
import { enqueue, initialStatus } from '../media.js';
import { publishAudio, audioEdited, mediaDeleted, audioRemoved, shareAdds } from '../p2p/share.js';
import { wantFile } from '../p2p/space.js';
import { fetchSoon } from '../p2p/net.js';
import { tr } from '../i18n.js';

const logP2p = (e) => console.error(tr('P2P: музика не записалася в журнал:'), e);

const r = Router();
r.use(requireAuth);

/** Трек; з viewer — лише той, який глядач бачить (трек друга іншої людини пристрою — його друзям чи з видимої музики й дописів). */
function loadAudio(id, viewer) {
  const a = q.get('SELECT * FROM audios WHERE id = ?', int(id));
  if (!a || (viewer && !canSeeMedia(viewer.id, 'audio', a))) fail(404, tr('Аудіозапис не знайдено'));
  return a;
}

const withAdded = (rows, viewerId) => {
  loadMediaFlags(rows);
  const flags = new Map(q.all(`SELECT j.value id, ua.audio_id IS NOT NULL added, f.audio_id IS NOT NULL favorite
    FROM json_each(?) j
    LEFT JOIN user_audios ua ON ua.user_id = ? AND ua.audio_id = j.value
    LEFT JOIN audio_favorites f ON f.user_id = ? AND f.audio_id = j.value`,
    ids(rows.map((a) => a.id)), viewerId, viewerId).map((r) => [r.id, r]));
  return rows.map((a) => {
    const { added, favorite } = flags.get(a.id);
    return { ...serAudio(a, added), favorite: !!favorite, played_at: a.played_at };
  });
};

audioLibrary(r, loadAudio, withAdded);
const trackNumber = (v) => Math.max(0, Math.min(9999, int(v)));

/** Аудіозаписи користувача (його плейлист). */
r.get('/audio', (req, res) => {
  const uid = int(req.query.user_id) || req.user.id;
  const u = getUser(uid);
  if (!u) fail(404, tr('Користувача не знайдено'));
  if (hiddenProfile(req.user.id, u)) return res.json({ owner: brief(u), count: 0, matched: 0, items: [], hidden: true });
  const { offset, limit } = page(req, 500, 2000);
  const text = str(req.query.q, 100).toLowerCase();
  const filter = text ? " AND instr(ulower(a.artist || ' ' || a.title || ' ' || a.album), ?) > 0" : '';
  const from = ` FROM audios a JOIN user_audios ua ON ua.audio_id = a.id WHERE ua.user_id = ?${filter}`;
  const args = text ? [uid, text] : [uid];
  const rows = q.all(`SELECT a.*${from} ORDER BY ua.added_at DESC, a.id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  const count = q.val('SELECT COUNT(*) FROM user_audios WHERE user_id = ?', uid);
  const matched = text ? q.val('SELECT COUNT(*)' + from, ...args) : count;
  res.json({ owner: brief(u), count, matched, items: withAdded(rows, req.user.id) });
});

/** Уся музика в мережі (пошук). */
r.get('/audio/search', (req, res) => {
  const { offset, limit } = page(req, 100, 1000);
  const text = str(req.query.q, 100).toLowerCase();
  const where = [audioSeenSql('audios')]; // музика друзів інших людей пристрою — лише їхнім друзям
  const args = [req.user.id, req.user.id];
  if (text) {
    where.push("instr(ulower(artist || ' ' || title || ' ' || album), ?) > 0");
    args.push(text);
  }
  if (req.query.exclude_playlist) {
    const list = playlist(req.user.id, req.query.exclude_playlist);
    where.push('id NOT IN (SELECT audio_id FROM audio_playlist_items WHERE playlist_id = ?)');
    args.push(list.id);
  }
  const filter = where.length ? ' WHERE ' + where.join(' AND ') : '';
  const total = q.val('SELECT COUNT(*) FROM audios' + filter, ...args);
  const rows = q.all(`SELECT * FROM audios${filter} ORDER BY id DESC LIMIT ? OFFSET ?`, ...args, limit, offset);
  res.json({ count: total, items: withAdded(rows, req.user.id) });
});

/** Завантаження одного треку: multipart audio + artist, title, duration. */
r.post('/audio', audioUpload(), (req, res) => {
  const f = firstFile(req, 'audio');
  if (!f) fail(400, tr('Оберіть аудіофайл'));
  const b = req.body || {};
  let artist = str(b.artist, 200);
  let title = str(b.title, 200);
  if (!artist && !title) {
    const base = f.originalname.replace(/\.[^.]+$/, '').replace(/_/g, ' ');
    const m = base.split(/\s+[-–—]\s+/);
    if (m.length >= 2) {
      artist = m[0].trim();
      title = m.slice(1).join(' - ').trim();
    } else title = base.trim();
  }
  const t = now();
  const id = tx(() => {
    const aid = q.run('INSERT INTO audios(owner_id, artist, title, file, duration, created_at, status, size, album, track_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      req.user.id, artist || 'Невідомий виконавець', title || 'Без назви', rel(f), Math.max(0, Number(b.duration) || 0), t, initialStatus('audio'), f.size || 0, // i18n-skip
      str(b.album, 200), trackNumber(b.track_no)).id;
    q.run('INSERT INTO user_audios(user_id, audio_id, added_at) VALUES (?, ?, ?)', req.user.id, aid, t);
    return aid;
  });
  enqueue('audio', id);
  publishAudio(id).catch(logP2p);
  res.status(201).json(serAudio(loadAudio(id), true));
});

r.post('/audio/:id/add', (req, res) => {
  const a = loadAudio(req.params.id, req.user);
  q.run('INSERT OR IGNORE INTO user_audios(user_id, audio_id, added_at) VALUES (?, ?, ?)', req.user.id, a.id, now());
  shareAdds().catch(logP2p);
  // трек друга, якого ще немає на цьому пристрої: додали собі — завантажити першим, щойно друг буде поруч
  if (a.status === 'fetch' && wantFile(a.file)) fetchSoon();
  res.json(serAudio(a, true));
});

r.delete('/audio/:id/add', async (req, res) => {
  const a = loadAudio(req.params.id);
  const uaGid = q.val('SELECT gid FROM user_audios WHERE user_id = ? AND audio_id = ?', req.user.id, a.id);
  q.run('DELETE FROM user_audios WHERE user_id = ? AND audio_id = ?', req.user.id, a.id);
  await audioRemoved(req.user.id, a, uaGid);
  res.json(serAudio(a, false));
});

function editableAudio(req) {
  const a = loadAudio(req.params.id);
  if (a.owner_id !== req.user.id && !req.user.is_owner) fail(403, tr('Редагувати може лише той, хто завантажив'));
  if (isRemoteUser(a.owner_id)) fail(403, tr('Це трек друга з іншого пристрою — змінити його може лише він'));
  return a;
}

r.post('/audio/:id/cover', photoUpload('cover', 'thumbs'), (req, res) => {
  const file = firstFile(req, 'cover');
  if (!file) fail(400, tr('Оберіть обкладинку'));
  let a;
  try {
    a = editableAudio(req);
    q.run('UPDATE audios SET cover = ? WHERE id = ?', rel(file), a.id);
  } catch (e) {
    removeUpload(rel(file));
    throw e;
  }
  if (a.cover) removeUpload(a.cover);
  res.json({ cover: serAudio(loadAudio(a.id)).cover });
});

r.delete('/audio/:id/cover', (req, res) => {
  const a = editableAudio(req);
  q.run('UPDATE audios SET cover = NULL WHERE id = ?', a.id);
  if (a.cover) removeUpload(a.cover);
  res.json({ cover: null });
});

r.patch('/audio/:id', async (req, res) => {
  const a = editableAudio(req);
  const b = req.body || {};
  q.run('UPDATE audios SET artist = ?, title = ?, album = ?, track_no = ?, duration = CASE WHEN ? > 0 THEN ? ELSE duration END WHERE id = ?',
    b.artist !== undefined ? str(b.artist, 200) || a.artist : a.artist,
    b.title !== undefined ? str(b.title, 200) || a.title : a.title,
    b.album !== undefined ? str(b.album, 200) : a.album,
    b.track_no !== undefined ? trackNumber(b.track_no) : a.track_no,
    Number(b.duration) || 0, Number(b.duration) || 0, a.id);
  const fresh = loadAudio(a.id);
  if (['artist', 'title', 'album', 'track_no'].some((k) => fresh[k] !== a[k])) await audioEdited(fresh);
  res.json(serAudio(fresh, !!q.get('SELECT 1 FROM user_audios WHERE user_id = ? AND audio_id = ?', req.user.id, a.id)));
});

/** Повністю видалити файл з сервера (той, хто завантажив, або власник пристрою). */
r.delete('/audio/:id', async (req, res) => {
  const a = loadAudio(req.params.id);
  if (a.owner_id !== req.user.id && !req.user.is_owner) fail(403, tr('Видалити файл може лише той, хто його завантажив'));
  tx(() => deleteAudio(a));
  await mediaDeleted('audio', a);
  res.json({ ok: true });
});

export default r;
