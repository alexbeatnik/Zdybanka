// Вузол засновника впорядковує події. Учасник надсилає лише власні дії,
// а імена, склад та номер події визначає вузол засновника.
import { q, tx } from './db.js';
import { now, fail, str } from './util.js';
import { emit, pushCounters } from './realtime.js';
import { events } from './p2p/store.js';
import { isMailId, randomId } from '../../web/js/p2p/core.js';
import { tr } from './i18n.js';

export const GROUP_LIMIT = 32;
const chatById = (id) => q.get('SELECT * FROM chat_groups WHERE id = ?', id);
const memberOf = (id, uid) => q.get('SELECT * FROM chat_members WHERE chat_id = ? AND user_id = ?', id, uid);
const members = (id) => q.all(`SELECT m.*, u.is_remote, trim(u.first_name || ' ' || u.last_name) AS name
  FROM chat_members m JOIN users u ON u.id = m.user_id WHERE chat_id = ? AND state != 'left' ORDER BY m.rowid`, id);

export function access(id, uid, active = false) {
  const member = memberOf(id, uid);
  if (!member || member.state === 'left') fail(404, tr('Групу не знайдено'));
  if (active && member.state !== 'active') fail(403, tr('Спочатку приєднайтеся до групи'));
  return { group: chatById(id), member };
}

function publicMember(m, group) {
  return { token: m.token, name: m.name, owner: m.user_id === group.owner_id };
}

function describe(g, m, full) {
  const active = m.state === 'active';
  const owner = g.owner_id === m.user_id;
  const unread = active ? q.val(`SELECT COUNT(*) FROM chat_lines WHERE chat_id = ? AND version > ?
    AND id > ? AND author != ?`, g.id, m.since_version, m.last_read, m.token) : 0;
  const last = active && q.get(`SELECT name, substr(body,1,120) AS text FROM chat_lines
    WHERE chat_id = ? AND (version > ? OR version IS NULL) ORDER BY id DESC LIMIT 1`, g.id, m.since_version);
  const host = q.val("SELECT trim(first_name || ' ' || last_name) FROM users WHERE id = ?", g.owner_id);
  const result = { id: g.id, title: g.title, state: m.state, owner, host, remote: !!g.replica,
    unread, updated_at: g.updated_at, last: last || null };
  if (full && active) {
    result.members = g.replica ? JSON.parse(g.roster) : members(g.id)
      .filter((a) => owner || a.state === 'active')
      .map((a) => ({ ...publicMember(a, g), state: a.state, user_id: owner ? a.user_id : undefined }));
    result.self = m.token;
  }
  return result;
}

export function listGroups(uid) {
  return q.all(`SELECT g.*, m.user_id, m.token, m.state, m.since_version, m.last_read
    FROM chat_members m JOIN chat_groups g ON g.id = m.chat_id
    WHERE m.user_id = ? AND m.state != 'left' ORDER BY g.updated_at DESC, g.id DESC`, uid)
    .map((r) => describe(r, r, false));
}

export function groupPage(id, uid, before = Number.MAX_SAFE_INTEGER) {
  const { group, member } = access(id, uid);
  const data = describe(group, member, true);
  const rows = member.state === 'active' ? q.all(`SELECT id, name, author, body AS text, created_at, version
    FROM chat_lines WHERE chat_id = ? AND id < ? AND (version > ? OR version IS NULL)
    ORDER BY id DESC LIMIT 51`, id, before, member.since_version) : [];
  // порядок — як у засновника (version), однаковий в усіх учасників; своє, ще не підтверджене засновником, — у кінці.
  // Свій рядок учасник записує одразу, раніше за чужі, тож за id кожен бачив би своє першим
  return { ...data, has_more: rows.length > 50, items: rows.slice(0, 50).sort(lineOrder).map((l) => ({
    id: l.id, name: l.name, text: l.text, created_at: l.created_at, out: l.author === member.token, pending: l.version === null, version: l.version,
  })) };
}

const lineOrder = (a, b) => (a.version === null) - (b.version === null) || (a.version ?? 0) - (b.version ?? 0) || a.id - b.id;

