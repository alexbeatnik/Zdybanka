// Приватні дані передаються тільки у листах sync між пристроями однієї людини.
import { randomUUID } from 'node:crypto';
import { q } from '../db.js';
import { config } from '../config.js';
import { emit } from '../realtime.js';
import { fail } from '../util.js';
import { events, localMe, siblingsOf } from './store.js';
import { syncOwn } from './mail.js';
import { isGid } from '../../../web/js/p2p/core.js';
import { parseLyrics } from '../../../web/js/lyrics.js';
import { tr } from '../i18n.js';

const refOf = (a) => a.gid || '@' + a.id;
const read = (uid, slot) => q.get('SELECT * FROM audio_personal WHERE user_id = ? AND slot = ?', uid, slot);
const log = (e) => console.error(tr('Синхронізація музики:'), e.message);

function track(ref) {
  return ref.startsWith('@') ? q.get('SELECT * FROM audios WHERE id = ? AND gid IS NULL', Number(ref.slice(1)))
    : q.get('SELECT * FROM audios WHERE gid = ?', ref);
}

// Індекс вказує на конкретне входження треку, навіть якщо той повторюється.
function validQueue(queue, ref, local) {
  const refs = local ? queue?.ids : queue?.refs;
  return Array.isArray(refs) && refs.length <= 20000 && Number.isSafeInteger(queue.index) &&
    refs[queue.index] === ref && typeof queue.repeat === 'boolean' && typeof queue.shuffle === 'boolean' &&
    refs.every(local ? Number.isSafeInteger : isGid);
}

function encodeQueue(queue, id) {
  if (!validQueue(queue, id, true)) fail(400, tr('Некоректна черга відтворення'));
  const { ids, index, shuffle, repeat } = queue;
  const refs = q.all(`SELECT a.id, a.gid FROM json_each(?) j LEFT JOIN audios a ON a.id = j.value
    ORDER BY j.key`, JSON.stringify(ids)).map((a) => a.id && refOf(a));
  return JSON.stringify({ refs: refs.filter(Boolean), index: refs.slice(0, index).filter(Boolean).length, shuffle, repeat });
}

function publicQueue(json, uid, withAdded) {
  const { refs, index, shuffle, repeat } = JSON.parse(json);
  const rows = q.all(`SELECT a.*, j.key AS ordinal FROM json_each(?) j JOIN audios a
    ON a.gid = j.value OR (a.gid IS NULL AND a.id = CAST(substr(j.value, 2) AS INTEGER) AND j.value LIKE '@%')
    WHERE a.status != 'fetch' ORDER BY j.key`, JSON.stringify(refs));
  return { items: withAdded(rows, uid), index: rows.findIndex((r) => r.ordinal === index), shuffle, repeat, total: refs.length };
}

