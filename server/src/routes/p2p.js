// P2P: запити від інших вузлів (/p2p/…, кожен підписаний) і сторінка «Поруч» для людей цього вузла (/api/p2p/…).
import path from 'node:path';
import express, { Router } from 'express';
import { q, tx } from '../db.js';
import { config, UPLOAD_DIR } from '../config.js';
import { requireAuth } from '../auth.js';
import { brief, pushCounters, canSeeMedia } from '../models.js';
import { emit } from '../realtime.js';
import { now, str, int, fail } from '../util.js';
import {
  checkRequest, heads, entriesFor, pairCommit, pairCode, randomHex, isPub,
} from '../../../web/js/p2p/core.js';
import { store, nodeId, localByPub, ensureRemoteUser, blobPath, isRemoved, removalProof } from '../p2p/store.js';
import { mailFor, ackMail, carryFor } from '../p2p/mail.js';
import {
  hello, poked, departed, listPeers, requestFriend, addManual, removeManual, manualList, syncAll, normalizeAddress, myAddresses, fetchSoon, servingPeer,
  syncOwnDevices, haveOf, takePush, heardFrom, canPush, waitForNews,
} from '../p2p/net.js';
import { peerWatch, peerStream } from './listening.js';
import { receiveWatch } from '../p2p/watching.js';
import { resendChannels } from '../p2p/channels.js';
import { activity, pauseMedia } from '../p2p/activity.js';
import { spaceInfo, setSpaceLimit, setAutoMedia, wantFile } from '../p2p/space.js';
import {
  linkAsk, linkReveal, linkClaim, approveLink, declineLink, startLink, cancelLink, outgoing, devicesOf, removeDevice, LINK_TTL,
} from '../p2p/link.js';
import { tr } from '../i18n.js';

/* ---------- Вузол ↔ вузол ---------- */

export const nodeRoutes = Router();
nodeRoutes.use((req, res, next) => {
  if (!config.p2p) return res.status(404).json({ error: tr('P2P вимкнено') });
  res.set('Cache-Control', 'no-store');
  next();
});
nodeRoutes.use(servingPeer);
// запити вузлів невеликі; лише /push везе записи журналів і листи (з вкладеними фото) — йому більше (net.js, PUSH_BYTES)
const nodeJson = (limit) => express.json({ limit, verify: (req, res, buf) => { req.raw = buf.toString('utf8'); } });
const smallJson = nodeJson('256kb');
const pushJson = nodeJson('12mb');
nodeRoutes.use((req, res, next) => (req.path === '/push' ? pushJson : smallJson)(req, res, next));

/** Хто питає: перевірити підпис і запам’ятати особу в req.peer. */
async function signed(req, res, next) {
  const who = await checkRequest(req.headers, { method: req.method, path: req.originalUrl, body: req.raw || '', aud: nodeId() });
  if (!who) return res.status(401).json({ error: tr('Підпис не сходиться') });
  // пристрій, який його власник прибрав, для нас більше не існує: ні журналів, ні листів, ні файлів
  if (isRemoved(who.dev, who.id)) {
    return res.status(403).json({
      error: tr('Цей пристрій прибрано — щоб користуватися ним знову, очистьте профіль і приєднайте його заново'),
      removed: removalProof(who.dev, who.id), // сам він інакше не дізнається: журналів йому вже не дають
    });
  }
  req.peer = who;
  heardFrom(who.dev);
  next();
}

nodeRoutes.get('/hello', (req, res) => res.json(hello()));

/** Аватарка людини цього вузла — для списку «Поруч» у сусідів. */
nodeRoutes.get('/avatar/:id', (req, res) => {
  const u = q.get('SELECT u.avatar FROM users u JOIN p2p_local l ON l.user_id = u.id WHERE l.id_pub = ?', String(req.params.id));
  if (!u?.avatar) return res.status(404).end();
  res.set('Cache-Control', 'max-age=300');
  res.sendFile(u.avatar, { root: UPLOAD_DIR });
});

nodeRoutes.post('/bye', signed, (req, res) => {
  departed(req.body?.node, req.peer);
  res.json({ ok: true });
});