// Запис до черги атомарний разом зі зміною складу або повідомленням.
// У мережу потрапляє тільки підписаний і зашифрований конверт.
function enqueue(g, m, data) {
  const sender = g.replica || g.owner_id;
  const to = g.replica ? g.owner_id : m.user_id;
  q.run('INSERT INTO chat_outbox(chat_id,sender,recipient,device,payload) VALUES (?,?,?,?,?)',
    g.id, sender, to, g.replica ? g.host_dev : m.device,
    JSON.stringify({ group: g.gid, token: m.token, ...data }));
}

function changed(id, { removed = [], author } = {}) {
  for (const m of members(id)) {
    if (m.is_remote) continue;
    const incoming = author && m.state === 'active' && m.token !== author;
    emit(m.user_id, 'group_changed', incoming ? { id, incoming: true } : { id });
    pushCounters(m.user_id);
  }
  for (const uid of removed) {
    emit(uid, 'group_changed', { id, removed: true });
    pushCounters(uid);
  }
  events.emit('group_outbox');
}

function publish(g, line) {
  const all = members(g.id).filter((m) => m.state === 'active');
  const roster = all.map((m) => publicMember(m, g));
  for (const m of all) {
    if (m.is_remote) enqueue(g, m, { kind: 'update', version: g.version, roster, line });
  }
}

function advance(g) {
  g.version++;
  q.run('UPDATE chat_groups SET version = ?, updated_at = ? WHERE id = ?', g.version, now(), g.id);
}

function addInvites(g, ids) {
  if (!Array.isArray(ids) || !ids.length || ids.some((id) => !Number.isSafeInteger(id))) fail(400, tr('Оберіть друзів'));
  const friends = [...new Set(ids)];
  if (members(g.id).length + friends.length > GROUP_LIMIT) fail(400, tr('У групі може бути до 32 людей'));
  for (const uid of friends) {
    const friend = q.get(`SELECT u.* FROM friends f JOIN users u ON u.id = f.friend_id
      WHERE f.user_id = ? AND u.id = ? AND u.is_bot = 0`, g.owner_id, uid);
    if (!friend || uid === g.owner_id) fail(403, tr('Запрошувати можна лише своїх друзів'));
    const old = memberOf(g.id, uid);
    if (old && old.state !== 'left') fail(409, tr('Ця людина вже у групі або має запрошення'));
    const token = randomId();
    q.run(`INSERT INTO chat_members(chat_id,user_id,token,state) VALUES (?,?,?,'invited')
      ON CONFLICT(chat_id,user_id) DO UPDATE SET token = excluded.token, state = 'invited', device = NULL`, g.id, uid, token);
    if (friend.is_remote) enqueue(g, memberOf(g.id, uid), { kind: 'invite', title: g.title, version: g.version });
  }
}

export function createGroup(uid, title, ids) {
  const name = str(title, 80);
  if (!name) fail(400, tr('Вкажіть назву групи'));
  const id = tx(() => {
    const { id } = q.run('INSERT INTO chat_groups(gid,owner_id,title,updated_at,version) VALUES (?,?,?,?,1)', randomId(), uid, name, now());
    q.run("INSERT INTO chat_members(chat_id,user_id,token,state) VALUES (?,?,?,'active')", id, uid, randomId());
    addInvites(chatById(id), ids);
    return id;
  });
  changed(id);
  return id;
}

export function invite(id, uid, ids) {
  const { group } = access(id, uid, true);
  if (group.owner_id !== uid) fail(403, tr('Запрошувати може лише засновник'));
  tx(() => { advance(group); addInvites(group, ids); });
  changed(id);
}

function join(g, m, device) {
  if (g.replica) {
    q.run("UPDATE chat_members SET state = 'joining' WHERE chat_id = ?", g.id);
    enqueue(g, m, { kind: 'join' });
  } else {
    advance(g);
    q.run("UPDATE chat_members SET state = 'active', since_version = ?, device = ? WHERE chat_id = ? AND user_id = ?",
      g.version, device || null, g.id, m.user_id);
    publish(g);
  }
}

