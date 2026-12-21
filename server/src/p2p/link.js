// Свій новий пристрій: приєднати його до особи, яка вже живе на іншому пристрої людини (див. docs/P2P.md, «Свої пристрої»).
//
// Новий пристрій (поки з тимчасовою особою — вузол створює її кожній людині сам) просить старий: «я теж твій».
// Обидва показують однаковий шестизначний код; людина підтверджує на старому, і той віддає ключ особи,
// зашифрований для ключа box нового. Новий пристрій бере цю особу, новий ключ пристрою й власний журнал.
// Далі журнали обох — журнали однієї людини: дописи, друзі, відео й музика збігаються на обох,
// а повідомлення пристрої пересилають одне одному самі (mail.js, «Свої пристрої»).
import { q, tx } from '../db.js';
import { config } from '../config.js';
import { now, fail } from '../util.js';
import { emit } from '../realtime.js';
import {
  linkCommit, linkCode, sealMessage, openMessage, checkMail, newKeys, newBoxKeys, makeCert, sign, verify, randomHex, isPub,
} from '../../../web/js/p2p/core.js';
import {
  localMe, localByPub, identity, record, userByP2p, nodeId, isRemoved, LIVE,
} from './store.js';
import { republish } from './share.js';
import {
  call, peerOf, findPeer, probe, pokePeer, syncPeer, listenPort, listPeers,
} from './net.js';
import { tr } from '../i18n.js';

/** Скільки живе заявка (с): код показано людині — на підтвердження в неї кілька хвилин. */
export const LINK_TTL = 10 * 60;
const POLL = 1500;
const MAX_WAITING = 5;

const fresh = (row) => row && now() - row.created_at <= LINK_TTL;
const log = (e) => console.error(tr('P2P: прив’язка пристрою:'), e.message);

/* ---------- Старий пристрій: запити від нового ---------- */

/** Крок 1: новий пристрій надсилає хеш свого числа — відповідаємо своїм. who — перевірений підпис запиту. */
export function linkAsk(who, b, base) {
  const target = isPub(b.to) && localByPub(b.to);
  if (!target) fail(404, tr('Такої людини на цьому вузлі немає'));
  if (who.id === target.id.pub) fail(400, tr('Цей пристрій уже ваш'));
  if (!isPub(who.cert.box)) fail(400, tr('У пристрою немає ключа для пошти'));
  if (typeof b.commit !== 'string' || b.commit.length !== 43) fail(400, tr('Немає commit'));
  const n = randomHex();
  tx(() => {
    cleanupLinks();
    const waiting = q.val('SELECT COUNT(*) FROM p2p_links WHERE user_id = ? AND incoming = 1 AND dev != ?', target.userId, who.dev);
    if (waiting >= MAX_WAITING) fail(429, tr('Забагато заявок — спробуйте за кілька хвилин'));
    q.run(`INSERT INTO p2p_links(user_id, incoming, person, dev, cert, commit_hash, n_old, node, base, created_at) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(user_id, incoming, dev) DO UPDATE SET cert = excluded.cert, commit_hash = excluded.commit_hash, n_new = '', n_old = excluded.n_old,
        code = '', node = excluded.node, base = excluded.base, state = 'wait', secret = '', created_at = excluded.created_at`,
    target.userId, target.id.pub, who.dev, JSON.stringify(who.cert), b.commit, n, String(b.node || '').slice(0, 32), base || '', now());
  });
  return { n };
}

function incoming(who, b) {
  const target = isPub(b.to) && localByPub(b.to);
  const row = target && q.get('SELECT * FROM p2p_links WHERE user_id = ? AND incoming = 1 AND dev = ?', target.userId, who.dev);
  if (!fresh(row)) fail(404, tr('Прив’язку не почато або вона минула — почніть ще раз'));
  return { target, row };
}

/** Крок 2: новий пристрій відкриває число — у нас заявка з кодом; людина побачить її в «Поруч». */
export async function linkReveal(who, b) {
  const { target, row } = incoming(who, b);
  if (row.state !== 'wait' || row.code) fail(409, tr('Код уже показано — почніть прив’язку ще раз'));
  if (typeof b.n !== 'string' || b.n.length > 64 || (await linkCommit(b.n)) !== row.commit_hash) fail(400, tr('Число не збігається з commit'));
  const code = await linkCode(target.id.pub, who.cert, b.n, row.n_old);
  q.run('UPDATE p2p_links SET n_new = ?, code = ? WHERE id = ?', b.n, code, row.id);
  // застосунок, хай де людина в ньому, відкриє вікно з кодом і «Так, це мій» (web/js/linkmodal.js)
  emit(target.userId, 'link_request', { id: row.id, name: who.cert.name || tr('Новий пристрій'), code });
  emit(target.userId, 'p2p', {});
  return { code };
}