nodeRoutes.post('/watch/event', signed, (req, res) => {
  receiveWatch(req.peer, req.body || {});
  res.json({ ok: true });
});
nodeRoutes.post('/watch', signed, peerWatch);
nodeRoutes.get('/watch/:id', signed, peerStream);

nodeRoutes.post('/heads', signed, async (req, res) => {
  const reader = req.peer.id;
  // хто з людей цього вузла вважає того, хто питає, другом — так він дізнається про згоду чи розрив
  const you = {};
  for (const l of q.all('SELECT id_pub FROM p2p_local')) {
    you[l.id_pub] = !!q.get('SELECT 1 FROM p2p_friends WHERE id = ? AND friend = ?', l.id_pub, reader);
  }
  res.json({ journals: await heads(store, reader), you });
});

nodeRoutes.post('/entries', signed, async (req, res) => {
  const b = req.body || {};
  const list = isPub(b.dev) ? await entriesFor(store, req.peer.id, b.dev, int(b.from, 1)) : null;
  if (!list) return res.status(403).json({ error: tr('Цей журнал вам не доступний') });
  res.json({ entries: list });
});

/** Файл за хешем: хеш знає лише той, кому показали запис із ним. Range — щоб докачати з місця обриву. */
nodeRoutes.get('/blob/:hash', signed, (req, res) => {
  const full = blobPath(String(req.params.hash));
  if (!full) return res.status(404).json({ error: tr('Файлу немає') });
  res.sendFile(path.relative(UPLOAD_DIR, full), { root: UPLOAD_DIR }, (err) => {
    // 416 — у того, хто питає, уже весь файл
    if (err && !res.headersSent) res.status(err.status || err.statusCode || 500).json({ error: tr('Файл не віддано') });
  });
});

/** Пошта для того, хто питає: листи йому (свої й ті, що ми везем). */
nodeRoutes.post('/mail', signed, (req, res) => {
  res.type('json').send(mailFor(req.peer.id, req.peer.dev));
});

nodeRoutes.post('/mail/ack', signed, (req, res) => {
  res.json({ ok: true, acked: ackMail(req.peer.id, req.peer.dev, (req.body || {}).ids) });
});

/** Наші листи, які той, хто питає, може передати: і відправник, і адресат назвали його другом. */
nodeRoutes.post('/carry', signed, (req, res) => {
  res.type('json').send(carryFor(req.peer.id));
});

/** Сусід хоче віддати нам те, чого ми в нього не забрали (net.js, pushTo): спершу — що з його журналів у нас є. */
nodeRoutes.post('/have', signed, (req, res) => {
  const b = req.body || {};
  res.json({ have: canPush(b.to, req.peer.id) ? haveOf(b.journals) : {} });
});

nodeRoutes.post('/push', signed, async (req, res) => {
  res.json(await takePush(req.body || {}, req.peer.id));
});

/** Сусід, який до нас не достукується, чекає на наше нове (net.js, watchPeer). */
nodeRoutes.post('/wait', signed, async (req, res) => {
  const news = await waitForNews();
  if (!res.destroyed) res.json({ news });
});

nodeRoutes.post('/poke', signed, async (req, res) => {
  const b = req.body || {};
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  // IPv6 — у дужках; адресу з зоною (fe80::…%wlan0) у посилання не запишеш — тоді лише знайомий сусід
  const host = /^[\d.]+$/.test(ip) ? ip : /^[\da-f:]+$/i.test(ip) ? `[${ip}]` : null;
  const base = int(b.port) > 0 && host ? `http://${host}:${int(b.port)}` : null;
  // reach — чи ми до нього достукалися: ні — він віддасть нове сам (net.js, pushTo)
  const reach = typeof b.node === 'string' && /^[0-9a-f]{32}$/.test(b.node) ? await poked(b.node, base).catch(() => false) : false;
  res.json({ ok: true, reach });
});

