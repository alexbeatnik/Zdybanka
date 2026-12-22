// Живі сеанси на сервері ведучого. Позиція плеєра прив'язана до годинника сервера.
import { randomUUID } from 'node:crypto';
import { Router } from 'express';
import { requireAuth } from '../auth.js';
import { config, UPLOAD_DIR } from '../config.js';
import { guestRooms, guestAction, signalGuest } from '../p2p/watching.js';
import { peerOf } from '../p2p/net.js';
import { q } from '../db.js';
import { brief, briefMap, canSeeMedia, serAudio } from '../models.js';
import { emit } from '../realtime.js';
import { fail } from '../util.js';
import { tr } from '../i18n.js';

const r = Router();
const rooms = new Map();
const active = new Map(); // вид сеансу та user_id → сеанс
const activeKey = (kind, uid) => kind + ':' + uid;
const isVideo = (req) => req.baseUrl.endsWith('/watching');
const kindOf = (req) => isVideo(req) ? 'watch' : 'listen';
const film = (id) => q.get("SELECT id, owner_id, title, duration, file FROM videos WHERE id = ? AND status = 'ready'", id);
const available = (room) => room.kind !== 'watch' || film(room.video.id)?.file === room.file;
const TTL = 120000;
const friend = (room, uid) => q.get(`SELECT u.is_remote, u.p2p_id FROM friends f JOIN users u ON u.id = f.friend_id
  WHERE f.user_id = ? AND f.friend_id = ? AND (u.is_remote = 0 OR ?) AND u.is_bot = 0`, room.host, uid, room.kind === 'watch' && config.p2p ? 1 : 0);
const track = (id) => q.get("SELECT * FROM audios WHERE id = ? AND status = 'ready'", id);
/** Готовий трек, який людина uid може слухати сама: чужого, схованого від неї, вона не поставить і в сеансі. */
const trackFor = (uid, id) => {
  const a = Number.isSafeInteger(id) && track(id);
  return a && canSeeMedia(uid, 'audio', a) ? a : null;
};
const ordered = (room) => [...room.queue].sort((a, b) => b.votes.size - a.votes.size);
const position = (room) => room.offset + (room.playing ? Math.max(0, Date.now() - room.since) * room.rate / 1000 : 0);

function send(room, uid, op, data) {
  if (room.remote.has(uid)) signalGuest(room, uid, op);
  else emit(uid, room.kind + '_' + op, { id: room.id, ...data });
}

function notify(room, lobby = false) {
  room.rev++;
  for (const uid of room.members.keys()) send(room, uid, 'changed', { rev: room.rev });
  if (lobby) for (const uid of room.invited) send(room, uid, room.remote.has(uid) ? 'invite' : 'lobby');
}

function close(room) {
  clearTimeout(room.timer);
  rooms.delete(room.id);
  for (const uid of room.members.keys()) active.delete(activeKey(room.kind, uid));
  for (const uid of [...room.members.keys(), ...room.invited]) send(room, uid, 'closed');
}

function leave(room, uid, idle = false) {
  if (uid === room.host) return close(room);
  const declined = room.invited.delete(uid);
  if (room.members.delete(uid)) {
    active.delete(activeKey(room.kind, uid));
    for (const entry of room.queue) entry.votes.delete(uid);
    if (idle) room.invited.add(uid);
    notify(room, true);
  } else if (declined) notify(room);
  send(room, uid, 'closed');
  if (!idle) room.remote.delete(uid);
}

