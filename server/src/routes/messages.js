import { REACTIONS } from '../../../web/js/reactions.js';
import path from 'node:path';
import { fetchSoon } from '../p2p/net.js';
import { Router } from 'express';
import { q, tx } from '../db.js';
import dialogRoutes, { dialogPreferences, hasDialog } from './dialogs.js';
import { listGroups } from '../groups.js';
import { requireAuth } from '../auth.js';
import { brief, briefMap, getUser, pushCounters, serVideo, serAudio, addedAudioSet, canSeeMedia } from '../models.js';
import { messageUpload, firstFile, rel } from '../upload.js';
import { now, str, int, fail, mediaUrl, ids, removeUpload } from '../util.js';
import { emit } from '../realtime.js';
import { config, UPLOAD_DIR } from '../config.js';
import { enqueue, initialStatus, onProcessed } from '../media.js';
import { events as p2pEvents } from '../p2p/store.js';
import { renewedOf } from '../p2p/renewed.js';
import {
  acceptFile, sendMessage, sendReceipt, sealWaiting, attachmentOf, canMail, MAIL_PHOTO_MB, mailPhotoOk, syncRead,
} from '../p2p/mail.js';
import { tr } from '../i18n.js';

const r = Router();
r.use(requireAuth);
r.use(dialogRoutes);

/** Відео чи трек, яким поділилися з бібліотеки (null, якщо його вже видалили). */
function sharedVideo(id) {
  return id ? serVideo(q.get('SELECT * FROM videos WHERE id = ?', id)) : null;
}
function sharedAudio(id, viewer) {
  const a = id && q.get('SELECT * FROM audios WHERE id = ?', id);
  return a ? serAudio(a, addedAudioSet(viewer, [a.id]).has(a.id)) : null;
}

function visibleInChat(m, viewer, peer) {
  return m && ((m.from_id === viewer && m.to_id === peer && !m.del_from)
    || (m.to_id === viewer && m.from_id === peer && !m.del_to));
}

// Цитата формується для конкретного читача. Чужого або видаленого тексту не повертаємо.
function replyOf(m, me) {
  if (!m.reply_id && !m.reply_gid) return null;
  const quoted = m.reply_id ? msgById(m.reply_id) : q.get('SELECT * FROM messages WHERE gid = ?', m.reply_gid);
  if (!visibleInChat(quoted, me, m.from_id === me ? m.to_id : m.from_id)) return { unavailable: true };
  const attachment = quoted.media_kind === 'file' ? '📎 ' + quoted.media_name : quoted.photo ? tr('Фото') : quoted.media_kind === 'video' || quoted.video_id ? tr('Відео') : tr('Аудіо');
  return { id: quoted.id, out: quoted.from_id === me, text: quoted.text.slice(0, 160) || attachment };
}