/** Свій новий пристрій, крок 1: він надсилає хеш свого числа, ми відповідаємо своїм. */
nodeRoutes.post('/link', signed, (req, res) => {
  const b = req.body || {};
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const base = int(b.port) > 0 && /^[\d.]+$/.test(ip) ? `http://${ip}:${int(b.port)}` : '';
  res.json(linkAsk(req.peer, b, base));
});

/** Крок 2: він відкриває число — у нашої людини заявка з кодом. */
nodeRoutes.post('/link/reveal', signed, async (req, res) => {
  res.json(await linkReveal(req.peer, req.body || {}));
});

/** Крок 3: чи підтвердили; якщо так — ключ особи, зашифрований для нього. */
nodeRoutes.post('/link/claim', signed, (req, res) => {
  res.json(linkClaim(req.peer, req.body || {}));
});

/** Знайомство, крок 1: прохач надсилає хеш свого числа, ми відповідаємо своїм. */
nodeRoutes.post('/pair', signed, (req, res) => {
  const b = req.body || {};
  const target = isPub(b.to) && localByPub(b.to);
  if (!target) return res.status(404).json({ error: tr('Такої людини на цьому вузлі немає') });
  if (localByPub(req.peer.id)) return res.status(400).json({ error: tr('Це людина цього ж вузла') });
  if (typeof b.commit !== 'string' || b.commit.length !== 43) return res.status(400).json({ error: tr('Немає commit') });
  const profile = b.profile || {};
  const remote = ensureRemoteUser(req.peer.id, { first_name: profile.first_name, last_name: profile.last_name });
  if (q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', target.userId, remote.id)) return res.json({ status: 'friends', nb: '' });
  const ip = String(req.socket.remoteAddress || '').replace(/^::ffff:/, '');
  const base = int(b.port) > 0 && /^[\d.]+$/.test(ip) ? `http://${ip}:${int(b.port)}` : '';
  const nb = randomHex();
  q.run(`INSERT INTO p2p_pairs(local_id, remote_id, incoming, commit_hash, nb, node, base, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?)
    ON CONFLICT(local_id, remote_id) DO UPDATE SET incoming = 1, commit_hash = excluded.commit_hash, na = '', nb = excluded.nb, code = '',
      node = excluded.node, base = excluded.base, created_at = excluded.created_at`,
  target.userId, remote.id, b.commit, nb, String(b.node || '').slice(0, 32), base, now());
  if (base) poked(String(b.node || ''), base).catch(() => {});
  res.json({ nb });
});

/** Знайомство, крок 2: прохач відкриває число — у нас з’являється заявка з кодом. */
nodeRoutes.post('/pair/reveal', signed, async (req, res) => {
  const b = req.body || {};
  const target = isPub(b.to) && localByPub(b.to);
  const remote = q.get('SELECT * FROM users WHERE p2p_id = ? AND is_remote = 1', req.peer.id);
  const pair = target && remote && q.get('SELECT * FROM p2p_pairs WHERE local_id = ? AND remote_id = ? AND incoming = 1', target.userId, remote.id);
  if (!pair || now() - pair.created_at > 600) return res.status(404).json({ error: tr('Знайомство не почато або минуло') });
  if (typeof b.na !== 'string' || (await pairCommit(b.na)) !== pair.commit_hash) return res.status(400).json({ error: tr('Число не збігається з commit') });
  const code = await pairCode(req.peer.id, target.id.pub, b.na, pair.nb);
  tx(() => {
    q.run('UPDATE p2p_pairs SET na = ?, code = ? WHERE local_id = ? AND remote_id = ?', b.na, code, target.userId, remote.id);
    q.run('INSERT OR IGNORE INTO friend_requests(from_id, to_id, created_at) VALUES (?, ?, ?)', remote.id, target.userId, now());
  });
  emit(target.userId, 'friend_request', { from: brief(remote), code });
  emit(target.userId, 'p2p', {});
  pushCounters(target.userId);
  res.json({ code });
});

/* ---------- Сторінка «Поруч» ---------- */

export const apiRoutes = Router();
apiRoutes.use('/p2p', requireAuth, (req, res, next) => {
  if (!config.p2p) return fail(404, tr('Обмін з друзями поруч вимкнено на цьому сервері'));
  next();
});

apiRoutes.get('/p2p/activity', (req, res) => {
  res.json(activity(req.user, listPeers()));
});

apiRoutes.patch('/p2p/activity', (req, res) => {
  if (!req.user.is_admin) fail(403, tr('Чергою медіатеки керує адміністратор'));
  if (typeof req.body?.paused !== 'boolean') fail(400, tr('Вкажіть, чи призупинити завантаження'));
  pauseMedia(req.body.paused);
  if (!req.body.paused) fetchSoon();
  res.json(activity(req.user, listPeers()));
});

/** Хто поруч і що з ним: друзі, заявки з кодами, нове. */
apiRoutes.get('/p2p/nearby', (req, res) => {
  const me = req.user.id;
  const myPub = req.user.p2p_id;
  // пристрій, що просить стати вашим, — не окрема людина поруч (там його тимчасовий профіль «Новий пристрій»):
  // його заявка з кодом показана вгорі, а «Познайомитися» чи «Це я» до нього лише заплутали б
  const linking = new Set(q.all(`SELECT dev FROM p2p_links WHERE user_id = ? AND incoming = 1 AND state IN ('wait', 'ok')
    AND created_at >= ?`, me, now() - LINK_TTL).map((l) => l.dev));
  const peersList = listPeers().map((p) => ({
    ...p,
    people: p.people.filter((x) => !x.dev || !linking.has(x.dev)).map((x) => {
      const u = q.get('SELECT * FROM users WHERE p2p_id = ?', x.id);
      let status = 'none';
      let code = '';
      if (x.id === myPub) status = x.dev && isRemoved(x.dev, myPub) ? 'removed' : 'self';
      else if (u) {
        if (q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', me, u.id)) status = 'friends';
        else if (q.get('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?', me, u.id)) status = 'requested';
        else if (q.get('SELECT 1 FROM friend_requests WHERE from_id = ? AND to_id = ?', u.id, me)) status = 'incoming';
        code = q.val('SELECT code FROM p2p_pairs WHERE local_id = ? AND remote_id = ?', me, u.id) || '';
      }
      return { ...x, user_id: u?.id || null, status, code: status === 'requested' || status === 'incoming' ? code : '', fresh: p.fresh?.[x.id] || 0 };
    }),
  }));
  // свої пристрої: заявки нових (з кодом), своя заявка до іншого пристрою, список приєднаних
  const links = q.all(`SELECT id, cert, code, created_at FROM p2p_links WHERE user_id = ? AND incoming = 1 AND state = 'wait' AND code != ''
    AND created_at >= ? ORDER BY id`, me, now() - LINK_TTL).map((l) => ({ id: l.id, name: JSON.parse(l.cert).name || tr('Новий пристрій'), code: l.code }));
  // приєднати цей пристрій до себе з іншого можна, поки в профілі тут немає друзів
  const canLink = !q.get('SELECT 1 FROM friends WHERE user_id = ?', me) && !q.get('SELECT 1 FROM friend_requests WHERE from_id = ? OR to_id = ?', me, me);
  res.json({
    node: nodeId(), device: config.deviceName, discovery: config.p2pDiscovery, addresses: myAddresses(), peers: peersList, manual: manualList(),
    devices: devicesOf(me), links, link: outgoing(me), can_link: canLink,
    space: { ...spaceInfo(), can_edit: !!req.user.is_admin },
  });
});

apiRoutes.get('/p2p/devices', (req, res) => {
  res.json({ devices: devicesOf(req.user.id) });
});

apiRoutes.get('/p2p/space', (req, res) => {
  res.json({ ...spaceInfo(), can_edit: !!req.user.is_admin });
});

/**
 * Місце під відео й музику з інших пристроїв: limit_mb — межа в МБ (0 — без межі); auto — чи завантажувати відео й музику
 * друзів самому, без прохання. Своє в кожного пристрою. Змінює власник пристрою (хто зареєструвався першим, is_admin);
 * на своєму ноутбуці чи телефоні це сама людина.
 */
apiRoutes.patch('/p2p/space', (req, res) => {
  if (!req.user.is_admin) fail(403, tr('Місце на цьому пристрої змінює його власник'));
  const body = req.body || {};
  if (!('limit_mb' in body) && !('auto' in body)) fail(400, tr('Немає що змінити: limit_mb чи auto'));
  if ('auto' in body && typeof body.auto !== 'boolean') fail(400, tr('auto — так чи ні'));
  if ('limit_mb' in body) setSpaceLimit(Number(body.limit_mb));
  if ('auto' in body) setAutoMedia(body.auto);
  fetchSoon(); // місця могло стати більше чи ввімкнули завантаження — забрати те, що чекало
  res.json({ ...spaceInfo(), can_edit: true });
});

/** Завантажити відео чи трек з іншого пристрою, якого ще немає (зокрема прибраний, щоб звільнити місце), — першим, щойно хтось із ним поруч. */
apiRoutes.post('/p2p/fetch', (req, res) => {
  const b = req.body || {};
  const kind = b.video ? 'video' : b.audio ? 'audio' : null;
  const row = kind && q.get(`SELECT * FROM ${kind}s WHERE id = ?`, int(b[kind]));
  if (!row || !canSeeMedia(req.user.id, kind, row)) fail(404, tr('Не знайдено'));
  if (row.status !== 'fetch') return res.json({ status: row.status, near: 0 });
  if (!wantFile(row.file)) fail(409, tr('Цей файл зараз нізвідки завантажити'));
  res.json({ status: 'fetch', near: fetchSoon() });
});

/** Цей пристрій — мій: приєднати до особи id з пристрою поруч. Повертає код, який має збігтися на тому пристрої. */
apiRoutes.post('/p2p/link', async (req, res) => {
  res.json(await startLink(req.user, String((req.body || {}).id || '')));
});

apiRoutes.delete('/p2p/link', (req, res) => {
  cancelLink(req.user.id);
  res.json({ ok: true });
});

/** На старому пристрої: «так, це мій пристрій» чи «ні». */
apiRoutes.post('/p2p/links/:id/approve', async (req, res) => {
  res.json(await approveLink(req.user.id, int(req.params.id)));
});

apiRoutes.post('/p2p/links/:id/decline', (req, res) => {
  declineLink(req.user.id, int(req.params.id));
  res.json({ ok: true });
});

/** Прибрати свій пристрій (старий чи дублікат): зникне з «Моїх пристроїв», обмін з ним припиниться. Себе — 400. */
apiRoutes.delete('/p2p/devices/:dev', async (req, res) => {
  res.json(await removeDevice(req.user.id, String(req.params.dev)));
});

apiRoutes.post('/p2p/request', async (req, res) => {
  const id = String((req.body || {}).id || '');
  if (!isPub(id)) fail(400, tr('Кого саме?'));
  if (id === req.user.p2p_id) fail(400, tr('Це ви'));
  res.json(await requestFriend(req.user, id));
});

apiRoutes.post('/p2p/connect', async (req, res) => {
  const peer = await addManual(str((req.body || {}).address, 200));
  res.json({ ok: true, node: peer.node, people: peer.people.length });
});

apiRoutes.post('/p2p/forget', (req, res) => {
  const base = normalizeAddress(str((req.body || {}).address, 200));
  if (base) removeManual(base);
  res.json({ ok: true });
});

/** «Синхронізувати пристрої» — примусово, зі своїми пристроями поруч: { near, entries }. */
apiRoutes.post('/p2p/devices/sync', async (req, res) => {
  if (!req.user.p2p_id) fail(409, tr('Цей профіль ще не має своїх пристроїв'));
  await resendChannels(req.user.id); // лист для своїх пристроїв — до обміну, щоб пішов уже зараз
  res.json(await syncOwnDevices(req.user.p2p_id));
});

apiRoutes.post('/p2p/sync', async (req, res) => {
  const results = await syncAll();
  res.json({ peers: results.length, entries: results.reduce((n, r) => n + (r?.entries || 0), 0) });
});