// Згорнуті вкладки можуть оновлювати стан лише раз на хвилину.
setInterval(() => {
  for (const room of rooms.values()) {
    const cutoff = Date.now() - TTL;
    if (!available(room) || room.members.get(room.host) < cutoff || !q.get('SELECT 1 FROM users WHERE id = ?', room.host)) {
      close(room);
      continue;
    }
    for (const uid of room.invited) {
      if (!friend(room, uid)) leave(room, uid);
      else if (room.remote.has(uid)) signalGuest(room, uid, 'invite');
    }
    // Видалені або вивантажені з локального сховища треки більше не доступні.
    if (room.current) {
      const ids = [room.current.audio.id, ...room.queue.map((e) => e.audio.id)];
      const ready = new Set(q.all(`SELECT id FROM audios WHERE status = 'ready'
        AND id IN (SELECT value FROM json_each(?))`, JSON.stringify(ids)).map((a) => a.id));
      if (ready.size !== ids.length) {
        room.queue = room.queue.filter((e) => ready.has(e.audio.id));
        if (!ready.has(room.current.audio.id)) advance(room);
        notify(room);
      }
    }
    for (const [uid, seen] of room.members) {
      if (uid !== room.host && !friend(room, uid)) leave(room, uid);
      else if (seen < cutoff) leave(room, uid, true);
    }
  }
}, 15000).unref();

function schedule(room, seconds, playing) {
  clearTimeout(room.timer);
  room.offset = seconds;
  room.since = Date.now();
  room.playing = playing;
  if (room.kind === 'watch') return; // Ведучий передає стан, зокрема під час буферизації та в кінці відео.
  const duration = room.current?.audio.duration;
  if (!playing || !duration || duration > 86400) return; // невідому тривалість обробить ended у ведучого
  room.timer = setTimeout(() => {
    advance(room);
    notify(room);
  }, Math.max(0, duration - seconds) * 1000);
  room.timer.unref();
}

function advance(room) {
  room.current = null;
  for (const entry of ordered(room)) {
    room.queue.splice(room.queue.indexOf(entry), 1);
    const a = track(entry.audio.id);
    if (!a) continue;
    room.current = { key: entry.key, audio: serAudio(a) };
    break;
  }
  schedule(room, 0, !!room.current);
}

function add(room, uid, id) {
  const a = trackFor(uid, id);
  if (!a) fail(400, tr('Виберіть готовий трек із музики на сервері'));
  if (room.current?.audio.id === id || room.queue.some((e) => e.audio.id === id)) fail(409, tr('Цей трек уже у сеансі'));
  if (room.queue.length >= 100) fail(409, tr('У черзі вже 100 треків'));
  room.queue.push({ key: randomUUID(), audio: serAudio(a), by: uid, votes: new Set() });
  if (!room.current) advance(room);
}

function invite(room, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.length > 31 || ids.some((id) => !Number.isSafeInteger(id))) fail(400, tr('Оберіть друзів'));
  const fresh = [...new Set(ids)].filter((id) => !room.invited.has(id) && !room.members.has(id));
  if (room.members.size + room.invited.size + fresh.length > 32) fail(400, tr('У сеансі може бути до 32 людей'));
  const people = fresh.map((id) => {
    const u = friend(room, id);
    if (!u) fail(403, tr('Запросити можна лише друзів'));
    if (room.video && !canSeeMedia(id, 'video', film(room.video.id))) fail(403, tr('Це відео доступне лише друзям автора'));
    return { ...u, id };
  });
  for (const { id, is_remote, p2p_id } of people) {
    if (is_remote) room.remote.set(id, p2p_id);
    room.invited.add(id);
    send(room, id, 'invite', { host: room.name, video: room.video });
  }
}

function snapshot(room, uid) {
  room.members.set(uid, Date.now());
  const members = [...briefMap([...room.members.keys()]).values()];
  return {
    id: room.id, rev: room.rev, host: room.host, members,
    invited: room.host === uid ? [...room.invited] : undefined,
    video: room.video, rate: room.rate, current: room.current, playing: room.playing, position: position(room),
    queue: ordered(room).map(({ key, audio, by, votes }) => ({
      key, audio, by, votes: votes.size, voted: votes.has(uid),
    })),
  };
}

