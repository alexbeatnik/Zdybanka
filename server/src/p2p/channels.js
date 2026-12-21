// Telegram-канали й підписки на них однакові на всіх пристроях людини (ноутбук, телефон).
//
// Вони йдуть не журналом (його читають друзі), а листами sync лише для своїх пристроїв (mail.js):
// { k: 'tg', u, added, sub, t }, де u — канал, added — він у списку, sub — людина підписана (його новини в стрічці),
// t — коли це стало так (мс). На кожен канал перемагає пізніший стан, тож пристрої сходяться, хоч би в якому
// порядку дійшли листи. Додає й прибирає канали на пристрої лише його адміністратор (на своєму пристрої — сама людина),
// а підписку отримує будь-хто.
import crypto from 'node:crypto';
import { q, getSetting, setSetting } from '../db.js';
import { config } from '../config.js';
import { emit } from '../realtime.js';
import { normalizeUsername, importChannel, removeChannel } from '../telegram.js';
import { events, localMe, siblingsOf } from './store.js';
import { syncOwn } from './mail.js';
import { tr } from '../i18n.js';

const SKEW = 24 * 3600 * 1000; // стан «з майбутнього» (збитий годинник на іншому пристрої) — не далі ніж на добу
const RECHECK = 10 * 60 * 1000; // як часто звіряти список каналів із тим, що вже казали своїм пристроям
const log = (e) => console.error(tr('P2P: канали Telegram для своїх пристроїв:'), e.message);

function store(userId, username, added, sub, t) {
  q.run(`INSERT INTO p2p_tg(user_id, username, added, sub, t) VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(user_id, username) DO UPDATE SET added = excluded.added, sub = excluded.sub, t = excluded.t`,
  userId, username, added ? 1 : 0, sub ? 1 : 0, t);
}

function setSub(userId, communityId, on) {
  if (on) {
    q.run("INSERT OR IGNORE INTO community_members(community_id, user_id, role, created_at) VALUES (?, ?, 'member', ?)",
      communityId, userId, Math.floor(Date.now() / 1000));
  } else {
    q.run("DELETE FROM community_members WHERE community_id = ? AND user_id = ? AND role = 'member'", communityId, userId);
  }
}

/** Людина цього пристрою додала чи прибрала канал, підписалася чи відписалася: запам’ятати й сказати своїм пристроям. */
export function noteChannel(userId, username, { added, sub }) {
  if (!config.p2p || !username) return;
  // строго пізніше за все, що вже відомо про цей канал: інакше власна зміна могла б програти старішій
  const t = Math.max(Date.now(), (q.val('SELECT t FROM p2p_tg WHERE user_id = ? AND username = ?', userId, username) || 0) + 1);
  store(userId, username, added, added && sub, t);
  syncOwn(userId, [{ k: 'tg', u: username, added: !!added, sub: !!(added && sub), t }]).catch(log);
}

/**
 * Усе про канали людини на цьому пристрої — по одному стану на канал: що в списку (і чи підписана), а що вона прибрала.
 * Її власне рішення (p2p_tg) важить більше за список пристрою: канал, який вона прибрала, а на спільному вузлі його
 * ще читає хтось інший, для неї прибраний.
 */
export function stateOf(userId) {
  const mine = new Map(q.all('SELECT username, added, sub, t FROM p2p_tg WHERE user_id = ?', userId).map((g) => [g.username.toLowerCase(), g]));
  const items = [];
  for (const c of q.all(
    `SELECT c.username, c.added_at, c.community_id,
       EXISTS(SELECT 1 FROM community_members m WHERE m.community_id = c.community_id AND m.user_id = ? AND m.role = 'member') AS member
     FROM tg_channels c`, userId,
  )) {
    const g = mine.get(c.username.toLowerCase());
    mine.delete(c.username.toLowerCase());
    if (g && !g.added) items.push({ k: 'tg', u: c.username, added: false, sub: false, t: g.t });
    else items.push({ k: 'tg', u: c.username, added: true, sub: c.community_id ? !!c.member : !!g?.sub, t: g?.t || c.added_at * 1000 });
  }
  // канали, яких на цьому пристрої немає (людина тут не адміністратор чи канал прибрали): її останнє рішення як є
  for (const g of mine.values()) items.push({ k: 'tg', u: g.username, added: !!g.added, sub: !!(g.added && g.sub), t: g.t });
  return items.sort((a, b) => (a.u.toLowerCase() < b.u.toLowerCase() ? -1 : 1));
}

/** Відбиток стану: чи змінився список каналів відтоді, як його востаннє надсилали. */
const digest = (items) => crypto.createHash('sha256').update(JSON.stringify(items)).digest('base64url').slice(0, 22);

