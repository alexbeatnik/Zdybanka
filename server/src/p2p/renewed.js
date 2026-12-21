// Друг очистив пристрій (чи поставив Здибанку заново) і зареєструвався знову: для нас це нова людина
// з новими ключами, а старий профіль лишається в друзях — з тим самим ім’ям, без «онлайн», і повідомлення
// на нього вже не дійдуть. Тут ми впізнаємо такі пари й пропонуємо прибрати старий профіль.
import { q, getSetting, setSetting } from '../db.js';
import { brief, isOnline, notify } from '../models.js';

const norm = (s) => String(s || '').toLocaleLowerCase('uk').replace(/[ʼ’`]/g, "'").replace(/\s+/g, ' ').trim();
const nameKey = (u) => `${norm(u.first_name)}\n${norm(u.last_name)}`;
const keepKey = (me, oldId, newId) => `renew_keep:${me}:${oldId}:${newId}`;
const toldKey = (me, oldId, newId) => `renew_told:${me}:${oldId}:${newId}`;

/** Пари { old, renewed } серед друзів людини me з інших пристроїв: те саме ім’я й прізвище, новий профіль
 * з’явився на цьому пристрої пізніше, а старий відтоді жодного разу не був поруч. Двох різних людей з
 * однаковим ім’ям це майже не зачіпає: той, хто справді є, щоразу з’являється поруч, — а якщо ні,
 * людина відповідає «Це різні люди», і пару більше не пропонуємо. */
export function renewedFriends(me) {
  const rows = q.all('SELECT u.* FROM friends f JOIN users u ON u.id = f.friend_id WHERE f.user_id = ? AND u.is_remote = 1', me);
  const groups = new Map();
  for (const u of rows) groups.set(nameKey(u), [...(groups.get(nameKey(u)) || []), u]);
  const out = [];
  for (const list of groups.values()) {
    if (list.length < 2) continue;
    const renewed = list.reduce((a, b) => (b.created_at > a.created_at || (b.created_at === a.created_at && b.id > a.id) ? b : a));
    for (const old of list) {
      if (old === renewed || old.last_seen > renewed.created_at || isOnline(old)) continue;
      if (getSetting(keepKey(me, old.id, renewed.id))) continue;
      out.push({ old, renewed });
    }
  }
  return out.sort((a, b) => b.renewed.created_at - a.renewed.created_at || b.old.id - a.old.id);
}

/** Для відповіді API: хто старий, хто новий і відколи новий з’явився. */
export const renewedItem = ({ old, renewed }) => ({
  old: { ...brief(old), last_seen: old.last_seen },
  renewed: { ...brief(renewed), since: renewed.created_at },
});

/** Новий профіль, яким схоже замінили профіль oldId (для розмови й сторінки старого). */
export function renewedOf(me, oldId) {
  return renewedFriends(me).find((x) => x.old.id === oldId)?.renewed || null;
}

/** «Це різні люди»: пару більше не пропонуємо. */
export function keepBoth(me, oldId, newId) {
  setSetting(keepKey(me, oldId, newId), '1');
}

/** Сповістити про нові такі пари — один раз на пару. Кличемо, щойно з’явився новий друг з іншого пристрою,
 * і час від часу: старий профіль міг ще кілька хвилин рахуватися «поруч». */
export function noticeRenewed(me) {
  for (const { old, renewed } of renewedFriends(me)) {
    if (getSetting(toldKey(me, old.id, renewed.id))) continue;
    setSetting(toldKey(me, old.id, renewed.id), '1');
    notify(me, renewed.id, 'friend_renewed', 'user', old.id);
  }
}

/** Те саме для всіх людей цього пристрою. */
export function noticeRenewedAll() {
  for (const { id } of q.all('SELECT id FROM users WHERE is_remote = 0 AND is_bot = 0')) noticeRenewed(id);
}
