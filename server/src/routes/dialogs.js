import { Router } from 'express';
import { q } from '../db.js';
import { fail, int } from '../util.js';
import { emit } from '../realtime.js';
import { dialogColors } from '../../../web/js/dialog-colors.js';
import { tr } from '../i18n.js';

// Підключається після requireAuth у маршрутах повідомлень.
const r = Router();

export function dialogPreferences(uid) {
  const folders = q.all('SELECT id, name FROM dialog_folders WHERE user_id = ? ORDER BY id', uid);
  const settings = {};
  for (const row of q.all('SELECT * FROM dialog_settings WHERE user_id = ?', uid)) {
    const key = row.group_id ? 'group/' + row.group_id : 'peer/' + row.peer_id;
    settings[key] = { pinned: !!row.pinned, archived: !!row.archived, color: row.color, folder_id: row.folder_id };
  }
  return { folders, settings };
}

export function hasDialog(uid, peer) {
  return !!q.get(`SELECT 1 FROM messages WHERE
    (from_id = ? AND to_id = ? AND del_from = 0) OR (from_id = ? AND to_id = ? AND del_to = 0) LIMIT 1`,
  uid, peer, peer, uid);
}

function checkFolder(uid, id) {
  if (!Number.isSafeInteger(id) || !q.get('SELECT 1 FROM dialog_folders WHERE id = ? AND user_id = ?', id, uid)) {
    fail(404, tr('Папку не знайдено'));
  }
}

function folderName(req, except = 0) {
  const name = typeof req.body?.name === 'string' ? req.body.name.trim().replace(/\s+/g, ' ').normalize() : '';
  if (!name || name.length > 40) fail(400, tr('Введіть назву папки до 40 символів'));
  const key = name.toLowerCase();
  if (q.get('SELECT 1 FROM dialog_folders WHERE user_id = ? AND name_key = ? AND id != ?', req.user.id, key, except)) {
    fail(409, tr('У вас уже є папка з такою назвою'));
  }
  return [name, key];
}

function changed(req, res, id) {
  emit(req.user.id, 'dialogs_changed', {});
  res.json({ ok: true, id });
}

r.post('/dialog-folders', (req, res) => {
  const { id } = q.run('INSERT INTO dialog_folders(user_id, name, name_key) VALUES (?, ?, ?)', req.user.id, ...folderName(req));
  changed(req, res.status(201), id);
});

r.put('/dialog-folders/:id', (req, res) => {
  const id = int(req.params.id);
  checkFolder(req.user.id, id);
  q.run('UPDATE dialog_folders SET name = ?, name_key = ? WHERE id = ?', ...folderName(req, id), id);
  changed(req, res, id);
});

r.delete('/dialog-folders/:id', (req, res) => {
  const id = int(req.params.id);
  checkFolder(req.user.id, id);
  q.run('DELETE FROM dialog_folders WHERE id = ?', id);
  changed(req, res, id);
});

r.patch('/dialogs/:kind/:id', (req, res) => {
  const uid = req.user.id;
  const id = int(req.params.id);
  const group = req.params.kind === 'group';
  const exists = group
    ? q.get("SELECT 1 FROM chat_members WHERE user_id = ? AND chat_id = ? AND state != 'left'", uid, id)
    : req.params.kind === 'peer' && hasDialog(uid, id);
  if (!exists) fail(404, tr('Розмову не знайдено'));

  const b = req.body || {};
  const fields = Object.keys(b);
  if (!fields.length || fields.some((key) => !['color', 'pinned', 'archived', 'folder_id'].includes(key))) fail(400, tr('Невідоме налаштування'));
  for (const key of ['pinned', 'archived']) {
    if (b[key] !== undefined && typeof b[key] !== 'boolean') fail(400, tr('Вкажіть стан розмови'));
  }
  if (b.color != null && (typeof b.color !== 'string' || !Object.hasOwn(dialogColors, b.color))) fail(400, tr('Невідомий колір'));
  if (b.folder_id != null) checkFolder(uid, b.folder_id);

  const column = group ? 'group_id' : 'peer_id';
  const prev = q.get(`SELECT * FROM dialog_settings WHERE user_id = ? AND ${column} = ?`, uid, id);
  const next = { pinned: false, archived: false, color: null, folder_id: null, ...prev, ...b };
  q.run(`INSERT INTO dialog_settings(user_id, ${column}, pinned, archived, color, folder_id)
    VALUES (?, ?, ?, ?, ?, ?) ON CONFLICT(user_id, ${column}) DO UPDATE SET
    pinned = excluded.pinned, archived = excluded.archived, color = excluded.color, folder_id = excluded.folder_id`,
  uid, id, Number(next.pinned), Number(next.archived), next.color, next.folder_id);
  changed(req, res);
});

export default r;