/**
 * Своїм пристроям — увесь стан, якщо він не такий, як той, що ми їм востаннє надсилали: щойно приєднаному пристрою,
 * після оновлення, і коли канали змінилися повз адмінку (скажімо, їх дописали в базу) — інакше ті не дійшли б.
 * Для кожного свого пристрою пам’ятаємо відбиток надісланого (давніше — лише список пристроїв: тоді шлемо ще раз).
 * ask — ще й попросити їхній: пристрій зі старою версією міг забрати наш лист, не зрозумівши його, а тепер оновився.
 */
function catchUp(userId, ask = false) {
  const me = localMe(userId);
  if (!me) return;
  const devs = siblingsOf(me.id.pub, me.dev.pub).map((c) => c.dev);
  if (!devs.length) return;
  const key = `p2p_tg_told:${userId}`;
  let told = {};
  try {
    const was = JSON.parse(getSetting(key, '{}'));
    if (was && typeof was === 'object' && !Array.isArray(was)) told = was;
  } catch {}
  const items = stateOf(userId);
  const sum = digest(items);
  if (devs.every((d) => told[d] === sum)) return;
  if (ask) items.push({ k: 'tg?' });
  if (!items.length) return;
  // «сказали» — лише коли лист справді записано: не вдалося — наступна перевірка спробує знову
  return syncOwn(userId, items).then(() => {
    setSetting(key, JSON.stringify(Object.fromEntries(devs.map((d) => [d, sum]))));
  }, log);
}

/** «Синхронізувати пристрої»: розказати своїм пристроям про канали наново (і спитати про їхні), хоч би що вже казали. */
export function resendChannels(userId) {
  setSetting(`p2p_tg_told:${userId}`, '{}');
  return catchUp(userId, true) || Promise.resolve();
}

const catchUpAll = (ask = false) => {
  for (const { user_id: userId } of q.all('SELECT user_id FROM p2p_local')) {
    try {
      catchUp(userId, ask);
    } catch (e) {
      log(e);
    }
  }
};

/** Стан каналу з іншого свого пристрою. Повертає, чи щось змінилося. */
function apply(userId, it) {
  const username = normalizeUsername(typeof it.u === 'string' ? it.u : '');
  const t = Math.round(Number(it.t));
  if (!username || !Number.isFinite(t) || t <= 0 || t > Date.now() + SKEW) return false;
  const was = q.val('SELECT t FROM p2p_tg WHERE user_id = ? AND username = ?', userId, username);
  if (was && was >= t) return false;
  const added = !!it.added;
  const sub = added && !!it.sub;
  store(userId, username, added, sub, t);
  const admin = !!q.val('SELECT is_admin FROM users WHERE id = ?', userId);
  const ch = q.get('SELECT * FROM tg_channels WHERE username = ?', username);
  if (!ch) {
    if (!added || !admin) return false;
    q.run('INSERT INTO tg_channels(username, added_at) VALUES (?, ?)', username, Math.floor(Date.now() / 1000));
    // підписку додасть telegram.js, щойно з’явиться спільнота каналу (після першого завантаження)
    if (config.telegram) importChannel(username).catch(() => {});
    return true;
  }
  if (ch.community_id) setSub(userId, ch.community_id, sub);
  // прибрати сам канал — якщо на цьому пристрої його більше ніхто не читає
  if (!added && admin && !(ch.community_id && q.get("SELECT 1 FROM community_members WHERE community_id = ? AND role = 'member'", ch.community_id))) {
    removeChannel(ch.username);
  }
  return true;
}

events.on('own_tg', ({ userId, items }) => {
  let changed = false;
  for (const it of items) {
    if (it.k !== 'tg') continue;
    try {
      changed = apply(userId, it) || changed;
    } catch (e) {
      log(e);
    }
  }
  // з першим каналом у меню відкритого застосунку з’являються «Новини»
  if (changed) emit(userId, 'server_info_stale');
  // інший свій пристрій щойно оновився й питає, які канали тут
  if (items.some((it) => it.k === 'tg?')) {
    try {
      const state = stateOf(userId);
      if (state.length) syncOwn(userId, state).catch(log);
    } catch (e) {
      log(e);
    }
  }
});

// новий свій пристрій — розказати йому про канали; після запуску — тим своїм, кому ще не казали
events.on('sibling', ({ userId }) => {
  try {
    catchUp(userId);
  } catch (e) {
    log(e);
  }
});
events.on('ready', () => {
  catchUpAll(true);
  setInterval(catchUpAll, RECHECK).unref();
});