/** Крок 3: новий пристрій питає, чи його підтвердили. Якщо так — забирає ключ особи (запечатаний лише для нього). */
export function linkClaim(who, b) {
  const { target, row } = incoming(who, b);
  if (row.state === 'ok' || row.state === 'done') {
    if (row.state === 'ok') {
      q.run("UPDATE p2p_links SET state = 'done' WHERE id = ?", row.id);
      emit(target.userId, 'p2p', {});
    }
    return { state: 'ok', env: JSON.parse(row.secret) };
  }
  return { state: row.state };
}

/* ---------- Старий пристрій: людина відповідає ---------- */

/** «Так, це мій пристрій»: запечатати ключ особи для ключа box того пристрою. */
export async function approveLink(userId, id) {
  const row = q.get('SELECT * FROM p2p_links WHERE id = ? AND user_id = ? AND incoming = 1', id, userId);
  if (!fresh(row) || row.state !== 'wait' || !row.code) fail(404, tr('Заявки вже немає — почніть прив’язку на новому пристрої ще раз'));
  const me = await identity(userId);
  if (me.id.pub !== row.person) fail(409, tr('Заявка була до іншої особи'));
  const cert = JSON.parse(row.cert);
  const env = await sealMessage(me, { to: cert.id, devices: [cert], k: 'link', content: { t: 'ft-link', id: me.id, code: row.code } });
  q.run("UPDATE p2p_links SET state = 'ok', secret = ? WHERE id = ?", JSON.stringify(env), row.id);
  emit(userId, 'p2p', {});
  return { ok: true };
}

export function declineLink(userId, id) {
  q.run("UPDATE p2p_links SET state = 'no', secret = '' WHERE id = ? AND user_id = ? AND incoming = 1 AND state = 'wait'", id, userId);
  emit(userId, 'p2p', {});
}

/* ---------- Новий пристрій ---------- */

/** Чи може людина цього вузла взяти особу person з іншого пристрою: лише профіль без друзів (новий). */
function canAdopt(userId, person) {
  if (q.get('SELECT 1 FROM friends WHERE user_id = ?', userId) || q.get('SELECT 1 FROM friend_requests WHERE from_id = ? OR to_id = ?', userId, userId)) {
    fail(409, tr('Приєднати можна лише новий профіль, у якого ще немає друзів'));
  }
  const there = userByP2p(person);
  if (there && there.id !== userId) fail(409, tr('Ця людина вже є на цьому вузлі (наприклад, як друг когось іншого) — приєднати її сюди не вийде'));
}

