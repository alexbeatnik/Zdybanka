import { randomId } from '../../../web/js/p2p/core.js';
import { privateChange, favoriteChanged } from '../p2p/collections.js';
import { editTracks } from '../p2p/playlists.js';
import { q, tx } from '../db.js';
import { fail, int, mediaUrl, now, page, str } from '../util.js';
import { playlist, playlistMembers, details, changed } from './playlist-members.js';
import { personalMusic, clearResume } from '../p2p/personal-music.js';
import { tr } from '../i18n.js';

function title(body) {
  const name = str(body?.title, 100);
  if (!name) fail(400, tr('Введіть назву плейлиста'));
  return name;
}

// Для приватних даних завжди беремо профіль із сесії, навіть якщо в запиті є user_id.
export function audioLibrary(r, loadAudio, withAdded) {
  playlistMembers(r);
  personalMusic(r, loadAudio, withAdded);
  r.get('/audio/groups', (req, res) => {
    const albums = req.query.by === 'albums';
    const by = albums ? 'ulower(a.artist), ulower(a.album)' : 'ulower(a.artist)';
    const rows = q.all(`SELECT MIN(a.artist) artist, ${albums ? 'MIN(a.album)' : 'NULL'} album,
      COUNT(*) count, MAX(a.cover) cover FROM user_audios ua JOIN audios a ON a.id = ua.audio_id
      WHERE ua.user_id = ? GROUP BY ${by} ORDER BY ${albums ? "album = '', ulower(album)," : ''} ulower(artist)`, req.user.id);
    res.set('Cache-Control', 'private, no-store').json({ items: rows.map((g) => ({ ...g, cover: mediaUrl(g.cover) })) });
  });

  r.get('/audio/playlists', (req, res) => {
    const rows = q.all(`SELECT p.id, p.title, p.user_id,
      (SELECT COUNT(*) FROM audio_playlist_members WHERE playlist_id = p.id AND joined = 1) members,
      COUNT(i.audio_id) count, MAX(a.cover) cover,
      MAX(CASE WHEN i.audio_id = ? THEN 1 ELSE 0 END) included
      FROM audio_playlists p LEFT JOIN audio_playlist_items i ON i.playlist_id = p.id
      LEFT JOIN audios a ON a.id = i.audio_id WHERE p.user_id = ? OR p.id IN
        (SELECT playlist_id FROM audio_playlist_members WHERE user_id = ? AND joined = 1)
      GROUP BY p.id ORDER BY p.id DESC`, int(req.query.audio_id), req.user.id, req.user.id);
    const invites = q.all(`SELECT p.id, p.title, trim(u.first_name || ' ' || u.last_name) owner
      FROM audio_playlist_members m JOIN audio_playlists p ON p.id = m.playlist_id JOIN users u ON u.id = p.user_id
      WHERE m.user_id = ? AND m.joined = 0 ORDER BY p.id DESC`, req.user.id);
    res.set('Cache-Control', 'private, no-store').json({ invites, items: rows.map((g) => ({ ...g, included: !!g.included, cover: mediaUrl(g.cover) })) });
  });

  r.post('/audio/playlists', (req, res) => {
    const name = title(req.body);
    const track = req.body.audio_id == null ? null : loadAudio(req.body.audio_id, req.user);
    const id = tx(() => {
      const list = q.run('INSERT INTO audio_playlists(user_id, title, gid) VALUES (?, ?, ?)', req.user.id, name, randomId()).id;
      if (track) editTracks(list, req.user.id, track.id, 'add');
      privateChange(list);
      return list;
    });
    res.status(201).json({ id, title: name });
  });

  r.patch('/audio/playlists/:list', (req, res) => {
    const { id } = playlist(req.user.id, req.params.list, true);
    const name = title(req.body);
    tx(() => {
      q.run('UPDATE audio_playlists SET title = ? WHERE id = ?', name, id);
      changed(id, req.user.id);
    });
    res.json({ id, title: name });
  });

  r.delete('/audio/playlists/:list', (req, res) => {
    const { id } = playlist(req.user.id, req.params.list, true);
    tx(() => {
      changed(id, req.user.id, true);
      q.run('DELETE FROM audio_playlists WHERE id = ?', id);
    });
    res.json({ ok: true });
  });

  const itemPath = '/audio/playlists/:list/:track';
  for (const method of ['put', 'delete', 'patch']) r[method](itemPath, (req, res) => {
    const { id } = playlist(req.user.id, req.params.list);
    const op = method === 'patch' ? req.body?.direction : method === 'put' ? 'add' : 'remove';
    if (method === 'patch' && !['up', 'down'].includes(op)) fail(400, tr('Оберіть напрямок переміщення'));
    const track = op === 'add' ? loadAudio(req.params.track, req.user).id : int(req.params.track);
    tx(() => {
      editTracks(id, req.user.id, track, op);
      changed(id, req.user.id);
    });
    res.json({ ok: true });
  });

  r.put('/audio/:id/favorite', (req, res) => {
    const { id, gid } = loadAudio(req.params.id, req.user);
    if (typeof req.body?.favorite !== 'boolean') fail(400, tr('Вкажіть стан позначки'));
    tx(() => {
      if (req.body.favorite) q.run('INSERT OR IGNORE INTO audio_favorites(user_id, audio_id) VALUES (?, ?)', req.user.id, id);
      else q.run('DELETE FROM audio_favorites WHERE user_id = ? AND audio_id = ?', req.user.id, id);
      favoriteChanged(req.user.id, gid, req.body.favorite);
    });
    res.json({ favorite: req.body.favorite });
  });

  r.put('/audio/:id/played', (req, res) => {
    const { id } = loadAudio(req.params.id, req.user);
    q.run('INSERT OR REPLACE INTO audio_history(user_id, audio_id, played_at) VALUES (?, ?, ?)', req.user.id, id, now());
    res.json({ ok: true });
  });
  r.delete('/audio/history/:id', (req, res) => {
    const id = int(req.params.id);
    if (id > 0) clearResume(req.user.id, id);
    q.run('DELETE FROM audio_history WHERE user_id = ? AND audio_id = ?', req.user.id, int(req.params.id));
    res.json({ ok: true });
  });
  r.delete('/audio/history', (req, res) => {
    clearResume(req.user.id);
    q.run('DELETE FROM audio_history WHERE user_id = ?', req.user.id);
    res.json({ ok: true });
  });

  r.get('/audio/library', (req, res) => {
    const { view } = req.query;
    const uid = req.user.id;
    const args = [uid];
    let list, from, order;
    if (view === 'playlist') {
      list = details(playlist(uid, req.query.id), uid);
      args[0] = list.id;
      from = 'audio_playlist_items i ON i.audio_id = a.id WHERE i.playlist_id = ?';
      order = 'i.position';
    } else if (view === 'favorites' || view === 'history') {
      from = (view === 'favorites' ? 'audio_favorites' : 'audio_history') + ' i ON i.audio_id = a.id WHERE i.user_id = ?';
      order = 'i.id DESC';
    } else if (view === 'album' || view === 'artist') {
      from = 'user_audios i ON i.audio_id = a.id WHERE i.user_id = ? AND ulower(a.artist) = ulower(?)';
      args.push(str(req.query.artist, 200));
      if (view === 'album') {
        from += ' AND ulower(a.album) = ulower(?)';
        args.push(str(req.query.album, 200));
      }
      order = 'ulower(a.album), a.track_no = 0, a.track_no, ulower(a.title), a.id';
    } else fail(400, tr('Невідомий розділ музики'));
    const query = ' FROM audios a JOIN ' + from;
    const count = q.val('SELECT COUNT(*)' + query, ...args);
    const text = str(req.query.q, 100);
    const filter = text ? " AND instr(ulower(a.artist || ' ' || a.title || ' ' || a.album), ulower(?)) > 0" : '';
    if (text) args.push(text);
    const { limit, offset } = page(req, 500, 1000);
    const rows = q.all(`SELECT a.*${view === 'history' ? ', i.played_at' : ''}${query}${filter} ORDER BY ${order} LIMIT ? OFFSET ?`, ...args, limit, offset);
    const matched = text ? q.val('SELECT COUNT(*)' + query + filter, ...args) : count;
    res.set('Cache-Control', 'private, no-store').json({ list, count, matched, items: withAdded(rows, uid) });
  });
}