r.use(requireAuth, (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

r.get('/friends', (req, res) => {
  const rows = q.all(`SELECT u.* FROM friends f JOIN users u ON u.id = f.friend_id
    WHERE f.user_id = ? AND (u.is_remote = 0 OR ?) AND u.is_bot = 0 ORDER BY u.last_seen DESC`,
  req.user.id, isVideo(req) && config.p2p ? 1 : 0);
  res.json({ items: rows.map((u) => u.is_remote ? { ...brief(u), remote: true, online: !!peerOf(u.p2p_id) } : brief(u)) });
});

r.get('/', (req, res) => {
  const uid = req.user.id;
  const items = isVideo(req) ? guestRooms(uid) : [];
  for (const room of rooms.values()) {
    if (room.kind !== kindOf(req) || !available(room)) continue;
    const joined = room.members.has(uid);
    if (!joined && !room.invited.has(uid)) continue;
    if (room.host !== uid && !friend(room, uid)) continue;
    items.push({ id: room.id, host: room.name, video: room.video, joined, size: room.members.size });
  }
  res.json({ items });
});

r.post('/', (req, res) => {
  const uid = req.user.id;
  const kind = kindOf(req);
  if (active.has(activeKey(kind, uid)) || (isVideo(req) && guestRooms(uid).some((x) => x.joined))) fail(409, tr('Ви вже берете участь у сеансі'));
  const room = {
    id: randomUUID(), kind, rate: 1, host: uid, name: brief(req.user).name, rev: 1, members: new Map([[uid, Date.now()]]),
    invited: new Set(), remote: new Map(), queue: [], current: null, playing: false, offset: 0,
  };
  const { members, audio_id, video_id } = req.body || {};
  if (isVideo(req)) {
    const v = Number.isSafeInteger(video_id) && film(video_id);
    if (!v || !canSeeMedia(uid, 'video', v) || audio_id != null) fail(400, tr('Виберіть готове відео з відеотеки'));
    room.video = { id: v.id, title: v.title, duration: v.duration };
    room.file = v.file;
  }
  if (audio_id != null && !trackFor(uid, audio_id)) fail(400, tr('Трек недоступний'));
  if (members != null) invite(room, members);
  if (audio_id != null) add(room, uid, audio_id);
  rooms.set(room.id, room);
  active.set(activeKey(room.kind, uid), room.id);
  res.status(201).json(snapshot(room, uid));
});

function access(req, invited = false) {
  const room = rooms.get(req.params.id);
  const uid = req.user.id;
  if (!room || room.kind !== kindOf(req) || !available(room) || (!room.members.has(uid) && !(invited && room.invited.has(uid))) ||
      (room.host !== uid && !friend(room, uid))) fail(404, tr('Сеанс недоступний'));
  return room;
}

r.get('/:id', async (req, res) => {
  if (isVideo(req) && !rooms.has(req.params.id)) return res.json(await guestAction(req.user.id, req.params.id, 'state'));
  const room = access(req);
  // Для корекції часу без змін у сеансі достатньо поточної позиції.
  if (Number(req.query.rev) === room.rev) {
    room.members.set(req.user.id, Date.now());
    return res.json({ unchanged: true, rev: room.rev, position: position(room) });
  }
  res.json(snapshot(room, req.user.id));
});

r.post('/:id/:op', async (req, res) => {
  if (isVideo(req) && !rooms.has(req.params.id)) {
    return res.json(await guestAction(req.user.id, req.params.id, req.params.op, active.has(activeKey('watch', req.user.id))));
  }
  const op = req.params.op;
  const room = access(req, op === 'join' || op === 'leave');
  const uid = req.user.id;
  const host = room.host === uid;
  const body = req.body || {};
  if (op === 'leave') {
    leave(room, uid);
    return res.json({ ok: true });
  }
  if (op === 'join') {
    const current = active.get(activeKey(room.kind, uid));
    if ((current && current !== room.id) || (isVideo(req) && guestRooms(uid).some((x) => x.joined))) fail(409, tr('Спершу вийдіть із поточного сеансу'));
    room.invited.delete(uid);
    room.members.set(uid, Date.now());
    active.set(activeKey(room.kind, uid), room.id);
  } else if (op === 'invite') {
    if (!host) fail(403, tr('Запрошує лише ведучий'));
    invite(room, body.members);
  } else if (isVideo(req)) {
    if (op !== 'control') fail(404, tr('Невідома дія'));
    if (!host) fail(403, tr('Відтворенням керує ведучий'));
    const { position, playing, rate = 1 } = body;
    if (!Number.isFinite(position) || position < 0 || position > (room.video.duration || 86400) + 2 ||
        typeof playing !== 'boolean' || !Number.isFinite(rate) || rate < 0.25 || rate > 4) fail(400, tr('Некоректний стан плеєра'));
    room.rate = rate;
    schedule(room, position, playing);
  } else if (op === 'add') {
    add(room, uid, body.audio_id);
  } else if (op === 'vote' || op === 'remove') {
    const entry = room.queue.find((e) => e.key === body.key);
    if (!entry) fail(404, tr('Цього треку вже немає в черзі'));
    if (op === 'vote') {
      if (typeof body.voted !== 'boolean') fail(400, tr('Вкажіть свій вибір'));
      if (body.voted) entry.votes.add(uid);
      else entry.votes.delete(uid);
    } else {
      if (!host && entry.by !== uid) fail(403, tr('Прибрати трек може ведучий або той, хто його додав'));
      room.queue.splice(room.queue.indexOf(entry), 1);
    }
  } else if (op === 'control') {
    if (!host) fail(403, tr('Відтворенням керує ведучий'));
    if (!room.current || room.current.key !== body.key) fail(409, tr('Трек уже змінився'));
    switch (body.action) {
      case 'play': schedule(room, position(room), true); break;
      case 'pause': schedule(room, position(room), false); break;
      case 'next': advance(room); break;
      case 'seek':
        if (!Number.isFinite(body.position) || body.position < 0 || body.position > (room.current.audio.duration || 86400)) fail(400, tr('Неправильна позиція'));
        schedule(room, body.position, room.playing);
        break;
      default: fail(400, tr('Невідома дія'));
    }
  } else fail(404, tr('Невідома дія'));
  notify(room, op === 'join');
  res.json(snapshot(room, uid));
});

// Числовий id гостя визначаємо тільки за перевіреним підписом його пристрою.
function remoteAccess(peer, id, invited = false) {
  const room = rooms.get(id);
  const uid = room && [...room.remote.keys()].find((id) => room.remote.get(id) === peer.id);
  if (!uid || !available(room) || !friend(room, uid) || !canSeeMedia(uid, 'video', film(room.video.id)) ||
      !(room.members.has(uid) || (invited && room.invited.has(uid)))) fail(404, tr('Сеанс недоступний'));
  return { room, uid };
}

export function peerWatch(req, res) {
  const { op, id } = req.body || {};
  const { room, uid } = remoteAccess(req.peer, id, op === 'join' || op === 'leave');
  if (op === 'leave') {
    leave(room, uid);
    return res.json({ ok: true });
  }
  if (op === 'join') {
    const current = active.get(activeKey('watch', uid));
    if (current && current !== room.id) fail(409, tr('Спершу вийдіть із поточного сеансу'));
    room.invited.delete(uid);
    room.members.set(uid, Date.now());
    active.set(activeKey('watch', uid), room.id);
    notify(room, true);
  } else if (op !== 'state') fail(403, tr('Дія доступна лише ведучому'));
  room.members.set(uid, Date.now());
  const ids = [...room.members.keys()];
  const people = briefMap(ids);
  res.json({ names: ids.map((id) => people.get(id)?.name), self: ids.indexOf(uid),
    rev: room.rev, position: position(room), playing: room.playing, rate: room.rate });
}

export function peerStream(req, res) {
  const { room } = remoteAccess(req.peer, req.params.id);
  res.sendFile(room.file, { root: UPLOAD_DIR, cacheControl: false });
}

export default r;
