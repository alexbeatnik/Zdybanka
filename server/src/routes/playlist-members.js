import { q, tx } from '../db.js';
import { config } from '../config.js';
import { randomId } from '../../../web/js/p2p/core.js';
import { distribute, inviteRemote, acceptRemote, removeRemote } from '../p2p/playlists.js';
import { startSharing } from '../p2p/collections.js';
import { brief, briefMap, notify } from '../models.js';
import { emit, pushCounters } from '../realtime.js';
import { fail, int } from '../util.js';
import { tr } from '../i18n.js';

export function playlist(user, id, ownerOnly = false) {
  const row = q.get(`SELECT p.id, p.title, p.user_id FROM audio_playlists p
    WHERE p.id = ? AND (p.user_id = ? OR EXISTS (
      SELECT 1 FROM audio_playlist_members m WHERE m.playlist_id = p.id AND m.user_id = ? AND m.joined = 1))`,
    int(id), user, user);
  if (!row || (ownerOnly && row.user_id !== user)) fail(404, tr('Плейлист не знайдено'));
  return row;
}

export function details(list, uid) {
  const owner = uid === list.user_id;
  const people = q.all('SELECT user_id, joined FROM audio_playlist_members WHERE playlist_id = ? AND (joined = 1 OR ?)', list.id, owner);
  const users = briefMap([list.user_id, ...people.map((m) => m.user_id)]);
  const state = q.get(`SELECT replica IS NOT NULL remote, replica IS NOT NULL AND version <= 0 waiting,
    (SELECT COUNT(*) FROM audio_wait WHERE playlist_id = p.id) missing,
    EXISTS (SELECT 1 FROM playlist_ops WHERE playlist_id = p.id AND user_id = ?) pending FROM audio_playlists p WHERE id = ?`, uid, list.id);
  return { ...list, ...state, owner: users.get(list.user_id), members: people.map((m) => ({ ...users.get(m.user_id), joined: !!m.joined })) };
}

export function changed(id, actor, removed = false) {
  distribute(id, removed);
  const people = q.all(`SELECT user_id FROM audio_playlists WHERE id = ?
    UNION ALL SELECT user_id FROM audio_playlist_members WHERE playlist_id = ?`, id, id);
  for (const { user_id } of people) {
    if (user_id !== actor) emit(user_id, 'playlist_changed', { id, removed });
  }
}

export function playlistMembers(r) {
  const path = '/audio/playlists/:list';
  r.get('/audio/playlist-friends', (req, res) => {
    const friends = q.all(`SELECT u.* FROM friends f JOIN users u ON u.id = f.friend_id
      WHERE f.user_id = ? AND u.is_bot = 0 AND (u.is_remote = 0 OR ?) ORDER BY u.last_seen DESC`, req.user.id, config.p2p);
    res.json({ items: friends.map((u) => ({ ...brief(u), remote: !!u.is_remote })) });
  });
  r.post(path + '/invite', (req, res) => {
    const uid = req.user.id;
    const list = playlist(uid, req.params.list, true);
    const ids = req.body?.members;
    if (!Array.isArray(ids) || !ids.length || ids.length > 31 || !ids.every(Number.isSafeInteger)) fail(400, tr('Оберіть друзів'));
    const existing = new Set(q.all('SELECT user_id FROM audio_playlist_members WHERE playlist_id = ?', list.id).map((m) => m.user_id));
    const fresh = [...new Set(ids)].filter((id) => !existing.has(id));
    if (existing.size + fresh.length > 31) fail(400, tr('У плейлисті може бути до 32 людей'));
    const remote = new Set();
    tx(() => {
      if (!existing.size && fresh.length) startSharing(list);
      for (const id of fresh) {
        const friend = q.get(`SELECT u.is_remote FROM friends f JOIN users u ON u.id = f.friend_id
          WHERE f.user_id = ? AND u.id = ? AND u.is_bot = 0`, uid, id);
        if (id === uid || !friend || (friend.is_remote && !config.p2p)) fail(403, tr('Запросити можна лише друзів'));
        q.run('INSERT INTO audio_playlist_members(playlist_id, user_id, token) VALUES (?, ?, ?)', list.id, id, friend.is_remote ? randomId() : null);
        if (friend.is_remote) {
          remote.add(id);
          inviteRemote(list.id, id);
        }
      }
    });
    for (const id of fresh) {
      if (remote.has(id)) continue;
      notify(id, uid, 'playlist_invite', 'playlist', list.id, list.title);
      emit(id, 'playlist_changed', { id: list.id });
    }
    res.json({ ok: true });
  });

  r.post(path + '/join', (req, res) => {
    const id = int(req.params.list);
    const uid = req.user.id;
    tx(() => {
      if (!q.run('UPDATE audio_playlist_members SET joined = 1 WHERE playlist_id = ? AND user_id = ? AND joined = 0', id, uid).changes) {
        fail(404, tr('Запрошення вже недоступне'));
      }
      q.run("DELETE FROM notifications WHERE object_type = 'playlist' AND object_id = ? AND user_id = ?", id, uid);
      acceptRemote(id, uid);
      pushCounters(uid);
      changed(id, uid);
    });
    res.json({ ok: true });
  });

  r.delete(path + '/members/:user', (req, res) => {
    const id = int(req.params.list);
    const user = int(req.params.user);
    if (req.user.id !== user) playlist(req.user.id, id, true);
    tx(() => {
      removeRemote(id, user);
      if (!q.run('DELETE FROM audio_playlist_members WHERE playlist_id = ? AND user_id = ?', id, user).changes) {
        fail(404, tr('Учасника не знайдено'));
      }
      q.run('DELETE FROM audio_playlists WHERE id = ? AND replica = ?', id, user);
      pushCounters(user);
      if (user !== req.user.id) emit(user, 'playlist_changed', { id, removed: true });
      changed(id, req.user.id);
    });
    res.json({ ok: true });
  });
}
