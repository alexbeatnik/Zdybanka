import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireAuth } from '../auth.js';
import { brief, briefMap, getUser, friendStatus, notify, pushCounters, isOnline, hiddenProfile } from '../models.js';
import { now, int, fail, page, str } from '../util.js';
import { emit } from '../realtime.js';
import { record, p2pIdOf } from '../p2p/store.js';
import { requestFriend, friendshipChanged, acceptRemote } from '../p2p/net.js';
import { renewedFriends, renewedItem, keepBoth } from '../p2p/renewed.js';
import { tr } from '../i18n.js';

const r = Router();
r.use(requireAuth);

/** Друзі користувача: section = all | online | mutual */
r.get('/users/:id/friends', (req, res) => {
  const uid = int(req.params.id);
  const owner = getUser(uid);
  if (!owner) fail(404, tr('Користувача не знайдено'));
  const { offset, limit } = page(req, 50, 500);
  const section = String(req.query.section || 'all');
  // друзів друга іншої людини пристрою бачать лише його друзі; спільних — видно й так
  if (section !== 'mutual' && hiddenProfile(req.user.id, owner)) return res.json({ count: 0, items: [], hidden: true });

  let rows;
  if (section === 'mutual') {
    rows = q.all(
      'SELECT u.* FROM friends a JOIN friends b ON b.friend_id = a.friend_id AND b.user_id = ? JOIN users u ON u.id = a.friend_id WHERE a.user_id = ? ORDER BY u.first_name, u.last_name, u.id',
      req.user.id, uid,
    );
  } else {
    rows = q.all('SELECT u.* FROM friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ? ORDER BY u.last_seen DESC, u.id', uid);
  }
  if (section === 'online') rows = rows.filter(isOnline);
  const term = str(req.query.q, 100).toLowerCase();
  if (term) rows = rows.filter((u) => [u.first_name + ' ' + u.last_name, u.last_name + ' ' + u.first_name, hiddenProfile(req.user.id, u) ? '' : u.city]
    .some((value) => value?.toLowerCase().includes(term)));
  if (req.query.sort === 'name') {
    const collator = new Intl.Collator('uk', { sensitivity: 'base' });
    rows.sort((a, b) => collator.compare(a.first_name, b.first_name) || collator.compare(a.last_name, b.last_name) || a.id - b.id);
  }
  const items = rows.slice(offset, offset + limit).map((u) => ({
    ...brief(u), ...(!hiddenProfile(req.user.id, u) && { city: u.city, status: u.status }),
    friend_status: uid === req.user.id || section === 'mutual' ? 'friends' : friendStatus(req.user.id, u.id),
  }));
  res.json({ count: rows.length, items });
});

/** Права колонка стрічки: заявки, хто онлайн, найближчі дні народження, можливі знайомі. */
r.get('/home', (req, res) => {
  const me = req.user.id;
  const reqRows = q.all('SELECT from_id AS id, created_at FROM friend_requests WHERE to_id = ? ORDER BY created_at DESC LIMIT 3', me);
  const reqUsers = briefMap(reqRows.map((x) => x.id));
  const requests = {
    count: q.val('SELECT COUNT(*) FROM friend_requests WHERE to_id = ?', me),
    items: reqRows.filter((x) => reqUsers.has(x.id)).map((x) => reqUsers.get(x.id)),
  };

  const friends = q.all('SELECT u.* FROM friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ? ORDER BY u.last_seen DESC', me);
  const onlineAll = friends.filter(isOnline);

  const d = new Date();
  const today = new Date(d.getFullYear(), d.getMonth(), d.getDate());
  const birthdays = [];
  for (const u of friends) {
    const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(u.birthday || '');
    if (!m) continue;
    const next = new Date(today.getFullYear(), Number(m[2]) - 1, Number(m[3]));
    if (next < today) next.setFullYear(next.getFullYear() + 1);
    const days = Math.round((next - today) / 86400000);
    if (days <= 14) birthdays.push({ ...brief(u), days, month: Number(m[2]), day: Number(m[3]) });
  }
  birthdays.sort((a, b) => a.days - b.days);

  // друзі друзів, яких ще немає в друзях і заявках
  const notLinked = `NOT IN (SELECT friend_id FROM friends WHERE user_id = ?1)
    AND {c} NOT IN (SELECT to_id FROM friend_requests WHERE from_id = ?1)
    AND {c} NOT IN (SELECT from_id FROM friend_requests WHERE to_id = ?1) AND {c} != ?1`;
  const fof = q.all(`SELECT f2.friend_id AS id, COUNT(*) AS mutual FROM friends f1 JOIN friends f2 ON f2.user_id = f1.friend_id
    WHERE f1.user_id = ?1 AND f2.friend_id ${notLinked.replaceAll('{c}', 'f2.friend_id')}
    GROUP BY f2.friend_id ORDER BY mutual DESC LIMIT 4`, me);
  let suggestions = fof.map((s) => ({ id: s.id, mutual: s.mutual }));
  if (suggestions.length < 4) {
    const more = q.all(`SELECT id FROM users WHERE is_bot = 0 AND is_remote = 0 AND id ${notLinked.replaceAll('{c}', 'id')}
      AND id NOT IN (SELECT value FROM json_each(?2)) ORDER BY last_seen DESC LIMIT ?3`,
    me, JSON.stringify(suggestions.map((s) => s.id)), 4 - suggestions.length);
    suggestions = suggestions.concat(more.map((s) => ({ id: s.id, mutual: 0 })));
  }
  const sugUsers = briefMap(suggestions.map((s) => s.id));
  res.json({
    requests,
    online: onlineAll.slice(0, 12).map(brief),
    online_count: onlineAll.length,
    birthdays: birthdays.slice(0, 5),
    suggestions: suggestions.filter((s) => sugUsers.has(s.id)).map((s) => ({ ...sugUsers.get(s.id), mutual: s.mutual })),
  });
});