/** Людина цього (нового) пристрою: «я — та сама людина, що й person на пристрої поруч». Повертає код. */
export async function startLink(user, person) {
  if (!isPub(person)) fail(400, tr('Кого саме?'));
  if (person === user.p2p_id) fail(400, tr('Цей пристрій уже ваш'));
  canAdopt(user.id, person);
  const peer = peerOf(person);
  if (!peer) fail(409, tr('Приєднати пристрій можна, коли інший ваш пристрій поруч — у тій самій мережі'));
  const me = await identity(user.id);
  const n = randomHex();
  const r1 = await call(peer, me, '/p2p/link', { to: person, commit: await linkCommit(n), node: nodeId(), port: listenPort() });
  if (!r1 || typeof r1.n !== 'string' || r1.n.length > 64) fail(502, tr('Інший пристрій відповів незрозуміло'));
  const r2 = await call(peer, me, '/p2p/link/reveal', { to: person, n });
  const code = await linkCode(person, me.cert, n, r1.n);
  if (r2?.code !== code) fail(502, tr('Коди не збіглися — спробуйте ще раз'));
  tx(() => {
    q.run('DELETE FROM p2p_links WHERE user_id = ? AND incoming = 0', user.id);
    q.run(`INSERT INTO p2p_links(user_id, incoming, person, dev, cert, n_new, n_old, code, node, base, created_at)
      VALUES (?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, user.id, person, me.dev.pub, JSON.stringify(me.cert), n, r1.n, code, peer.node, peer.base, now());
  });
  watch(user.id);
  return { code };
}

export function cancelLink(userId) {
  q.run('DELETE FROM p2p_links WHERE user_id = ? AND incoming = 0', userId);
}

/** Вихідна прив’язка людини цього вузла (для «Поруч»). */
export function outgoing(userId) {
  const row = q.get('SELECT * FROM p2p_links WHERE user_id = ? AND incoming = 0', userId);
  if (!row || (row.state === 'wait' && !fresh(row))) return null;
  const person = listPeers().flatMap((p) => p.people).find((x) => x.id === row.person);
  return { person: row.person, name: person ? `${person.first_name} ${person.last_name}`.trim() : '', code: row.code, state: row.state };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const watching = new Set();

/** Поки заявка жива, питаємо старий пристрій, чи її підтвердили. */
function watch(userId) {
  if (watching.has(userId)) return;
  watching.add(userId);
  (async () => {
    for (;;) {
      const row = q.get("SELECT * FROM p2p_links WHERE user_id = ? AND incoming = 0 AND state = 'wait'", userId);
      if (!fresh(row)) break;
      try {
        if (await claim(row)) break;
      } catch (e) {
        if (e.adopt) {
          q.run("UPDATE p2p_links SET state = 'failed' WHERE id = ?", row.id);
          emit(userId, 'p2p', {});
          log(e);
          break;
        }
        // сусід міг на мить зникнути — спитаємо ще
      }
      await sleep(POLL);
    }
  })().catch(log).finally(() => watching.delete(userId));
}

async function claim(row) {
  const peer = findPeer(row.node) || (row.base ? await probe(row.base, 'incoming') : null);
  if (!peer || peer.self) return false;
  const me = localMe(row.user_id);
  const r = await call(peer, me, '/p2p/link/claim', { to: row.person });
  if (r?.state === 'no') {
    q.run("UPDATE p2p_links SET state = 'no' WHERE id = ?", row.id);
    emit(row.user_id, 'p2p', {});
    return true;
  }
  if (r?.state !== 'ok') return false;
  try {
    await adopt(row, r.env);
  } catch (e) {
    e.adopt = true;
    throw e;
  }
  emit(row.user_id, 'p2p', {});
  // одразу забираємо все з того пристрою, а він — наш новий журнал
  syncPeer(peer).catch(() => {});
  pokePeer(peer);
  return true;
}

/** Взяти особу з листа env (k = 'link'): новий ключ пристрою, свій журнал; тимчасова особа — геть. */
async function adopt(row, env) {
  const old = localMe(row.user_id);
  const bad = () => new Error(tr('ключ особи не той'));
  if (!old || old.dev.pub !== row.dev || !(await checkMail(env)) || env.k !== 'link' || env.from !== row.person || env.to !== old.id.pub) throw bad();
  const c = await openMessage(env, old.dev.pub, old.box.key);
  const id = c?.id;
  if (c?.t !== 'ft-link' || c.code !== row.code || id?.pub !== row.person || typeof id.key !== 'string') throw bad();
  if (!(await verify(id.pub, 'ft-link-check', await sign(id.key, 'ft-link-check').catch(() => '')))) throw bad();
  canAdopt(row.user_id, row.person);
  const dev = await newKeys();
  const box = await newBoxKeys();
  const cert = await makeCert(id, dev.pub, config.deviceName, box.pub);
  const mine = `${old.dev.pub}:`;
  tx(() => {
    // тимчасову особу ще ніхто не читав (друзів у неї не було) — її журнал більше не потрібен
    q.run('DELETE FROM p2p_entries WHERE dev IN (SELECT dev FROM p2p_journals WHERE id = ?)', old.id.pub);
    q.run('DELETE FROM p2p_journals WHERE id = ?', old.id.pub);
    q.run('DELETE FROM p2p_friends WHERE id = ? OR friend = ?', old.id.pub, old.id.pub);
    q.run('DELETE FROM p2p_people WHERE id = ?', old.id.pub);
    q.run('DELETE FROM p2p_mail WHERE from_id = ? OR to_id = ?', old.id.pub, old.id.pub);
    q.run('UPDATE p2p_local SET id_pub = ?, id_key = ?, dev_pub = ?, dev_key = ?, box_pub = ?, box_key = ?, cert = ? WHERE user_id = ?',
      id.pub, id.key, dev.pub, dev.key, box.pub, box.key, JSON.stringify(cert), row.user_id);
    q.run('INSERT INTO p2p_journals(dev, id, cert) VALUES (?, ?, ?)', dev.pub, id.pub, JSON.stringify(cert));
    q.run('UPDATE users SET p2p_id = ? WHERE id = ?', id.pub, row.user_id);
    // профіль і аватарка — з пристрою, де особа жила досі (тутешні з реєстрації старші за будь-який її запис)
    q.run('INSERT INTO p2p_people(id) VALUES (?) ON CONFLICT(id) DO UPDATE SET profile_t = 0, avatar_t = 0', id.pub);
    // своє, що вже було на цьому пристрої, піде в новий журнал заново
    for (const t of ['posts', 'photos', 'comments', 'videos', 'audios', 'user_audios']) q.run(`UPDATE ${t} SET gid = NULL WHERE substr(gid, 1, 44) = ?`, mine);
    q.run('UPDATE videos SET p2p_file = NULL WHERE gid IS NULL');
    q.run('UPDATE audios SET p2p_file = NULL WHERE gid IS NULL');
    q.run("UPDATE p2p_links SET state = 'done' WHERE id = ?", row.id);
  });
  // перший запис нового журналу: друзі дізнаються про пристрій (і його ключ для пошти), а той, що приєднав, віддасть історію
  await record(row.user_id, 'device', { name: config.deviceName, by: env.dev });
  await republish(row.user_id);
}

/** Після перезапуску сервера — дочекатися відповіді на незавершену прив’язку. */
export function resumeLinks() {
  for (const { user_id: userId } of q.all("SELECT user_id FROM p2p_links WHERE incoming = 0 AND state = 'wait'")) watch(userId);
}

/** Прострочені заявки (з ключем, запечатаним для нового пристрою) прибираємо. */
export function cleanupLinks() {
  q.run('DELETE FROM p2p_links WHERE created_at < ?', now() - LINK_TTL);
}

/* ---------- Мої пристрої ---------- */

/**
 * Пристрої людини: назва, коли приєднано, коли востаннє щось записав (с; так видно мертвий дублікат), чи це цей,
 * чи він зараз поруч. Прибраних немає; цей пристрій є завжди — removed: його самого прибрали з іншого.
 */
export function devicesOf(userId) {
  const me = localMe(userId);
  if (!me) return [];
  const near = new Set(listPeers().flatMap((p) => p.people).filter((x) => x.id === me.id.pub && x.dev).map((x) => x.dev));
  return q.all(`SELECT j.dev, j.cert, (SELECT MAX(t) FROM p2p_entries e WHERE e.dev = j.dev) AS last FROM p2p_journals j
    WHERE j.id = ? AND (j.dev = ? OR ${LIVE}) ORDER BY j.rowid`, me.id.pub, me.dev.pub).map((r) => {
    const c = JSON.parse(r.cert);
    const self = r.dev === me.dev.pub;
    return {
      dev: r.dev, name: c.name || tr('Пристрій'), since: Math.floor(c.at / 1000), last: r.last ? Math.floor(r.last / 1000) : 0, self,
      near: near.has(r.dev), removed: self && isRemoved(r.dev, me.id.pub),
    };
  });
}

/**
 * Прибрати свій пристрій dev (старий, з якого вийшли, чи дублікат): запис device_del у журнал цього пристрою.
 * Друзі й інші свої пристрої дізнаються про нього, як про будь-який запис, і перестануть обмінюватися з тим пристроєм.
 */
export async function removeDevice(userId, dev) {
  const me = localMe(userId);
  if (!me) fail(404, tr('Такого вашого пристрою немає'));
  if (dev === me.dev.pub) fail(400, tr('Цей пристрій звідси не прибрати — приберіть його з іншого свого пристрою'));
  if (isRemoved(me.dev.pub, me.id.pub)) fail(409, tr('Цей пристрій прибрали з іншого вашого пристрою — звідси прибирати інші вже не вийде'));
  const j = isPub(dev) && q.get(`SELECT j.seq FROM p2p_journals j WHERE j.dev = ? AND j.id = ? AND ${LIVE}`, dev, me.id.pub);
  if (!j) fail(404, tr('Такого вашого пристрою немає'));
  // seq — що від нього вже є тут: це лишається в усіх, а пізнішого з нього не прийме ніхто
  if (!(await record(userId, 'device_del', { dev, seq: j.seq }))) fail(500, tr('Не вдалося прибрати пристрій — спробуйте ще раз'));
  emit(userId, 'p2p', {});
  return { ok: true };
}
