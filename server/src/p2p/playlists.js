// Власник упорядковує зміни, копії надсилають лише окремі дії.
// Листи можуть приходити повторно й у довільному порядку.
import { q, tx } from '../db.js';
import { fail } from '../util.js';
import { notify } from '../models.js';
import { emit, pushCounters } from '../realtime.js';
import { events } from './store.js';
import { privateChange, references, replaceTracks, validList } from './collections.js';
import { isGid, isMailId } from '../../../web/js/p2p/core.js';
import { tr } from '../i18n.js';

const byId = (id) => q.get('SELECT * FROM audio_playlists WHERE id = ?', id);
const member = (id, uid) => q.get('SELECT * FROM audio_playlist_members WHERE playlist_id = ? AND user_id = ?', id, uid);
const rememberClosed = (uid, owner, token) => q.run('INSERT OR IGNORE INTO playlist_closed VALUES (?, ?, ?)', uid, owner, token);
const pending = (id, uid) => q.all('SELECT * FROM playlist_ops WHERE playlist_id = ? AND user_id = ? ORDER BY seq', id, uid);
const gidId = (gid) => q.val('SELECT id FROM audios WHERE gid = ?', gid);

function mail(list, person, op, extra = {}) {
  if (!person?.token) return;
  const { gid, user_id: owner, replica } = list;
  const playlist = { gid, token: person.token, op, ...extra };
  q.run('INSERT INTO playlist_outbox(sender, recipient, device, payload) VALUES (?, ?, ?, ?)',
    replica || owner, replica ? owner : person.user_id, person.device, JSON.stringify({ playlist }));
  queueMicrotask(() => events.emit('group_outbox'));
}

export function inviteRemote(id, uid) {
  const list = byId(id);
  q.run('UPDATE audio_playlists SET version = version + 1 WHERE id = ?', id);
  mail(list, member(id, uid), 'invite', { title: list.title, version: list.version + 1 });
}
export function acceptRemote(id, uid) {
  const list = byId(id);
  if (list.replica === uid) mail(list, member(id, uid), 'join');
}
export function removeRemote(id, uid) {
  const list = byId(id);
  const m = member(id, uid);
  if (!m?.token) return;
  mail(list, m, list.replica ? 'leave' : 'close');
  if (list.replica) rememberClosed(uid, list.user_id, m.token);
}

function close(list, uid, token) {
  rememberClosed(uid, list.user_id, token);
  q.run('DELETE FROM audio_playlists WHERE id = ?', list.id);
  pushCounters(uid);
  emit(uid, 'playlist_changed', { id: list.id, removed: true });
}

export function distribute(id, removed = false) {
  const list = byId(id);
  if (!list || list.replica) return;
  privateChange(id, removed);
  const members = q.all('SELECT * FROM audio_playlist_members WHERE playlist_id = ? AND token IS NOT NULL', id);
  if (!members.length) return;
  if (removed) {
    for (const m of members) mail(list, m, 'close');
    return;
  }
  q.run('UPDATE audio_playlists SET version = version + 1 WHERE id = ?', id);
  if (!members.some((m) => m.joined)) return;
  const refs = references(id);
  for (const m of members) {
    if (m.joined) mail(list, m, 'snapshot', { title: list.title, refs, version: list.version + 1, ack: m.seq });
  }
}
events.on('playlist_track_ready', distribute);

function apply(id, op, track, gid, strict = false) {
  const pos = track ? q.val('SELECT position FROM audio_playlist_items WHERE playlist_id = ? AND audio_id = ?', id, track)
    : q.val('SELECT position FROM audio_wait WHERE playlist_id = ? AND gid = ?', id, gid);
  if (op === 'add') {
    if (pos) return;
    const next = q.val(`SELECT MAX(COALESCE((SELECT MAX(position) FROM audio_playlist_items WHERE playlist_id = ?), 0),
      COALESCE((SELECT MAX(position) FROM audio_wait WHERE playlist_id = ?), 0)) + 1`, id, id);
    if (track) q.run('INSERT INTO audio_playlist_items VALUES (?, ?, ?)', id, track, next);
    else if (!q.val('SELECT 1 FROM p2p_gone WHERE gid = ?', gid)) q.run('INSERT INTO audio_wait VALUES (?, ?, ?)', id, gid, next);
  } else if (op === 'remove') {
    if (track) q.run('DELETE FROM audio_playlist_items WHERE playlist_id = ? AND audio_id = ?', id, track);
    else q.run('DELETE FROM audio_wait WHERE playlist_id = ? AND gid = ?', id, gid);
  } else {
    if (!pos) {
      if (strict) fail(404, tr('Трек не знайдено у плейлисті'));
      return;
    }
    const neighbor = q.val(`SELECT position FROM (
      SELECT position FROM audio_playlist_items WHERE playlist_id = ? UNION ALL SELECT position FROM audio_wait WHERE playlist_id = ?
    ) WHERE position ${op === 'up' ? '< ? ORDER BY position DESC' : '> ? ORDER BY position ASC'} LIMIT 1`, id, id, pos);
    if (neighbor) for (const table of ['audio_playlist_items', 'audio_wait']) {
      q.run(`UPDATE ${table} SET position = CASE WHEN position = ? THEN ? ELSE ? END
        WHERE playlist_id = ? AND position IN (?, ?)`, pos, neighbor, pos, id, pos, neighbor);
    }
  }
}

