// Стан приймання медіа. Черга спільна для вузла, очікування листів — приватне.
import fs from 'node:fs';
import path from 'node:path';
import { q, getSetting, setSetting } from '../db.js';
import { UPLOAD_DIR } from '../config.js';
import { brief, seenSql } from '../models.js';
import { askSql } from './space.js';

const transfers = new Map();
export const mediaPaused = () => getSetting('p2p_media_paused', '0') === '1';

export function pauseMedia(paused) {
  setSetting('p2p_media_paused', paused ? 1 : 0);
  if (paused) for (const item of transfers.values()) item.controller.abort();
}

export function trackMedia(hash, controller, device) {
  const item = { controller, device, bytes: 0, speed: 0, at: Date.now() };
  transfers.set(hash, item);
  let last = 0;
  return {
    received(bytes) {
      const t = Date.now();
      item.bytes += bytes;
      if (t - item.at >= 500) {
        item.speed = Math.round((item.bytes - last) * 1000 / (t - item.at));
        item.at = t;
        last = item.bytes;
      }
    },
    finish() { transfers.delete(hash); },
  };
}

export function activity(user, peers) {
  const waiting = q.all(`SELECT u.*, m.p2p_state AS delivery, COUNT(*) AS n FROM messages m JOIN users u ON u.id = m.to_id
    WHERE m.from_id = ? AND m.del_from = 0 AND m.is_read = 0 AND m.p2p_state IN ('wait','carry','failed')
    GROUP BY m.to_id, m.p2p_state ORDER BY MAX(m.id) DESC`, user.id)
    .map((r) => ({ peer: brief(r), delivery: r.delivery, count: r.n }));
  // Тільки медіатека. Зашифровані вкладення розмов, аватари та фото сюди не потрапляють. Відео й треки друзів
  // інших людей пристрою, яких людина не бачить, — теж: їхні назви бачать лише друзі.
  const rows = q.all(`WITH media AS (
      SELECT 'video' kind, id, title, file, owner_id FROM videos WHERE status = 'fetch'
      UNION ALL SELECT 'audio', id, title, file, owner_id FROM audios WHERE status = 'fetch')
    SELECT n.*, m.kind, m.id, m.title, COUNT(*) OVER () AS total
    FROM p2p_need n JOIN media m ON m.file = n.file WHERE NOT ${askSql()} AND ${seenSql('m.owner_id')} GROUP BY n.hash
    ORDER BY n.hash IN (SELECT value FROM json_each(?)) DESC, n.want_at DESC, n.held, n.rowid LIMIT 30`,
  user.id, JSON.stringify([...transfers.keys()]));
  const files = rows.map((n) => {
    const item = transfers.get(n.hash);
    let loaded = 0;
    try { loaded = fs.statSync(path.join(UPLOAD_DIR, n.file + '.part')).size; } catch {}
    return {
      kind: n.kind, id: n.id, title: n.title, size: n.size, loaded, priority: !!n.want_at,
      state: item ? 'loading' : n.held ? 'held' : n.tries >= 20 ? 'failed' : 'waiting',
      device: item?.device || '', speed: item && Date.now() - item.at < 2500 ? item.speed : 0,
    };
  });
  const near = new Set(peers.flatMap((p) => p.people.map((u) => u.id)).filter((id) => id !== user.p2p_id)).size;
  // Написане раніше, ніж людина з’явилася на цьому пристрої, — не нове: це історія, яку пристрій отримав, коли
  // його приєднали до профілю (вона вся приходить разом). own — своє, з інших своїх пристроїв: «Новим дописом» не є.
  const recent = q.all(`SELECT p.id, p.received_at, p.author_id = ? AS own, u.first_name, u.last_name,
      (SELECT COUNT(*) FROM post_photos a WHERE a.post_id = p.id) + (p.photo_id IS NOT NULL) AS photos
    FROM posts p JOIN users u ON u.id = p.author_id
    WHERE p.received_at > unixepoch() - 86400 AND p.created_at >= (SELECT created_at FROM users WHERE id = ?)
      AND (p.author_id = ? OR p.owner_id = ? OR EXISTS (SELECT 1 FROM friends WHERE user_id = ? AND friend_id = p.author_id))
    ORDER BY p.received_at DESC, p.id DESC LIMIT 5`, user.id, user.id, user.id, user.id, user.id)
    .map((p) => ({ ...p, own: !!p.own }));
  return { near, syncing: peers.some((p) => p.syncing), waiting, files, total: rows[0]?.total || 0, recent,
    paused: mediaPaused(), can_pause: !!user.is_admin };
}
