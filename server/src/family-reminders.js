import { q, tx } from './db.js';
import { now } from './util.js';
import { brief, getUser } from './models.js';
import { emit, pushCounters } from './realtime.js';
import { tr } from './i18n.js';

// В одній транзакції фіксуємо доставку і створюємо сповіщення, включно з автором події.
export function deliverReminders(at = now()) {
  const messages = tx(() => {
    const pending = q.all(`SELECT e.*, f.owner_id FROM family_entries e JOIN families f ON f.id = e.family_id
      WHERE e.notified = 0 AND e.remind_at IS NOT NULL AND e.remind_at <= ? ORDER BY e.remind_at LIMIT 100`, at);
    const out = [];
    for (const e of pending) {
      q.run('UPDATE family_entries SET notified = 1 WHERE id = ?', e.id);
      if (e.starts < at - 60) continue;
      const actor = e.author_id || e.owner_id;
      const recipients = q.all('SELECT user_id FROM family_members WHERE family_id = ? AND active = 1', e.family_id);
      for (const { user_id } of recipients) {
        q.run(`INSERT INTO notifications(user_id,actor_id,type,object_type,object_id,text,created_at)
          VALUES (?,?,'family_reminder','family_event',?,?,?)`, user_id, actor, e.id, e.title, at);
        out.push({ user_id, actor, event: e });
      }
    }
    return out;
  });
  for (const { user_id, actor, event } of messages) {
    emit(user_id, 'notification', { type: 'family_reminder', actor: brief(getUser(actor)),
      object_type: 'family_event', object_id: event.id, family_id: event.family_id, text: event.title });
    pushCounters(user_id);
  }
  return messages.length;
}

export function startFamilyReminders() {
  const tick = () => {
    try { deliverReminders(); }
    catch (e) { console.error(tr('Не вдалося доставити сімейні нагадування'), e.message); }
  };
  tick();
  setInterval(tick, 15000).unref();
}