export function editTracks(id, uid, track, op) {
  const list = byId(id);
  if (list.replica) {
    const gid = q.val('SELECT gid FROM audios WHERE id = ?', track);
    if (!isGid(gid)) fail(409, tr('Дочекайтеся синхронізації треку з мережею'));
    if (list.version <= 0) fail(409, tr('Очікуємо підтвердження від власника'));
    const m = member(id, uid);
    const seq = m.seq + 1;
    q.run('UPDATE audio_playlist_members SET seq = ? WHERE playlist_id = ? AND user_id = ?', seq, id, uid);
    q.run('INSERT INTO playlist_ops VALUES (?, ?, ?, ?, ?)', id, uid, seq, op, gid);
    mail(list, m, 'edit', { seq, action: op, track: gid });
  }
  apply(id, op, track, null, true);
}

function receiveOwner(uid, sender, device, data) {
  const { gid, token, op, version, ack, title, refs } = data;
  const list = q.get('SELECT * FROM audio_playlists WHERE user_id = ? AND replica = ? AND gid = ?', sender, uid, gid);
  const m = list && member(list.id, uid);
  if (q.val('SELECT 1 FROM playlist_closed WHERE user_id = ? AND owner = ? AND token = ?', uid, sender, token)) return;
  if (op === 'close') {
    if (m?.token === token) {
      if (m.device === device) close(list, uid, token);
    } else rememberClosed(uid, sender, token);
  } else if (op === 'invite') {
    if (!Number.isSafeInteger(version) || version <= 0 || typeof title !== 'string' || !title.trim() || title.length > 100) return;
    if (list) {
      if (m?.device !== device || m.token === token || version <= Math.abs(list.version)) return;
      close(list, uid, m.token);
    }
    // Від’ємна версія позначає запрошення до першого підтвердженого списку.
    const id = q.run('INSERT INTO audio_playlists(user_id, title, gid, replica, version) VALUES (?, ?, ?, ?, ?)', sender, title, gid, uid, -version).id;
    q.run('INSERT INTO audio_playlist_members(playlist_id, user_id, token, device) VALUES (?, ?, ?, ?)', id, uid, token, device);
    notify(uid, sender, 'playlist_invite', 'playlist', id, title);
    emit(uid, 'playlist_changed', { id });
  } else if (op === 'snapshot' && m?.joined && m.token === token && m.device === device &&
      Number.isSafeInteger(version) && version > Math.abs(list.version) && Number.isSafeInteger(ack) && ack >= 0 && ack <= m.seq && validList(data)) {
    q.run('UPDATE audio_playlists SET title = ?, version = ? WHERE id = ?', title, version, list.id);
    replaceTracks(list.id, refs);
    q.run('DELETE FROM playlist_ops WHERE playlist_id = ? AND user_id = ? AND seq <= ?', list.id, uid, ack);
    for (const r of pending(list.id, uid)) apply(list.id, r.op, gidId(r.gid), r.gid);
    emit(uid, 'playlist_changed', { id: list.id });
  }
}

events.on('playlist_mail', ({ uid, sender, device, data }) => tx(() => {
  const { gid, token, op, seq, action, track } = data;
  if (!isMailId(gid) || !isMailId(token)) return;
  if (['invite', 'close', 'snapshot'].includes(op)) return receiveOwner(uid, sender, device, data);
  const id = q.val('SELECT id FROM audio_playlists WHERE user_id = ? AND gid = ? AND replica IS NULL', uid, gid);
  const m = id && member(id, sender);
  if (!m || m.token !== token || (m.device && m.device !== device)) return;
  if (op === 'join' && !m.joined) {
    q.run('UPDATE audio_playlist_members SET device = ?, joined = 1 WHERE playlist_id = ? AND user_id = ?', device, id, sender);
  } else if (op === 'leave') {
    q.run('DELETE FROM audio_playlist_members WHERE playlist_id = ? AND user_id = ?', id, sender);
  } else if (op === 'edit' && m.joined && isGid(track) && Number.isSafeInteger(seq) && seq > m.seq &&
      ['add', 'remove', 'up', 'down'].includes(action)) {
    q.run('INSERT OR IGNORE INTO playlist_ops VALUES (?, ?, ?, ?, ?)', id, sender, seq, action, track);
    for (const r of pending(id, sender)) {
      if (r.seq !== m.seq + 1) break;
      apply(id, r.op, gidId(r.gid), r.gid);
      m.seq = r.seq;
    }
    q.run('UPDATE audio_playlist_members SET seq = ? WHERE playlist_id = ? AND user_id = ?', m.seq, id, sender);
    q.run('DELETE FROM playlist_ops WHERE playlist_id = ? AND user_id = ? AND seq <= ?', id, sender, m.seq);
  } else return;
  distribute(id);
  emit(uid, 'playlist_changed', { id });
  for (const r of q.all('SELECT user_id FROM audio_playlist_members WHERE playlist_id = ? AND token IS NULL AND joined', id)) {
    emit(r.user_id, 'playlist_changed', { id });
  }
}));
