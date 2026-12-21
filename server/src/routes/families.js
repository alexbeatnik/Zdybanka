import path from 'node:path';
import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireAuth } from '../auth.js';
import { UPLOAD_DIR } from '../config.js';
import { briefMap, notify } from '../models.js';
import { emit, pushCounters } from '../realtime.js';
import { photoUpload, rel } from '../upload.js';
import { fail, int, str, removeUpload, page } from '../util.js';
import { tr } from '../i18n.js';

const r = Router();
r.use(requireAuth, (req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});

const fields = 'id, author_id, kind, parent_id, title, note, url, done, starts, remind_at';
const members = (id) => q.all('SELECT user_id, active FROM family_members WHERE family_id = ? ORDER BY rowid', id);
function access(req, allowInvitation = false) {
  const family = q.get(`SELECT f.*, m.active FROM families f JOIN family_members m ON m.family_id = f.id
    WHERE f.id = ? AND m.user_id = ?`, int(req.params.id), req.user.id);
  if (!family || (!family.active && !allowInvitation)) fail(404, tr('Родину не знайдено'));
  return family;
}
function owner(req) {
  const f = access(req);
  if (f.owner_id !== req.user.id) fail(403, tr('Це може зробити лише засновник родини'));
  return f;
}
function entry(fid, id, kind) {
  const e = q.get('SELECT * FROM family_entries WHERE family_id = ? AND id = ?', fid, int(id));
  if (!e || (kind && e.kind !== kind)) fail(404, tr('Запис не знайдено'));
  return e;
}
function changed(id, includeInvited = false) {
  for (const m of members(id)) {
    if (!m.active && !includeInvited) continue;
    emit(m.user_id, 'family_changed', { id });
    if (m.active) pushCounters(m.user_id);
  }
}
function removed(id, uid) {
  emit(uid, 'family_changed', { id, removed: true });
  pushCounters(uid);
}
function titleOf(value) {
  const title = str(value, 180);
  if (!title) fail(400, tr('Вкажіть назву'));
  return title;
}

r.get('/', (req, res) => {
  const items = q.all(`SELECT f.*, m.active, trim(u.first_name || ' ' || u.last_name) AS host
    FROM family_members m JOIN families f ON f.id = m.family_id JOIN users u ON u.id = f.owner_id
    WHERE m.user_id = ? ORDER BY m.active, f.id DESC`, req.user.id);
  res.json({ items });
});

r.post('/', (req, res) => {
  const title = titleOf(req.body?.title);
  const id = tx(() => {
    const { id } = q.run('INSERT INTO families(owner_id,title) VALUES (?,?)', req.user.id, title);
    q.run('INSERT INTO family_members(family_id,user_id,active) VALUES (?,?,1)', id, req.user.id);
    return id;
  });
  changed(id);
  res.status(201).json({ id, title });
});

r.get('/:id', (req, res) => {
  const f = access(req);
  const roster = members(f.id).filter((m) => m.active || f.owner_id === req.user.id);
  const people = briefMap(roster.map((m) => m.user_id));
  const entries = q.all(`SELECT ${fields},
    CASE WHEN kind = 'album' THEN (SELECT COUNT(*) FROM family_entries p WHERE p.parent_id = e.id) END AS count,
    CASE WHEN kind = 'album' THEN (SELECT MAX(id) FROM family_entries p WHERE p.parent_id = e.id) END AS cover
    FROM family_entries e WHERE family_id = ? AND kind != 'photo' ORDER BY id DESC`, f.id);
  res.json({ ...f, members: roster.map((m) => ({ ...people.get(m.user_id), active: !!m.active })), entries });
});

r.post('/:id/invite', (req, res) => {
  const f = owner(req);
  const ids = req.body?.members;
  if (!Array.isArray(ids) || !ids.length || ids.length > 31 || ids.some((id) => !Number.isSafeInteger(id))) fail(400, tr('Оберіть друзів'));
  const taken = new Set(members(f.id).map((m) => m.user_id));
  const fresh = [...new Set(ids)].filter((id) => !taken.has(id));
  if (taken.size + fresh.length > 32) fail(400, tr('У родині може бути до 32 людей'));
  tx(() => {
    for (const uid of fresh) {
      if (!q.get(`SELECT 1 FROM friends a JOIN users u ON u.id = a.friend_id WHERE a.user_id = ?
          AND a.friend_id = ? AND u.is_remote = 0 AND u.is_bot = 0`, req.user.id, uid)) fail(403, tr('Запросити можна лише друзів із цього сервера'));
      q.run('INSERT INTO family_members(family_id,user_id) VALUES (?,?)', f.id, uid);
    }
  });
  for (const uid of fresh) notify(uid, req.user.id, 'family_invite', 'family', f.id, f.title);
  changed(f.id, true);
  res.json({ ok: true });
});

r.post('/:id/join', (req, res) => {
  const f = access(req, true);
  if (f.active) fail(409, tr('Ви вже в родині'));
  tx(() => {
    q.run('UPDATE family_members SET active = 1 WHERE family_id = ? AND user_id = ?', f.id, req.user.id);
    q.run("DELETE FROM notifications WHERE user_id = ? AND object_type = 'family' AND object_id = ?", req.user.id, f.id);
  });
  changed(f.id);
  res.json({ ok: true });
});

r.delete('/:id/members/:uid', (req, res) => {
  const f = access(req, true);
  const uid = int(req.params.uid);
  if (uid !== req.user.id && req.user.id !== f.owner_id) fail(403, tr('Вилучати учасників може лише засновник'));
  if (uid === f.owner_id) fail(400, tr('Засновник може закрити родину'));
  if (!q.run('DELETE FROM family_members WHERE family_id = ? AND user_id = ?', f.id, uid).changes) fail(404, tr('Учасника не знайдено'));
  removed(f.id, uid);
  changed(f.id);
  res.json({ ok: true });
});

