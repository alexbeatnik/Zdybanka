// Глобальні посилання переживають прихід листа раніше за журнал треків.
import { randomUUID } from 'node:crypto';
import { q, tx } from '../db.js';
import { emit } from '../realtime.js';
import { events, localMe, siblingsOf } from './store.js';
import { syncOwn } from './mail.js';
import { isGid, isMailId, randomId } from '../../../web/js/p2p/core.js';
import { tr } from '../i18n.js';

export function references(id) {
  return q.all(`SELECT a.gid, i.position FROM audio_playlist_items i JOIN audios a ON a.id = i.audio_id
    WHERE i.playlist_id = ? AND a.gid IS NOT NULL
    UNION ALL SELECT gid, position FROM audio_wait WHERE playlist_id = ? ORDER BY position`, id, id).map((r) => r.gid);
}

export function validList({ title, refs }) {
  return typeof title === 'string' && title.trim() && title.length <= 100 &&
    Array.isArray(refs) && refs.length <= 20000 && refs.every(isGid) && new Set(refs).size === refs.length;
}

export function replaceTracks(id, refs) {
  const json = JSON.stringify(refs);
  q.run('DELETE FROM audio_playlist_items WHERE playlist_id = ?', id);
  q.run('DELETE FROM audio_wait WHERE playlist_id = ?', id);
  q.run(`INSERT INTO audio_playlist_items(playlist_id, audio_id, position)
    SELECT ?, a.id, j.key + 1 FROM json_each(?) j JOIN audios a ON a.gid = j.value`, id, json);
  q.run(`INSERT INTO audio_wait(playlist_id, gid, position)
    SELECT ?, j.value, j.key + 1 FROM json_each(?) j LEFT JOIN audios a ON a.gid = j.value
    WHERE a.id IS NULL AND NOT EXISTS (SELECT 1 FROM p2p_gone WHERE gid = j.value)`, id, json);
}

const revision = (uid, key) => q.val('SELECT rev FROM music_state WHERE user_id = ? AND key = ?', uid, key);
const shared = (id) => q.val('SELECT 1 FROM audio_playlist_members WHERE playlist_id = ?', id);
const find = (uid, key) => q.get('SELECT id, title FROM audio_playlists WHERE user_id = ? AND gid = ? AND replica IS NULL', uid, key);
const log = (e) => console.error(tr('Колекції музики:'), e.message);

function remember(uid, key, deleted, rev) {
  const time = Math.max(Date.now(), (parseInt(revision(uid, key), 10) || 0) + 1);
  q.run('INSERT OR REPLACE INTO music_state(user_id, key, rev, deleted, pending) VALUES (?, ?, ?, ?, ?)',
    uid, key, rev || time + '-' + randomUUID(), deleted, !rev);
  if (!rev && localMe(uid)) schedule(uid);
}

const pending = new Map();
function schedule(uid, all = false) {
  if (pending.has(uid)) {
    if (all) pending.set(uid, true);
    return;
  }
  pending.set(uid, all);
  setImmediate(() => {
    const full = pending.get(uid);
    pending.delete(uid);
    send(uid, full).catch(log);
  });
}

async function send(uid, all) {
  const me = localMe(uid);
  if (!me || !siblingsOf(me.id.pub, me.dev.pub).length) return;
  const rows = q.all('SELECT * FROM music_state WHERE user_id = ? AND (pending OR ?) ORDER BY rev', uid, all);
  let batch = [];
  async function flush() {
    if (!batch.length) return;
    await syncOwn(uid, batch);
    tx(() => {
      for (const it of batch) q.run('UPDATE music_state SET pending = 0 WHERE user_id = ? AND key = ? AND rev = ?', uid, it.key, it.rev);
    });
    batch = [];
  }
  for (const { key, rev, deleted } of rows) {
    const item = { k: 'collection', key, rev, deleted: !!deleted };
    if (!deleted && !isGid(key)) {
      const list = find(uid, key);
      if (!list || shared(list.id) || revision(uid, key) !== rev) continue;
      Object.assign(item, { title: list.title, refs: references(list.id) });
    }
    batch.push(item);
    if (batch.length >= 50 || item.refs) await flush();
  }
  await flush();
}