const fileName = (name) => str(name, 200).replace(/[\/\\:\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '_').replace(/^\.+/, '') || tr('Вкладення.bin');

const serMsg = (m, me) => ({
  id: m.id,
  from_id: m.from_id,
  to_id: m.to_id,
  peer_id: m.from_id === me ? m.to_id : m.from_id,
  out: m.from_id === me,
  reply: replyOf(m, me),
  text: m.text,
  photo: mediaUrl(m.photo),
  // файл, надісланий прямо в розмову
  media: m.media ? {
    kind: m.media_kind,
    url: m.media_kind === 'file' ? null : mediaUrl(m.media),
    decision: m.file_state || undefined,
    thumb: mediaUrl(m.media_thumb),
    name: m.media_kind === 'file' ? fileName(m.media_name) : m.media_name,
    duration: m.media_duration,
    status: m.media_status,
    size: m.media_size,
  } : null,
  video: sharedVideo(m.video_id),
  audio: sharedAudio(m.audio_id, me),
  created_at: m.created_at,
  is_read: !!m.is_read,
  // другові з іншого вузла: wait — чекає зустрічі, carry — везе спільний друг, done — доставлено, failed — не вдалося
  delivery: m.p2p_state || null,
});

/** Коли сервер дотиснув відео чи аудіо з розмови — оновлюємо його в обох співрозмовників. */
onProcessed((kind, id) => {
  // друзям з інших вузлів лист запечатується, коли файл готовий
  sealWaiting();
  if (!kind.startsWith('msg_')) return;
  const m = q.get('SELECT * FROM messages WHERE id = ?', id);
  if (!m) return;
  if (!m.del_from) emit(m.from_id, 'message_update', { message: serMsg(m, m.from_id) });
  if (!m.del_to && m.to_id !== m.from_id) emit(m.to_id, 'message_update', { message: serMsg(m, m.to_id) });
});

/* ---------- Пошта між вузлами ---------- */

const msgById = (id) => q.get('SELECT * FROM messages WHERE id = ?', id);

/** Прийшов лист від друга з іншого вузла. */
p2pEvents.on('msg_new', (id) => {
  const m = msgById(id);
  if (!m) return;
  emit(m.to_id, 'message_new', { message: serMsg(m, m.to_id), from: brief(getUser(m.from_id)) });
  pushCounters(m.to_id);
});

/** Своє повідомлення другові: його взяв спільний друг, доставили чи прочитали. */
p2pEvents.on('msg_changed', (list) => {
  for (const id of list) {
    const m = msgById(id);
    if (m && !m.del_from) emit(m.from_id, 'message_update', { message: serMsg(m, m.from_id) });
  }
});

p2pEvents.on('msg_read', ({ userId, peerId, ids }) => emit(userId, 'messages_read', { peer_id: peerId, reader_id: peerId, ids }));

/** Своє повідомлення, надіслане з іншого свого пристрою. */
p2pEvents.on('msg_out', (id) => {
  const m = msgById(id);
  if (m) emit(m.from_id, 'message_new', { message: serMsg(m, m.from_id), from: brief(getUser(m.from_id)) });
});

/** Вхідні прочитано на іншому своєму пристрої. */
p2pEvents.on('msg_seen', ({ userId, peerId, ids }) => {
  emit(userId, 'messages_read', { peer_id: peerId, reader_id: userId, ids });
  pushCounters(userId);
});

/** Відео чи аудіо від друга з іншого вузла докачано й розшифровано. */
p2pEvents.on('msg_media', (id) => {
  const m = msgById(id);
  if (m && !m.del_to) emit(m.to_id, 'message_update', { message: serMsg(m, m.to_id) });
});

/** Список діалогів. */
r.get('/dialogs', (req, res) => {
  const me = req.user.id;
  const rows = q.all(
    `WITH history AS (
       SELECT peer, MAX(id) AS last_id, SUM(CASE WHEN to_id = ? AND is_read = 0 THEN 1 ELSE 0 END) AS unread FROM (
         SELECT id, to_id, is_read, CASE WHEN from_id = ? THEN to_id ELSE from_id END AS peer FROM messages
         WHERE (from_id = ? AND del_from = 0) OR (to_id = ? AND del_to = 0)
       ) GROUP BY peer
     )
     SELECT * FROM history
     WHERE peer IN (SELECT peer FROM history ORDER BY last_id DESC LIMIT 500)
        OR peer IN (SELECT peer_id FROM dialog_settings WHERE user_id = ? AND
                    (pinned OR archived OR color IS NOT NULL OR folder_id IS NOT NULL))
     ORDER BY last_id DESC`,
    me, me, me, me, me,
  );
  const last = new Map(q.all('SELECT * FROM messages WHERE id IN (SELECT value FROM json_each(?))', ids(rows.map((x) => x.last_id))).map((m) => [m.id, m]));
  const users = briefMap(rows.map((x) => x.peer));
  res.json({
    ...dialogPreferences(me),
    groups: listGroups(me),
    items: rows.map((x) => ({
      peer: users.get(x.peer) || brief(null),
      unread: x.unread,
      last_message: serMsg(last.get(x.last_id), me),
    })),
  });
});

function markRead(me, peer, through = Number.MAX_SAFE_INTEGER) {
  // другові з іншого вузла відповідаємо «прочитано» листом
  const remote = q.get('SELECT p2p_id FROM users WHERE id = ? AND is_remote = 1', peer);
  const gids = remote ? q.all('SELECT gid FROM messages WHERE from_id = ? AND to_id = ? AND is_read = 0 AND id <= ? AND gid IS NOT NULL', peer, me, through).map((m) => m.gid) : [];
  const { changes } = q.run('UPDATE messages SET is_read = 1 WHERE from_id = ? AND to_id = ? AND is_read = 0 AND id <= ?', peer, me, through);
  if (changes) {
    emit(peer, 'messages_read', { peer_id: me, reader_id: me, through });
    emit(me, 'messages_read', { peer_id: peer, reader_id: me, through });
    pushCounters(me);
  }
  if (gids.length) {
    sendReceipt(me, remote.p2p_id, 'read', gids).catch((e) => console.error(tr('P2P: «прочитано» не надіслано:'), e.message));
    syncRead(me, gids); // і своїм іншим пристроям
  }
  return changes;
}

function visibleMessage(req) {
  const me = req.user.id;
  const m = msgById(int(req.params.id));
  const peer = m?.from_id === me ? m.to_id : m?.from_id;
  if (!visibleInChat(m, me, peer)) fail(404, tr('Повідомлення не знайдено'));
  return { me, peer, m };
}

function reactionsFor(list) {
  const map = new Map();
  for (const { message_id, user_id, reaction } of q.all(
    'SELECT * FROM message_reactions WHERE message_id IN (SELECT value FROM json_each(?))', ids(list))) {
    if (!map.has(message_id)) map.set(message_id, []);
    map.get(message_id).push({ user_id, reaction });
  }
  return map;
}

r.put('/messages/:id/reaction', (req, res) => {
  const { me, peer, m } = visibleMessage(req);
  if (getUser(peer).is_remote) fail(400, tr('Реакції доступні лише на одному сервері'));
  const reaction = req.body?.reaction;
  if (reaction === null) q.run('DELETE FROM message_reactions WHERE message_id = ? AND user_id = ?', m.id, me);
  else {
    if (!REACTIONS.includes(reaction)) fail(400, tr('Невідома реакція'));
    q.run(`INSERT INTO message_reactions(message_id, user_id, reaction) VALUES (?, ?, ?)
           ON CONFLICT(message_id, user_id) DO UPDATE SET reaction = excluded.reaction`, m.id, me, reaction);
  }
  const data = { id: m.id, reactions: reactionsFor([m.id]).get(m.id) || [] };
  emit(me, 'message_reactions', { ...data, peer_id: peer });
  if (peer !== me && visibleInChat(m, peer, me)) emit(peer, 'message_reactions', { ...data, peer_id: me });
  res.json(data);
});

function pinned(me, peer) {
  const m = q.get(`SELECT m.* FROM message_pins p JOIN messages m ON m.id = p.message_id
                   WHERE p.user_id = ? AND p.peer_id = ?`, me, peer);
  return visibleInChat(m, me, peer) ? serMsg(m, me) : null;
}

r.put('/messages/:id/pin', (req, res) => {
  const { me, peer, m } = visibleMessage(req);
  if (typeof req.body?.pinned !== 'boolean') fail(400, tr('Вкажіть стан закріплення'));
  if (req.body.pinned) {
    q.run(`INSERT INTO message_pins(user_id, peer_id, message_id) VALUES (?, ?, ?)
           ON CONFLICT(user_id, peer_id) DO UPDATE SET message_id = excluded.message_id`, me, peer, m.id);
  } else q.run('DELETE FROM message_pins WHERE user_id = ? AND message_id = ?', me, m.id);
  const data = { peer_id: peer, pin: pinned(me, peer) };
  emit(me, 'message_pin', data);
  res.json(data);
});

const mediaFilters = new Map([
  ['photo', "photo IS NOT NULL AND photo != ''"],
  ['video', "(media_kind = 'video' OR video_id IS NOT NULL)"],
  ['audio', "(media_kind = 'audio' OR audio_id IS NOT NULL)"],
  ['file', "media_kind = 'file'"],
]);

/** Історія переписки з користувачем. ?before_id= для підвантаження старіших. */
r.get('/messages/:peer', (req, res) => {
  const me = req.user.id;
  const peerUser = getUser(int(req.params.peer));
  if (!peerUser) fail(404, tr('Користувача не знайдено'));
  const peer = peerUser.id;
  const filter = mediaFilters.get(req.query.media);
  if (req.query.media !== undefined && !filter) fail(400, tr('Невідомий тип вкладення'));
  const before = int(req.query.before_id) || Number.MAX_SAFE_INTEGER;
  const limit = Math.min(200, Math.max(1, int(req.query.limit, 50)));
  const rows = q.all(
    `SELECT * FROM messages WHERE id < ? ${filter ? 'AND ' + filter : ''} AND ((from_id = ? AND to_id = ? AND del_from = 0) OR (from_id = ? AND to_id = ? AND del_to = 0))
     ORDER BY id DESC LIMIT ?`,
    before, me, peer, peer, me, limit + 1,
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  if (filter) return res.json({ items: page.map((m) => serMsg(m, me)), has_more: hasMore });
  const reactions = reactionsFor(page.map((m) => m.id));
  const items = page.reverse().map((m) => ({ ...serMsg(m, me), reactions: reactions.get(m.id) || [] }));
  if (req.query.mark_read !== '0') markRead(me, peer);
  // p2p — друг з іншого вузла: повідомлення йдуть, коли ви поруч (відео й аудіо — окремим зашифрованим файлом)
  // friend — чи можна йому писати; renewed_by — новий профіль цієї людини, якщо вона, схоже, зареєструвалася заново
  const remote = peerUser.is_remote ? {
    friend: !!q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', me, peer),
    renewed_by: (() => { const u = renewedOf(me, peer); return u ? brief(u) : undefined; })(),
  } : {};
  res.json({ peer: { ...brief(peerUser), last_seen: peerUser.last_seen, p2p: !!peerUser.is_remote, ...remote }, pin: pinned(me, peer), has_more: hasMore, items });
});

const LIMIT_MB = { file: () => config.maxFileMB, photo: () => config.maxPhotoMB, video: () => config.maxVideoMB, audio: () => config.maxAudioMB };

/**
 * Надіслати повідомлення. JSON {text, video_id?, audio_id?} або multipart:
 * text + один файл: photo | video (+ thumb, duration) | audio (+ name, duration).
 */
r.post('/messages/:peer', messageUpload(), async (req, res) => {
  const me = req.user.id;
  const b = req.body || {};
  const files = ['photo', 'video', 'thumb', 'audio', 'file'].map((f) => firstFile(req, f)).filter(Boolean);
  const drop = () => files.forEach((f) => removeUpload(rel(f)));
  try {
    const peerUser = getUser(int(req.params.peer));
    if (!peerUser) fail(404, tr('Користувача не знайдено'));
    if (peerUser.is_bot) fail(400, tr('Це службовий акаунт новин — він не читає повідомлень'));
    const text = str(b.text, 20000);
    const reply = b.reply_id ? msgById(int(b.reply_id)) : null;
    if (b.reply_id && !visibleInChat(reply, me, peerUser.id)) fail(400, tr('Повідомлення для відповіді недоступне'));
    const document = firstFile(req, 'file');
    if (document && (!document.size || int(b.audio_id) || int(b.video_id))) fail(400, tr('Виберіть один непорожній файл'));
    const photo = firstFile(req, 'photo');
    const video = firstFile(req, 'video');
    const audio = firstFile(req, 'audio');
    const thumb = video ? firstFile(req, 'thumb') : null;
    if ([document, photo, video, audio].filter(Boolean).length > 1) fail(400, tr('Одне повідомлення — один файл'));
    for (const [field, f] of [['file', document], ['photo', photo], ['video', video], ['audio', audio]]) {
      if (f && f.size > LIMIT_MB[field]() * 1024 * 1024) fail(413, tr`Файл завеликий: можна до ${LIMIT_MB[field]()} МБ`);
    }
    if (firstFile(req, 'thumb') && !video) removeUpload(rel(firstFile(req, 'thumb')));

    const videoId = int(b.video_id) || null;
    const audioId = int(b.audio_id) || null;
    // надіслати можна лише те, що бачиш сам (відео й треки друзів інших людей пристрою — ні)
    if (videoId && !canSeeMedia(me, 'video', q.get('SELECT * FROM videos WHERE id = ?', videoId))) fail(404, tr('Відеозапис не знайдено'));
    if (audioId && !canSeeMedia(me, 'audio', q.get('SELECT * FROM audios WHERE id = ?', audioId))) fail(404, tr('Аудіозапис не знайдено'));
    if (!text && !document && !photo && !video && !audio && !videoId && !audioId) fail(400, tr('Повідомлення порожнє'));

    const file = document || video || audio;
    const kind = document ? 'file' : video ? 'video' : audio ? 'audio' : null;
    const name = document ? fileName(document.originalname) : file ? (str(b.name, 200) || str(file.originalname.replace(/\.[^.]+$/, ''), 200) || (video ? tr('Відео') : tr('Аудіо'))) : '';
    const insert = (p2pState) => q.run(
      `INSERT INTO messages(from_id, to_id, text, photo, media, media_kind, media_name, media_thumb, media_duration, media_status, media_size,
         video_id, audio_id, created_at, is_read, p2p_state, reply_id, reply_gid, file_state) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      me, peerUser.id, text, rel(photo), rel(file), kind, name, rel(thumb), Math.max(0, Number(b.duration) || 0),
      kind && !document ? initialStatus(`msg_${kind}`) : 'ready', file ? file.size : 0, videoId, audioId, now(), peerUser.id === me ? 1 : 0, p2pState, reply?.id ?? null, reply?.gid ?? null, document ? (peerUser.id === me ? 'accepted' : 'offered') : null,
    ).id;

    if (peerUser.is_remote) {
      checkRemote(req.user, peerUser, photo);
      const id = insert('wait');
      const m = msgById(id);
      // файл, що стискається, піде листом після стиснення (onProcessed → sealWaiting)
      if (attachmentOf(m)?.status !== 'queued') {
        try {
          await sendMessage(m);
        } catch (e) {
          q.run('DELETE FROM messages WHERE id = ?', id);
          throw e;
        }
      }
      if (kind && !document) enqueue(`msg_${kind}`, id);
      const fresh = msgById(id);
      emit(me, 'message_new', { message: serMsg(fresh, me), from: brief(req.user) });
      res.status(201).json(serMsg(fresh, me));
      return;
    }

    const id = insert(null);
    if (kind && !document) enqueue(`msg_${kind}`, id);
    const m = q.get('SELECT * FROM messages WHERE id = ?', id);
    const sender = brief(req.user);
    emit(peerUser.id, 'message_new', { message: serMsg(m, peerUser.id), from: sender });
    if (peerUser.id !== me) emit(me, 'message_new', { message: serMsg(m, me), from: sender });
    pushCounters(peerUser.id);
    res.status(201).json(serMsg(m, me));
  } catch (e) {
    drop();
    throw e;
  }
});

/** Другові з іншого вузла: зашифрований лист чекає, поки вузли будуть поруч. Що перевірити до запису. */
function checkRemote(user, peerUser, photo) {
  if (!q.get('SELECT 1 FROM friends WHERE user_id = ? AND friend_id = ?', user.id, peerUser.id)) fail(403, tr('Другові з іншого пристрою можна писати, лише коли ви друзі'));
  if (!canMail(peerUser)) fail(409, tr('Ще немає ключів друга — зачекайте, поки ваші пристрої побачать одне одного'));
  if (photo && !mailPhotoOk(photo.filename)) fail(400, tr('Такий формат фото другові з іншого пристрою не надіслати'));
  if (photo && photo.size > MAIL_PHOTO_MB * 1024 * 1024) fail(413, tr`Другові з іншого пристрою можна надіслати фото до ${MAIL_PHOTO_MB} МБ`);
}

function privateFile(req) {
  const m = msgById(int(req.params.id));
  const uid = req.user.id;
  if (!m || m.media_kind !== 'file' || !/^\.private\/[a-f0-9-]+\.bin$/.test(m.media) ||
      !visibleInChat(m, uid, m.from_id === uid ? m.to_id : m.from_id)) fail(404, tr('Файл не знайдено'));
  return m;
}

r.get('/messages/:id/file', (req, res) => {
  const m = privateFile(req);
  if (m.from_id !== req.user.id && m.file_state !== 'accepted') fail(403, tr('Файл не прийнято'));
  if (m.media_status !== 'ready') fail(409, tr('Файл ще не готовий'));
  res.set({ 'Cache-Control': 'private, no-store', 'X-Content-Type-Options': 'nosniff',
    'Content-Type': 'application/octet-stream', 'Content-Security-Policy': "default-src 'none'; sandbox" });
  res.download(path.join(UPLOAD_DIR, m.media), fileName(m.media_name), { dotfiles: 'allow', cacheControl: false });
});

r.post('/messages/:id/file', async (req, res) => {
  const m = privateFile(req);
  if (m.to_id !== req.user.id) fail(403, tr('Це може зробити лише одержувач'));
  if (typeof req.body?.accept !== 'boolean') fail(400, tr('Підтвердьте отримання файлу'));
  const state = req.body.accept ? 'accepted' : 'declined';
  if (m.file_state !== 'offered') fail(409, tr('Вибір уже зроблено'));
  const secret = q.get('SELECT * FROM p2p_secrets WHERE message_id = ?', m.id);
  if (m.media_status === 'offered' && !secret) fail(409, tr('Немає ключа до файлу'));
  tx(() => {
    q.run('UPDATE messages SET file_state = ? WHERE id = ?', state, m.id);
    if (!secret) return;
    if (req.body.accept) acceptFile(m, secret);
    else {
      q.run('DELETE FROM p2p_secrets WHERE hash = ?', secret.hash);
      q.run("UPDATE messages SET media_status = 'declined' WHERE id = ?", m.id);
    }
  });
  if (secret) {
    await sendReceipt(req.user.id, secret.sender, state, [secret.mail_id]);
    if (req.body.accept) fetchSoon();
  }
  const fresh = msgById(m.id);
  if (!fresh) fail(404, tr('Повідомлення видалено'));
  if (!fresh.del_from) emit(fresh.from_id, 'message_update', { message: serMsg(fresh, fresh.from_id) });
  if (!fresh.del_to) emit(fresh.to_id, 'message_update', { message: serMsg(fresh, fresh.to_id) });
  res.json(serMsg(fresh, req.user.id));
});

r.post('/messages/:peer/read', (req, res) => {
  const through = req.body?.through;
  if (through !== undefined && (!Number.isSafeInteger(through) || through < 1)) fail(400, tr('Некоректна позиція'));
  res.json({ marked: markRead(req.user.id, int(req.params.peer), through) });
});

/** Видалити повідомлення у себе (у співрозмовника воно лишається). */
r.delete('/messages/:id', (req, res) => {
  const me = req.user.id;
  const m = q.get('SELECT * FROM messages WHERE id = ?', int(req.params.id));
  if (!m || (m.from_id !== me && m.to_id !== me)) fail(404, tr('Повідомлення не знайдено'));
  const peer = m.from_id === me ? m.to_id : m.from_id;
  const unpinned = tx(() => {
    if (m.from_id === me) q.run('UPDATE messages SET del_from = 1 WHERE id = ?', m.id);
    if (m.to_id === me) q.run('UPDATE messages SET del_to = 1, is_read = 1 WHERE id = ?', m.id);
    const { changes } = q.run('DELETE FROM message_pins WHERE user_id = ? AND message_id = ?', me, m.id);
    cleanup([m.id]);
    if (!hasDialog(me, peer)) q.run('DELETE FROM dialog_settings WHERE user_id = ? AND peer_id = ?', me, peer);
    return changes;
  });
  if (unpinned) emit(me, 'message_pin', { peer_id: peer, pin: null });
  emit(me, 'dialogs_changed', {});
  pushCounters(me);
  res.json({ ok: true });
});

/** Видалити весь діалог у себе. */
r.delete('/dialogs/:peer', (req, res) => {
  const me = req.user.id;
  const peer = int(req.params.peer);
  tx(() => {
    const list = q.all('SELECT id FROM messages WHERE (from_id = ? AND to_id = ?) OR (from_id = ? AND to_id = ?)', me, peer, peer, me).map((x) => x.id);
    q.run('UPDATE messages SET del_from = 1 WHERE from_id = ? AND to_id = ?', me, peer);
    q.run('UPDATE messages SET del_to = 1, is_read = 1 WHERE from_id = ? AND to_id = ?', peer, me);
    q.run('DELETE FROM message_pins WHERE user_id = ? AND peer_id = ?', me, peer);
    q.run('DELETE FROM dialog_settings WHERE user_id = ? AND peer_id = ?', me, peer);
    cleanup(list);
  });
  emit(me, 'message_pin', { peer_id: peer, pin: null });
  emit(me, 'dialogs_changed', {});
  pushCounters(me);
  res.json({ ok: true });
});

/** Повідомлення, видалені обома сторонами, прибираємо з бази разом із файлами.
 * У друга з іншого вузла своя копія, тож тут вистачає видалення нашою людиною. */
function cleanup(list) {
  if (!list.length) return;
  const gone = q.all(
    `SELECT m.* FROM messages m JOIN users f ON f.id = m.from_id JOIN users t ON t.id = m.to_id
     WHERE m.id IN (SELECT value FROM json_each(?)) AND (m.del_from = 1 OR m.from_id = m.to_id OR f.is_remote = 1) AND (m.del_to = 1 OR t.is_remote = 1)`, ids(list),
  );
  for (const m of gone) {
    q.run('DELETE FROM messages WHERE id = ?', m.id);
    removeUpload(m.photo);
    removeUpload(m.media);
    removeUpload(m.media_thumb);
  }
}

export default r;