function store(uid, row, local) {
  const { slot, ref, rev, lyrics, position, duration, playback, seq } = row;
  q.run(`INSERT OR REPLACE INTO audio_personal(user_id, slot, ref, rev, lyrics, position, duration, playback, seq, queue, pending)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, uid, slot, ref, rev, lyrics, position, duration, playback, seq, row.queue, local && config.p2p);
  emit(uid, slot ? 'lyrics_changed' : 'resume_changed', { id: track(ref)?.id, rev });
  if (local && config.p2p && isGid(ref)) send(uid, row).catch(log);
}

async function send(uid, row) {
  const me = localMe(uid);
  if (!me || !siblingsOf(me.id.pub, me.dev.pub).length) return;
  const { ref, rev, slot, lyrics, position, duration } = row;
  const item = slot ? { lyrics } : { position, duration };
  if (!slot && row.queue) {
    const { refs, index, shuffle, repeat } = JSON.parse(row.queue);
    item.queue = { refs: refs.filter(isGid), index: refs.slice(0, index).filter(isGid).length, shuffle, repeat };
  }
  await syncOwn(uid, [{ k: 'music', ref, rev, ...item }]);
  q.run('UPDATE audio_personal SET pending = 0 WHERE user_id = ? AND slot = ? AND rev = ?', uid, slot, rev);
}

function save(uid, data, previous) {
  const time = Math.max(Date.now(), (parseInt(previous?.rev, 10) || 0) + 1);
  const rev = time + '-' + randomUUID();
  store(uid, { ...data, rev }, true);
  return rev;
}

function validPosition({ position, duration }) {
  return Number.isFinite(position) && Number.isFinite(duration) && duration > 0 && duration <= 1e6 &&
    position >= 0 && position <= duration;
}

events.on('own_music', ({ userId, items }) => {
  for (const it of items) {
    const { ref, rev, lyrics, position, duration } = it;
    if (!isGid(ref) || typeof rev !== 'string' || !/^\d{13}-[0-9a-f-]{36}$/.test(rev) ||
        parseInt(rev, 10) > Date.now() + 86400000 || q.get('SELECT 1 FROM p2p_gone WHERE gid = ?', ref)) continue;
    const slot = typeof lyrics === 'string' ? ref : '';
    if ((read(userId, slot)?.rev || '') >= rev) continue;
    if (slot && lyrics) {
      try { parseLyrics(lyrics); } catch { continue; }
    }
    if (!slot && !validPosition(it)) continue;
    if (!slot && it.queue && !validQueue(it.queue, ref, false)) continue;
    const queue = !slot && it.queue ? JSON.stringify(it.queue) : null;
    store(userId, { slot, ref, rev, queue, ...(slot ? { lyrics } : { position, duration }) }, false);
  }
});

// Поки локальний трек ще оброблявся, він міг не мати глобального id.
events.on('audio_gid', ({ id, gid }) => {
  const previous = '@' + id;
  q.run(`UPDATE audio_personal SET ref = ?, slot = CASE WHEN slot = '' THEN '' ELSE ? END WHERE ref = ?`, gid, gid, previous);
  for (const row of q.all('SELECT * FROM audio_personal WHERE queue IS NOT NULL')) {
    const queue = JSON.parse(row.queue);
    if (!queue.refs.includes(previous)) continue;
    queue.refs = queue.refs.map((r) => r === previous ? gid : r);
    save(row.user_id, { ...row, queue: JSON.stringify(queue) }, row);
  }
  for (const row of q.all('SELECT * FROM audio_personal WHERE ref = ? AND queue IS NULL', gid)) send(row.user_id, row).catch(log);
});

async function catchUp(uid, all) {
  const rows = q.all("SELECT slot FROM audio_personal WHERE user_id = ? AND ref NOT LIKE '@%' AND (pending = 1 OR ?)", uid, all);
  for (const { slot } of rows) {
    const row = read(uid, slot);
    if (row && isGid(row.ref)) await send(uid, row);
  }
}
events.on('sibling', ({ userId, by }) => {
  if (localMe(userId)?.dev.pub === by) catchUp(userId, true).catch(log);
});
events.on('ready', () => {
  for (const row of q.all('SELECT user_id FROM p2p_local')) catchUp(row.user_id, false).catch(log);
});

export function clearResume(uid, audio) {
  const row = read(uid, '');
  if (row && (!audio || track(row.ref)?.id === audio)) {
    save(uid, { slot: '', ref: row.ref, position: 0, duration: row.duration }, row);
  }
}

export function personalMusic(r, loadAudio, withAdded) {
  r.get('/audio/:id/lyrics', (req, res) => {
    const row = read(req.user.id, refOf(loadAudio(req.params.id)));
    res.set('Cache-Control', 'private, no-store').json({ text: row?.lyrics || '', rev: row?.rev || '' });
  });
  r.put('/audio/:id/lyrics', (req, res) => {
    const uid = req.user.id;
    const ref = refOf(loadAudio(req.params.id));
    const { text, rev } = req.body || {};
    if (typeof text !== 'string') fail(400, tr('Потрібен текст пісні'));
    if (text) {
      try { parseLyrics(text); } catch (e) { fail(400, e.message); }
    }
    const previous = read(uid, ref);
    if (rev !== (previous?.rev || '')) fail(409, tr('Текст уже змінився на іншому пристрої'));
    res.json({ rev: save(uid, { slot: ref, ref, lyrics: text }, previous) });
  });

  r.get('/audio/resume', (req, res) => {
    const uid = req.user.id;
    const row = read(uid, '');
    const audio = row?.position > 0 && row.position < row.duration && track(row.ref);
    res.set('Cache-Control', 'private, no-store').json({ item: audio && audio.status !== 'fetch' ? {
      queue: row.queue ? publicQueue(row.queue, uid, withAdded) : null,
      track: withAdded([audio], uid)[0], position: row.position, duration: row.duration, rev: row.rev,
    } : null });
  });
  r.put('/audio/resume', (req, res) => {
    const uid = req.user.id;
    const body = req.body || {};
    const { id, playback, seq, position, duration } = body;
    if (!Number.isSafeInteger(id) || !validPosition(body) || typeof playback !== 'string' ||
        !/^[a-z0-9-]{8,64}$/i.test(playback) || !Number.isSafeInteger(seq) || seq < 0) fail(400, tr('Некоректна позиція треку'));
    const ref = refOf(loadAudio(id));
    const previous = read(uid, '');
    // Запізніла пауза зі старої вкладки не повертає попередній трек.
    if (previous?.playback === playback ? previous.seq >= seq || previous.ref !== ref : seq !== 0) {
      fail(409, tr('Відтворення вже змінилося'));
    }
    const queue = body.queue != null ? encodeQueue(body.queue, id) : previous?.playback === playback ? previous.queue : null;
    const rev = save(uid, { slot: '', ref, playback, seq, position, duration, queue }, previous);
    res.json({ rev });
  });
  r.delete('/audio/resume', (req, res) => {
    const uid = req.user.id;
    if (read(uid, '')?.rev !== req.body?.rev) fail(409, tr('Відтворення вже змінилося'));
    clearResume(uid);
    res.json({ ok: true });
  });
}