function remove(g, m, byOwner) {
  q.run("UPDATE chat_members SET state = 'left' WHERE chat_id = ? AND user_id = ?", g.id, m.user_id);
  if (g.replica) {
    q.run('DELETE FROM chat_lines WHERE chat_id = ?', g.id);
    q.run('DELETE FROM chat_outbox WHERE chat_id = ?', g.id);
    if (!byOwner) enqueue(g, m, { kind: 'leave' });
  } else {
    advance(g);
    q.run('DELETE FROM chat_outbox WHERE chat_id = ? AND recipient = ?', g.id, m.user_id);
    if (byOwner && q.val('SELECT is_remote FROM users WHERE id = ?', m.user_id)) {
      enqueue(g, m, { kind: 'removed', version: g.version });
    }
    publish(g);
  }
}

export function membership(id, uid, action, token) {
  const { group: g, member: m } = access(id, uid);
  let target = m;
  if (action === 'remove') {
    if (uid !== g.owner_id) fail(403, tr('Вилучати може лише засновник'));
    target = members(id).find((a) => a.token === token);
    if (!target) fail(404, tr('Учасника не знайдено'));
  }
  if (target.user_id === g.owner_id) fail(400, tr('Засновник не може залишити групу'));
  if (action === 'join' && m.state !== 'invited') fail(409, tr('Запрошення вже використано'));
  tx(() => {
    if (action === 'join') join(g, m);
    else remove(g, target, action === 'remove');
  });
  changed(id, { removed: action !== 'join' && !target.is_remote ? [target.user_id] : [] });
}

export function closeGroup(id, uid) {
  const { group: g } = access(id, uid, true);
  if (uid !== g.owner_id) fail(403, tr('Закрити групу може лише засновник'));
  const all = members(id);
  tx(() => {
    advance(g);
    q.run('DELETE FROM chat_outbox WHERE chat_id = ?', id);
    for (const m of all) {
      if (m.is_remote) enqueue(g, m, { kind: 'removed', version: g.version });
    }
    q.run("UPDATE chat_members SET state = 'left' WHERE chat_id = ?", id);
    q.run('DELETE FROM chat_lines WHERE chat_id = ?', id);
  });
  changed(id, { removed: all.filter((m) => !m.is_remote).map((m) => m.user_id) });
}

function insertLine(g, line, version) {
  return q.run(`INSERT INTO chat_lines(chat_id,author,name,nonce,body,created_at,version) VALUES (?,?,?,?,?,?,?)
    ON CONFLICT(chat_id,author,nonce) DO UPDATE SET version = excluded.version, created_at = excluded.created_at
    WHERE chat_lines.version IS NULL`, g.id, line.author, line.name, line.nonce, line.text, line.at, version).changes;
}

function write(g, m, text, nonce) {
  const name = q.val("SELECT trim(first_name || ' ' || last_name) FROM users WHERE id = ?", m.user_id);
  const line = { text, author: m.token, name, at: now(), nonce };
  if (g.replica) {
    insertLine(g, line, null);
    q.run('UPDATE chat_groups SET updated_at = ? WHERE id = ?', now(), g.id);
    enqueue(g, m, { kind: 'send', nonce, text });
  } else {
    advance(g);
    insertLine(g, line, g.version);
    publish(g, line);
  }
}

export function sendGroup(id, uid, body) {
  const { group, member } = access(id, uid, true);
  const text = str(body, 4000);
  if (!text) fail(400, tr('Напишіть повідомлення'));
  tx(() => write(group, member, text, randomId()));
  changed(id, { author: member.token });
}

export function readGroup(id, uid, through) {
  access(id, uid, true);
  const max = q.val('SELECT MAX(id) FROM chat_lines WHERE chat_id = ? AND id <= ?', id, through);
  if (max && q.run('UPDATE chat_members SET last_read = ? WHERE chat_id = ? AND user_id = ? AND last_read < ?', max, id, uid, max).changes) {
    pushCounters(uid);
    emit(uid, 'group_read', { id });
  }
}

