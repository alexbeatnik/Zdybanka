// Сеанс живе у ведучого. На пристрої гостя зберігаємо тільки тимчасове
// запрошення і посилання для <video>, без копії файлу чи запису в медіатеці.
import { randomUUID } from 'node:crypto';
import { pipeline } from 'node:stream/promises';
import { q } from '../db.js';
import { emit } from '../realtime.js';
import { fail } from '../util.js';
import { brief } from '../models.js';
import { identity, localByPub, nodeId } from './store.js';
import { call, findPeer, listPeers, signedFetch } from './net.js';
import { tr } from '../i18n.js';

const visits = new Map();
const streams = new Map();

export function signalGuest(room, uid, op) {
  const pub = room.remote.get(uid);
  if (!pub) return;
  const data = { op, id: room.id, node: nodeId(), to: pub, rev: room.rev,
    video: room.video, size: room.members.size };
  for (const peer of listPeers()) {
    if (!peer.people.some((p) => p.id === pub)) continue;
    // Наступне оновлення повторить запрошення, якщо пристрій був поза мережею.
    Promise.resolve(identity(room.host)).then((me) => call(findPeer(peer.node), me, '/p2p/watch/event', data)).catch(() => {});
  }
}

function friend(uid, pub) {
  return q.get(`SELECT u.* FROM users u JOIN friends f ON u.id = f.friend_id
    WHERE f.user_id = ? AND u.is_remote = 1 AND u.p2p_id = ?`, uid, pub);
}

function forget(v) {
  if (!visits.delete(v.id)) return;
  streams.delete(v.key);
  for (const controller of v.connections) controller.abort();
  emit(v.uid, 'watch_closed', { id: v.id });
}

export function receiveWatch(peer, data) {
  const { op, id, node, to, rev, video, size } = data;
  const uid = typeof to === 'string' && localByPub(to)?.userId;
  const host = uid && friend(uid, peer.id);
  if (!host) fail(403, tr('Лише для друзів'));
  if (!['invite', 'changed', 'closed'].includes(op) || typeof id !== 'string' || !/^[a-f0-9-]{36}$/.test(id) ||
      typeof node !== 'string' || !/^[a-f0-9]{32}$/.test(node) || !Number.isSafeInteger(rev) ||
      typeof video?.title !== 'string' || video.title.length > 200 || !Number.isInteger(size) || size < 1 || size > 32) {
    fail(400, tr('Некоректний сеанс'));
  }
  let v = [...visits.values()].find((x) => x.uid === uid && x.dev === peer.dev && x.room === id);
  if (op === 'closed') {
    if (v) forget(v);
    return;
  }
  // Інший пристрій цієї людини вже міг приєднатися.
  if (v && rev < v.rev) return;
  const fresh = !v;
  if (!v) {
    for (const old of visits.values()) if (old.uid === uid && old.dev === peer.dev) forget(old);
    v = { id: randomUUID(), room: id, uid, pub: peer.id, dev: peer.dev, node, key: randomUUID(),
      host: brief(host).name, joined: false, video: { title: video.title, remote: true }, connections: new Set() };
    visits.set(v.id, v);
  }
  Object.assign(v, { rev, size, seen: Date.now() });
  if (fresh) emit(uid, 'watch_invite', { id: v.id, host: v.host, video: v.video });
  else if (v.joined) emit(uid, 'watch_changed', { id: v.id, rev });
  else emit(uid, 'watch_lobby', { id: v.id });
}

setInterval(() => {
  for (const v of visits.values()) if (Date.now() - v.seen > 45000 || !friend(v.uid, v.pub)) forget(v);
}, 5000).unref();

export function guestRooms(uid) {
  return [...visits.values()].filter((v) => v.uid === uid && friend(uid, v.pub))
    .map(({ id, host, video, joined, size }) => ({ id, host, video, joined, size }));
}

function hostPeer(v) {
  const peer = findPeer(v.node);
  if (!peer?.people.some((p) => p.dev === v.dev && p.id === v.pub)) fail(503, tr('Немає зв’язку з ведучим'));
  return peer;
}

export async function guestAction(uid, id, op, active) {
  const v = visits.get(id);
  if (!v || v.uid !== uid || !friend(uid, v.pub)) fail(404, tr('Сеанс недоступний'));
  if (!['join', 'leave', 'state'].includes(op)) fail(403, tr('Дія доступна лише ведучому'));
  if (op === 'state' && !v.joined) fail(404, tr('Спочатку приєднайтеся до сеансу'));
  if (op === 'join' && (active || guestRooms(uid).some((x) => x.joined && x.id !== id))) fail(409, tr('Спершу вийдіть із поточного сеансу'));
  if (op === 'join') v.joined = true;
  let state;
  try {
    state = await call(hostPeer(v), await identity(uid), '/p2p/watch', { id: v.room, op });
  } catch (err) {
    if (op === 'join') v.joined = false;
    if (err.status === 404 || err.status === 403) forget(v);
    if (op !== 'leave') fail(visits.has(id) ? 503 : 404, tr('Сеанс недоступний'));
  }
  if (op === 'leave') {
    forget(v);
    return { ok: true };
  }
  if (!visits.has(id) || !Array.isArray(state?.names) || state.names.length > 32 ||
      !Number.isFinite(state.position) || !Number.isFinite(state.rate) || !Number.isSafeInteger(state.rev)) fail(404, tr('Сеанс недоступний'));
  v.seen = Date.now();
  streams.set(v.key, v);
  // Числові id на різних вузлах не збігаються. Для гостей показуємо лише імена.
  const members = state.names.map((name, i) => ({ id: i === state.self ? uid : -i - 1, name: String(name).slice(0, 110) }));
  return { id, host: -1, members, video: { ...v.video, url: '/api/watching/stream/' + v.key },
    rev: state.rev, rate: state.rate, position: state.position, playing: !!state.playing };
}

// WebView не може додати заголовок Authorization до <video>. Випадковий
// ключ діє тільки до виходу гостя. Між вузлами підписуємо кожен запит.
export async function guestStream(req, res) {
  const v = streams.get(req.params.key);
  if (!v?.joined || !friend(v.uid, v.pub)) fail(404, tr('Сеанс недоступний'));
  const controller = new AbortController();
  v.connections.add(controller);
  res.on('close', () => controller.abort());
  res.set('Cache-Control', 'private, no-store');
  try {
    const upstream = await signedFetch(hostPeer(v), await identity(v.uid), 'GET', '/p2p/watch/' + v.room, undefined,
      { signal: controller.signal, range: req.headers.range });
    res.status(upstream.status);
    for (const header of ['accept-ranges', 'content-length', 'content-range']) {
      if (upstream.headers.has(header)) res.set(header, upstream.headers.get(header));
    }
    const mime = upstream.headers.get('content-type');
    res.type(/^video\/[a-z0-9.+-]+$/i.test(mime) ? mime : 'application/octet-stream');
    await pipeline(upstream.body, res);
  } catch (e) {
    if (!res.headersSent && !res.destroyed) res.sendStatus(e.status || 502);
  } finally {
    v.connections.delete(controller);
  }
}