r.delete('/:id', (req, res) => {
  const f = owner(req);
  const before = members(f.id);
  const photos = q.all("SELECT file FROM family_entries WHERE family_id = ? AND kind = 'photo'", f.id);
  q.run('DELETE FROM families WHERE id = ?', f.id);
  for (const p of photos) removeUpload(p.file);
  for (const m of before) removed(f.id, m.user_id);
  res.json({ ok: true });
});

function values(kind, b) {
  const title = titleOf(b.title);
  const note = str(b.note, 2000);
  let url = null, starts = null, reminder = null;
  if (kind === 'link') {
    let u;
    try { u = new URL(str(b.url, 2048)); } catch {}
    if (!u || !['https:', 'http:'].includes(u.protocol) || u.username || u.password) fail(400, tr('Введіть посилання з http або https без логіна й пароля'));
    url = u.href;
  }
  if (kind === 'event') {
    starts = b.starts;
    if (!Number.isSafeInteger(starts) || starts < 1 || starts > 253402300799) fail(400, tr('Вкажіть дату й час'));
    if (b.lead != null) {
      if (![0, 15, 60, 1440].includes(b.lead)) fail(400, tr('Оберіть час нагадування'));
      reminder = starts - b.lead * 60;
    }
  }
  return [title, note, url, starts, reminder];
}

r.post('/:id/entries', (req, res) => {
  const f = access(req);
  const b = req.body || {};
  if (!['list', 'item', 'event', 'album', 'link'].includes(b.kind)) fail(400, tr('Невідомий тип запису'));
  const parent = b.kind === 'item' ? entry(f.id, b.parent_id, 'list').id : null;
  const { id } = q.run(`INSERT INTO family_entries(family_id,author_id,kind,parent_id,title,note,url,starts,remind_at)
    VALUES (?,?,?,?,?,?,?,?,?)`, f.id, req.user.id, b.kind, parent, ...values(b.kind, b));
  changed(f.id);
  res.status(201).json({ id });
});

r.patch('/:id/entries/:entry', (req, res) => {
  const f = access(req);
  const e = entry(f.id, req.params.entry);
  const b = req.body || {};
  if (e.kind === 'item' && typeof b.done === 'boolean') {
    q.run('UPDATE family_entries SET done = ? WHERE id = ?', b.done, e.id);
  } else {
    if (req.user.id !== f.owner_id && req.user.id !== e.author_id) fail(403, tr('Змінювати запис може автор або засновник'));
    if (e.kind === 'photo') fail(400, tr('Змінювати фотографії не можна'));
    const args = values(e.kind, { ...e, lead: e.remind_at == null ? null : (e.starts - e.remind_at) / 60, ...b });
    const rescheduled = e.starts !== args[3] || e.remind_at !== args[4];
    tx(() => {
      if (rescheduled) q.run("DELETE FROM notifications WHERE object_type = 'family_event' AND object_id = ?", e.id);
      else if (e.kind === 'event') q.run("UPDATE notifications SET text = ? WHERE object_type = 'family_event' AND object_id = ?", args[0], e.id);
      q.run(`UPDATE family_entries SET title=?,note=?,url=?,starts=?,remind_at=?,
        notified=CASE WHEN ? THEN 0 ELSE notified END WHERE id=?`, ...args, rescheduled, e.id);
    });
  }
  changed(f.id);
  res.json({ ok: true });
});

r.delete('/:id/entries/:entry', (req, res) => {
  const f = access(req);
  const e = entry(f.id, req.params.entry);
  if (req.user.id !== f.owner_id && req.user.id !== e.author_id) fail(403, tr('Видаляти запис може автор або засновник'));
  const files = q.all(`SELECT file FROM family_entries WHERE family_id = ? AND kind = 'photo'
    AND (parent_id = ? OR id = ?)`, f.id, e.id, e.id);
  q.run('DELETE FROM family_entries WHERE id = ?', e.id);
  for (const p of files) removeUpload(p.file);
  changed(f.id);
  res.json({ ok: true });
});

function album(req) {
  const f = access(req);
  return entry(f.id, req.params.album, 'album');
}

r.get('/:id/albums/:album', (req, res) => {
  const a = album(req);
  const { limit, offset } = page(req, 40, 100);
  const photos = q.all(`SELECT id, author_id FROM family_entries WHERE parent_id = ? AND family_id = ?
    AND kind = 'photo' ORDER BY id DESC LIMIT ? OFFSET ?`, a.id, a.family_id, limit, offset);
  res.json({ items: photos });
});

// Перевіряємо доступ і до, і після завантаження. За цей час учасника могли вилучити.
r.post('/:id/albums/:album', (req, res, next) => { album(req); next(); },
  photoUpload('photos', '.private', 20), (req, res) => {
    const a = album(req);
    const files = req.files?.photos;
    if (!files?.length || files.some((p) => !p.size)) fail(400, tr('Оберіть фотографії'));
    const ids = tx(() => files.map((p) => q.run(`INSERT INTO family_entries(family_id,author_id,kind,parent_id,file)
      VALUES (?,?,'photo',?,?)`, a.family_id, req.user.id, a.id, rel(p)).id));
    changed(a.family_id);
    res.status(201).json({ ids });
  });

r.get('/:id/photos/:photo', (req, res) => {
  const f = access(req);
  const photo = entry(f.id, req.params.photo, 'photo');
  res.set('Content-Security-Policy', "default-src 'none'; sandbox");
  res.sendFile(path.join(UPLOAD_DIR, photo.file), { dotfiles: 'allow', cacheControl: false });
});

export default r;