// Викликається лише після перевірки підпису, дружби та розшифрування.
// Прив’язуємо дії до підтверджених особи й пристрою, а не до полів у тексті.
export function receiveGroup(uid, sender, dev, d) {
  if (!d || !isMailId(d.group) || !isMailId(d.token)) return;
  if (['join', 'leave', 'send'].includes(d.kind)) {
    const g = q.get('SELECT * FROM chat_groups WHERE gid = ? AND owner_id = ? AND replica = 0', d.group, uid);
    const m = g && memberOf(g.id, sender.id);
    if (!m || m.token !== d.token || m.state === 'left' || (m.device && m.device !== dev)) return;
    if (d.kind === 'join' && m.state === 'invited') tx(() => join(g, m, dev));
    else if (d.kind === 'leave') tx(() => remove(g, m, false));
    else if (d.kind === 'send' && m.state === 'active' && isMailId(d.nonce) && typeof d.text === 'string' && d.text.trim()) {
      if (q.get('SELECT 1 FROM chat_lines WHERE chat_id = ? AND author = ? AND nonce = ?', g.id, m.token, d.nonce)) return;
      tx(() => write(g, m, str(d.text, 4000), d.nonce));
    } else return;
    changed(g.id, { author: d.kind === 'send' ? m.token : undefined });
    return;
  }

  if (!Number.isSafeInteger(d.version) || d.version < 1) return;
  const g = q.get('SELECT * FROM chat_groups WHERE gid = ? AND owner_id = ? AND replica = ?', d.group, sender.id, uid);
  if (g && g.host_dev !== dev) return;
  if (d.kind === 'invite' || d.kind === 'removed') {
    if (g && d.version <= g.version) return;
    const invited = d.kind === 'invite';
    if (invited && (typeof d.title !== 'string' || !d.title.trim())) return;
    const id = tx(() => {
      const id = g?.id || q.run(`INSERT INTO chat_groups(gid,owner_id,replica,host_dev,title,updated_at)
        VALUES (?,?,?,?,'',?)`, d.group, sender.id, uid, dev, now()).id;
      q.run("UPDATE chat_groups SET version = ?, title = ?, updated_at = ?, roster = '[]' WHERE id = ?",
        d.version, invited ? str(d.title, 80) : '', now(), id);
      q.run('DELETE FROM chat_lines WHERE chat_id = ?', id);
      q.run('DELETE FROM chat_outbox WHERE chat_id = ?', id);
      q.run(`INSERT OR REPLACE INTO chat_members(chat_id,user_id,token,state,since_version)
        VALUES (?,?,?,?,?)`, id, uid, d.token, invited ? 'invited' : 'left', d.version);
      return id;
    });
    changed(id, { removed: invited ? [] : [uid] });
    return;
  }
  if (!g || d.kind !== 'update') return;
  const m = memberOf(g.id, uid);
  if (!m || !['joining', 'active'].includes(m.state) || m.token !== d.token || d.version <= m.since_version) return;
  if (!Array.isArray(d.roster) || d.roster.length > GROUP_LIMIT ||
      !d.roster.every((p) => p && isMailId(p.token) && typeof p.name === 'string') ||
      !d.roster.some((p) => p.token === d.token)) return;
  const roster = d.roster.map((p) => ({ token: p.token, name: str(p.name, 101), owner: p.owner === true, state: 'active' }));
  const author = d.line && roster.find((p) => p.token === d.line.author);
  if (d.line && (!author || !isMailId(d.line.nonce) || typeof d.line.text !== 'string' ||
      !Number.isSafeInteger(d.line.at) || d.line.at <= 0 ||
      q.get('SELECT 1 FROM chat_lines WHERE chat_id = ? AND version = ?', g.id, d.version))) return;
  if (!d.line && d.version <= g.version) return;
  const written = tx(() => {
    if (d.version > g.version) {
      q.run('UPDATE chat_groups SET version = ?, roster = ?, updated_at = ? WHERE id = ?', d.version, JSON.stringify(roster), now(), g.id);
      q.run("UPDATE chat_members SET state = 'active' WHERE chat_id = ?", g.id);
    }
    if (d.line) return insertLine(g, { author: author.token, name: author.name, nonce: d.line.nonce,
      text: str(d.line.text, 4000), at: Math.min(d.line.at, now()) }, d.version);
  });
  changed(g.id, { author: written ? author.token : undefined });
}