r.get('/friends/requests', (req, res) => {
  const incoming = q.all('SELECT from_id AS id, created_at FROM friend_requests WHERE to_id = ? ORDER BY created_at DESC', req.user.id);
  const outgoing = q.all('SELECT to_id AS id, created_at FROM friend_requests WHERE from_id = ? ORDER BY created_at DESC', req.user.id);
  const users = briefMap([...incoming, ...outgoing].map((x) => x.id));
  // заявки від людей з інших вузлів — з кодом знайомства, який має збігтися в обох
  const codeOf = (id) => q.val('SELECT code FROM p2p_pairs WHERE local_id = ? AND remote_id = ?', req.user.id, id) || undefined;
  const map = (list) => list.filter((x) => users.has(x.id)).map((x) => ({ ...users.get(x.id), requested_at: x.created_at, code: codeOf(x.id) }));
  res.json({ incoming: map(incoming), outgoing: map(outgoing) });
});

/** Додати в друзі / прийняти заявку. */
r.post('/friends/:id', async (req, res) => {
  const me = req.user.id;
  const uid = int(req.params.id);
  if (uid === me) fail(400, tr('Не можна додати себе в друзі'));
  const target = getUser(uid);
  if (!target) fail(404, tr('Користувача не знайдено'));
  if (target.is_bot) fail(400, tr('Це службовий акаунт новин — з ним не можна дружити'));
  const st = friendStatus(me, uid);
  if (st === 'friends' || st === 'requested') return res.json({ status: st });

  // людина з іншого вузла: прийняти її заявку чи познайомитися, поки ви поруч
  if (target.is_remote) {
    if (st !== 'incoming') return res.json(await requestFriend(req.user, target.p2p_id));
    await acceptRemote(req.user, target);
    return res.json({ status: 'friends' });
  }

  if (st === 'incoming') {
    tx(() => {
      const t = now();
      q.run('DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)', uid, me, me, uid);
      q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', me, uid, t);
      q.run('INSERT OR IGNORE INTO friends(user_id, friend_id, created_at) VALUES (?, ?, ?)', uid, me, t);
    });
    notify(uid, me, 'friend_accept', 'user', me);
    pushCounters(me);
    // для інших пристроїв цих людей
    const [a, b] = [await p2pIdOf(me), await p2pIdOf(uid)];
    if (a && b) {
      await record(me, 'friend', { id: b });
      await record(uid, 'friend', { id: a });
    }
    return res.json({ status: 'friends' });
  }

  q.run('INSERT OR IGNORE INTO friend_requests(from_id, to_id, created_at) VALUES (?, ?, ?)', me, uid, now());
  emit(uid, 'friend_request', { from: brief(req.user) });
  pushCounters(uid);
  res.json({ status: 'requested' });
});

/** Друзі з інших пристроїв, які, схоже, зареєструвалися заново (див. p2p/renewed.js): старий профіль можна прибрати. */
r.get('/friends/renewed', (req, res) => {
  res.json({ items: renewedFriends(req.user.id).map(renewedItem) });
});

/** «Це різні люди» — більше не пропонувати прибрати old через renewed_id. */
r.post('/friends/renewed/:id/keep', (req, res) => {
  const old = int(req.params.id);
  const renewedId = int(req.body?.renewed_id);
  if (!old || !renewedId) fail(400, tr('Не вказано, про кого йдеться'));
  keepBoth(req.user.id, old, renewedId);
  res.json({ ok: true });
});

/** Видалити з друзів / скасувати або відхилити заявку. */
r.delete('/friends/:id', async (req, res) => {
  const me = req.user.id;
  const uid = int(req.params.id);
  const target = getUser(uid);
  const was = friendStatus(me, uid);
  tx(() => {
    q.run('DELETE FROM friends WHERE (user_id = ? AND friend_id = ?) OR (user_id = ? AND friend_id = ?)', me, uid, uid, me);
    q.run('DELETE FROM friend_requests WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)', me, uid, uid, me);
    q.run('DELETE FROM p2p_pairs WHERE local_id = ? AND remote_id = ?', me, uid);
  });
  if (target?.p2p_id && (was === 'friends' || was === 'requested')) {
    await record(me, 'unfriend', { id: target.p2p_id });
    if (!target.is_remote && was === 'friends' && req.user.p2p_id) await record(uid, 'unfriend', { id: req.user.p2p_id });
    if (target.is_remote) friendshipChanged();
  }
  pushCounters(me);
  pushCounters(uid);
  res.json({ status: 'none' });
});

export default r;