export function favoriteChanged(uid, gid, favorite) {
  if (gid) remember(uid, gid, !favorite);
}

export function privateChange(id, removed = false) {
  const list = q.get('SELECT user_id, gid FROM audio_playlists WHERE id = ? AND replica IS NULL', id);
  if (!list || shared(id)) return;
  remember(list.user_id, list.gid, removed);
}

// Спільним списком керує вузол, на якому надіслано перше запрошення.
// Відокремлюємо його від старих приватних копій до видачі доступу.
export function startSharing(list) {
  privateChange(list.id, true);
  q.run('UPDATE audio_playlists SET gid = ? WHERE id = ?', randomId(), list.id);
}

function receive(uid, item) {
  const { key, rev, deleted, title, refs } = item;
  if (typeof rev !== 'string' || !/^\d{13}-[0-9a-f-]{36}$/.test(rev) || parseInt(rev, 10) > Date.now() + 86400000 ||
      typeof deleted !== 'boolean' || !(isMailId(key) || isGid(key)) || (revision(uid, key) || '') >= rev) return;
  if (isGid(key)) {
    const id = q.val('SELECT id FROM audios WHERE gid = ?', key);
    if (id) {
      if (deleted) q.run('DELETE FROM audio_favorites WHERE user_id = ? AND audio_id = ?', uid, id);
      else q.run('INSERT OR IGNORE INTO audio_favorites(user_id, audio_id) VALUES (?, ?)', uid, id);
      emit(uid, 'favorite_changed', { id, favorite: !deleted });
    }
  } else {
    const list = find(uid, key);
    if (list && shared(list.id)) return;
    let id = list?.id;
    if (deleted) {
      if (id) q.run('DELETE FROM audio_playlists WHERE id = ?', id);
    } else {
      if (!validList(item)) return;
      if (id) q.run('UPDATE audio_playlists SET title = ? WHERE id = ?', title, id);
      else id = q.run('INSERT INTO audio_playlists(user_id, title, gid) VALUES (?, ?, ?)', uid, title, key).id;
      replaceTracks(id, refs);
    }
    if (id) emit(uid, 'playlist_changed', { id, removed: deleted });
  }
  remember(uid, key, deleted, rev);
}

events.on('own_collections', ({ userId, items }) => tx(() => {
  for (const item of items) receive(userId, item);
}));
events.on('audio_gid', ({ id, gid }) => {
  for (const r of q.all('SELECT user_id FROM audio_favorites WHERE audio_id = ?', id)) favoriteChanged(r.user_id, gid, true);
  for (const r of q.all('SELECT playlist_id FROM audio_playlist_items WHERE audio_id = ?', id)) {
    events.emit('playlist_track_ready', r.playlist_id);
  }
});
events.on('sibling', ({ userId, by }) => {
  if (localMe(userId)?.dev.pub === by) schedule(userId, true);
});
events.on('ready', () => tx(() => {
  // Перше оновлення старої бібліотеки.
  for (const r of q.all(`SELECT f.user_id, a.gid FROM audio_favorites f JOIN audios a ON a.id = f.audio_id
    WHERE a.gid IS NOT NULL AND NOT EXISTS (SELECT 1 FROM music_state WHERE user_id = f.user_id AND key = a.gid) ORDER BY f.id`)) {
    favoriteChanged(r.user_id, r.gid, true);
  }
  for (const r of q.all(`SELECT id FROM audio_playlists p WHERE replica IS NULL
    AND NOT EXISTS (SELECT 1 FROM music_state WHERE user_id = p.user_id AND key = p.gid)`)) privateChange(r.id);
  for (const r of q.all('SELECT user_id FROM p2p_local')) schedule(r.user_id);
}));
