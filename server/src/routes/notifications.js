import { Router } from 'express';
import { q } from '../db.js';
import { requireAuth } from '../auth.js';
import { briefMap, brief, pushCounters, videoThumbUrl } from '../models.js';
import { page, mediaUrl, ids, int, fail } from '../util.js';
import { renewedOf } from '../p2p/renewed.js';
import { tr, stored } from '../i18n.js';

const r = Router();
r.use(requireAuth);

/** «Мої відповіді»: коментарі, вподобання, записи на стіні, репости, «тикання», запрошення. */
r.get('/notifications', (req, res) => {
  const { offset, limit } = page(req, 30, 100);
  const me = req.user.id;
  const filters = new Map([
    ['discussions', ['comment', 'reply', 'wall_post', 'repost']],
    ['reactions', ['like', 'poke']],
    ['people', ['friend_accept', 'friend_renewed', 'playlist_invite', 'family_invite', 'family_reminder']],
  ]);
  const types = filters.get(req.query.filter);
  const before = int(req.query.before_id) || Number.MAX_SAFE_INTEGER;
  const rows = q.all(`SELECT n.*, e.family_id FROM notifications n LEFT JOIN family_entries e
    ON n.object_type = 'family_event' AND e.id = n.object_id
    WHERE n.user_id = ? AND n.id < ? ${types ? 'AND n.type IN (SELECT value FROM json_each(?))' : ''}
    ORDER BY n.id DESC LIMIT ? OFFSET ?`, me, before, ...(types ? [JSON.stringify(types)] : []), limit + 1, offset);
  const hasMore = rows.length > limit;
  if (hasMore) rows.pop();
  const users = briefMap(rows.map((n) => n.actor_id));

  const byType = (t) => rows.filter((n) => n.object_type === t).map((n) => n.object_id);
  const posts = new Map(q.all('SELECT id, text, owner_type, owner_id, photo_id FROM posts WHERE id IN (SELECT value FROM json_each(?))', ids(byType('post'))).map((p) => [p.id, p]));
  const photos = new Map(q.all('SELECT id, file FROM photos WHERE id IN (SELECT value FROM json_each(?))', ids(byType('photo'))).map((p) => [p.id, p]));
  const videos = new Map(q.all('SELECT id, title, thumb FROM videos WHERE id IN (SELECT value FROM json_each(?))', ids(byType('video'))).map((v) => [v.id, v]));

  const preview = (n) => {
    if (n.object_type === 'post') {
      const p = posts.get(n.object_id);
      return p ? { text: p.text.slice(0, 200) } : null;
    }
    if (n.object_type === 'photo') {
      const p = photos.get(n.object_id);
      return p ? { image: mediaUrl(p.file) } : null;
    }
    if (n.object_type === 'video') {
      const v = videos.get(n.object_id);
      return v ? { text: stored(v.title), image: videoThumbUrl(v.thumb) } : null;
    }
    return null;
  };

  res.json({
    has_more: hasMore,
    items: rows.map((n) => ({
      id: n.id,
      type: n.type,
      actor: users.get(n.actor_id) || brief(null),
      object_type: n.object_type,
      object_id: n.object_id,
      family_id: n.family_id ?? undefined,
      object: preview(n),
      text: n.text,
      // друг зареєструвався заново: чи старий профіль (object_id) ще в друзях і чекає рішення
      renewed: n.type === 'friend_renewed' ? renewedOf(me, n.object_id)?.id === n.actor_id : undefined,
      created_at: n.created_at,
      is_read: !!n.is_read,
    })),
  });
});

r.post('/notifications/read', (req, res) => {
  const selected = req.body?.ids;
  if (selected !== undefined) {
    if (!Array.isArray(selected) || selected.length > 100 || !selected.every(Number.isSafeInteger)) fail(400, tr('Некоректний список сповіщень'));
    q.run('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0 AND id IN (SELECT value FROM json_each(?))',
      req.user.id, ids(selected));
  } else {
    q.run('UPDATE notifications SET is_read = 1 WHERE user_id = ? AND is_read = 0', req.user.id);
  }
  pushCounters(req.user.id);
  res.json({ ok: true, unread: q.val('SELECT COUNT(*) FROM notifications WHERE user_id = ? AND is_read = 0', req.user.id) });
});

r.delete('/notifications', (req, res) => {
  q.run('DELETE FROM notifications WHERE user_id = ?', req.user.id);
  pushCounters(req.user.id);
  res.json({ ok: true });
});

export default r;
