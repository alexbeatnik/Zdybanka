// Місце під відео й музику з інших пристроїв — друзів і своїх. Межа в кожного пристрою своя (у його базі).
// Своє (з інших своїх пристроїв) вузол забирає сам, поки вміщається в межу. Відео й музику друзів — лише ті, які людина
// попросила («Завантажити»), або всі, якщо власник пристрою ввімкнув «Самі завантажувати відео й музику друзів».
// Решта файлів (p2p/…) теж забирається сама. Коли місця бракує, новіше витісняє давніше:
// прибирається те, що опубліковано найраніше й давно не відкривалося. Прибраний файл можна завантажити знову,
// коли пристрій, де він є, буде поруч. Межа не чіпає завантаженого на цьому пристрої, треків, які тут додали
// собі в музику, фото й файлів листів.
import fs from 'node:fs';
import path from 'node:path';
import { q, tx, getSetting, setSetting } from '../db.js';
import { config, UPLOAD_DIR } from '../config.js';
import { now, fail } from '../util.js';
import { tr } from '../i18n.js';

const MB = 1024 * 1024;
const GB = 1024 * MB;
const RECENT = 5 * 60; // що відкривали останні 5 хвилин (може, саме дивляться), автоматично не прибираємо

/** Чи забирати відео й музику друзів самому, без прохання (вирішує власник пристрою; спершу — ні). */
export const autoMedia = () => String(getSetting('p2p_auto_media', config.p2pAutoMedia ? '1' : '0')) === '1';

export function setAutoMedia(on) {
  setSetting('p2p_auto_media', on ? 1 : 0);
}

// SQL: файл (стовпець col) — відео чи трек друга: не свій (з іншого свого пристрою) і не доданий собі в музику
// на жодному своєму пристрої
const friendsSql = (col) => `(EXISTS (SELECT 1 FROM videos WHERE file = ${col} UNION ALL SELECT 1 FROM audios WHERE file = ${col})
  AND NOT EXISTS (SELECT 1 FROM videos v JOIN users u ON u.id = v.owner_id WHERE v.file = ${col} AND u.is_remote = 0)
  AND NOT EXISTS (SELECT 1 FROM audios a JOIN users u ON u.id = a.owner_id WHERE a.file = ${col} AND u.is_remote = 0)
  AND NOT EXISTS (SELECT 1 FROM audios a JOIN user_audios ua ON ua.audio_id = a.id JOIN users u ON u.id = ua.user_id
    WHERE a.file = ${col} AND u.is_remote = 0))`;
const friendsMedia = (file) => !!q.val(`SELECT ${friendsSql('?1')}`, file);

/**
 * SQL: рядок p2p_need (псевдонім n) чекає, доки людина попросить, — відео чи трек друга, а пристрій сам їх не забирає.
 * Рахується щоразу наново: додала трек собі в музику чи ввімкнула завантаження — і файл уже не чекає.
 */
export const askSql = () => (autoMedia() ? '0' : `(n.want_at = 0 AND ${friendsSql('n.file')})`);

/** Межа в байтах; 0 — без межі. */
export function spaceLimit() {
  const mb = Number(getSetting('p2p_space_mb', config.p2pSpaceGB * 1024));
  return Number.isFinite(mb) && mb > 0 ? Math.round(mb * MB) : 0;
}

export function setSpaceLimit(mb) {
  if (!Number.isFinite(mb) || mb < 0 || mb > 1e9) fail(400, tr('Межа — кількість мегабайтів (0 — без межі)'));
  setSetting('p2p_space_mb', mb);
  trimSpace();
}

const gbText = (bytes) => tr`${+(bytes / GB).toFixed(bytes < GB ? 2 : 1)} ГБ`;

// Трек додали собі в музику саме на цьому пристрої (запис audio_add цього пристрою чи ще не опублікований) — лишається.
// Додане на іншому своєму пристрої тут — як і решта звідти: прибирається, коли бракує місця.
const kept = (file) => `EXISTS (SELECT 1 FROM audios a JOIN user_audios ua ON ua.audio_id = a.id JOIN users u ON u.id = ua.user_id
  LEFT JOIN p2p_local l ON l.user_id = u.id
  WHERE a.file = ${file} AND u.is_remote = 0 AND (ua.gid IS NULL OR substr(ua.gid, 1, length(l.dev_pub) + 1) = l.dev_pub || ':'))`;

/** Відео чи трек з іншого пристрою (файл p2p/…): t — коли опубліковано найновіше з ним (с), kept — лишається завжди. */
function mediaOf(file) {
  const m = q.get(`SELECT MAX(t) AS t FROM (SELECT created_at AS t FROM videos WHERE file = ?1 UNION ALL SELECT created_at FROM audios WHERE file = ?1)`, file);
  if (m?.t == null || !file.startsWith('p2p/')) return null;
  m.kept = !!q.val(`SELECT ${kept('?')}`, file);
  return m;
}

/** Відео й музика з інших пристроїв, які вже лежать на диску. */
function onDisk() {
  return q.all(`SELECT b.hash, b.file, b.size, b.used_at, m.t, ${kept('b.file')} AS kept
    FROM p2p_blobs b JOIN (
      SELECT file, MAX(t) AS t FROM (
        SELECT file, created_at AS t FROM videos WHERE file LIKE 'p2p/%' UNION ALL SELECT file, created_at FROM audios WHERE file LIKE 'p2p/%')
      GROUP BY file) m ON m.file = b.file`);
}

/** Наскільки файл цінний: новіше опубліковане чи нещодавно відкрите — цінніше. */
const scoreOf = (f) => Math.max(f.t || 0, f.used_at || 0);
const sum = (files) => files.reduce((s, f) => s + f.size, 0);

// місце під файли, які зараз докачуються (hash → розмір)
const reserved = new Map();
const reservedExcept = (hash) => [...reserved].reduce((s, [h, size]) => (h === hash ? s : s + size), 0);

/** Прибрати файл з диска: відео чи трек знову «ще в друга» (чи на іншому своєму пристрої), файл можна завантажити знову. */
function evict(f) {
  tx(() => {
    q.run('DELETE FROM p2p_blobs WHERE hash = ?', f.hash);
    q.run("UPDATE videos SET status = 'fetch' WHERE file = ?", f.file);
    q.run("UPDATE audios SET status = 'fetch' WHERE file = ?", f.file);
    q.run(`INSERT INTO p2p_need(hash, file, size, held) VALUES (?, ?, ?, 1)
      ON CONFLICT(hash) DO UPDATE SET held = 1, want_at = 0, tries = 0`, f.hash, f.file, f.size);
  });
  fs.rm(path.join(UPLOAD_DIR, f.file), { force: true }, () => {});
}

const setHeld = (n, held) => {
  if (!!n.held !== held) q.run('UPDATE p2p_need SET held = ? WHERE hash = ?', held ? 1 : 0, n.hash);
  return !held;
};

/**
 * Чи забирати файл n (рядок p2p_need) зараз. Відео чи трек, що не вміщається, витісняє менш цінні; якщо й так
 * не вміститься — чекає (held), доки звільниться місце чи людина попросить саме його.
 * ctx — спільне для одного проходу докачування (знімок того, що на диску). Після true — release(hash), коли закінчили.
 */
export function roomFor(n, ctx = {}) {
  if (!(n.want_at > 0) && !autoMedia() && friendsMedia(n.file)) return false; // відео чи трек друга — на прохання
  const limit = spaceLimit();
  const m = limit ? mediaOf(n.file) : null;
  if (!m || m.kept) return setHeld(n, false);
  const size = n.size || 0;
  if (size > limit) return setHeld(n, true);
  ctx.files ??= onDisk();
  let used = sum(ctx.files) + reservedExcept(n.hash);
  if (used + size > limit) {
    const wanted = n.want_at > 0;
    const score = Math.max(m.t || 0, n.want_at || 0);
    const recent = now() - RECENT;
    // попросили саме цей файл — можна прибрати все менш цінне (крім того, що відкривали щойно); сам — лише давніше
    const victims = ctx.files.filter((f) => !f.kept && f.used_at < recent && (wanted ? scoreOf(f) <= score : scoreOf(f) < score))
      .sort((a, b) => scoreOf(a) - scoreOf(b) || b.size - a.size);
    const out = [];
    for (const f of victims) {
      if (used + size <= limit) break;
      out.push(f);
      used -= f.size;
    }
    if (used + size > limit) return setHeld(n, true);
    for (const f of out) evict(f);
    ctx.files = ctx.files.filter((f) => !out.includes(f));
  }
  reserved.set(n.hash, size);
  return setHeld(n, false);
}

export function release(hash) {
  reserved.delete(hash);
}

/** Межу зменшили — прибрати менш цінне, поки не вміститься (треки в чиїйсь музиці лишаються). */
export function trimSpace() {
  const limit = spaceLimit();
  if (!limit) return;
  const files = onDisk();
  let used = sum(files);
  for (const f of files.filter((x) => !x.kept).sort((a, b) => scoreOf(a) - scoreOf(b) || b.size - a.size)) {
    if (used <= limit) break;
    evict(f);
    used -= f.size;
  }
}

/** Людина хоче цей файл (відео чи трек, якого ще немає): завантажити першим, щойно хтось із ним буде поруч. */
export function wantFile(file) {
  const n = q.get('SELECT * FROM p2p_need WHERE file = ?', file);
  if (!n) return false;
  const limit = spaceLimit();
  const m = limit ? mediaOf(file) : null;
  if (m && !m.kept && n.size > limit) {
    fail(409, tr`Цей файл (${gbText(n.size)}) більший за все місце під відео й музику з інших пристроїв (${gbText(limit)}). Збільшити його можна в «Налаштуваннях»`);
  }
  q.run('UPDATE p2p_need SET want_at = ?, held = 0, tries = 0 WHERE hash = ?', now(), n.hash);
  return true;
}

/** Чому файли не завантажуються самі: file → 'ask' (відео чи трек друга, на прохання) чи 'space' (не вмістився). */
export function waitOf(files) {
  if (!files.length) return new Map();
  return new Map(q.all(`SELECT n.file, ${askSql()} AS ask FROM p2p_need n
    WHERE n.file IN (SELECT value FROM json_each(?)) AND (n.held = 1 OR ${askSql()})`, JSON.stringify(files))
    .map((r) => [r.file, r.ask ? 'ask' : 'space']));
}

/** Скільки займають відео й музика з інших пристроїв, скільки чекають на місце (held) і скільки друзів — на прохання (ask). */
export function spaceInfo() {
  const files = onDisk();
  return {
    used: sum(files), limit: spaceLimit(), files: files.length, auto: autoMedia(),
    held: q.val(`SELECT COUNT(*) FROM p2p_need n WHERE held = 1 AND NOT ${askSql()}`), ask: q.val(`SELECT COUNT(*) FROM p2p_need n WHERE ${askSql()}`),
  };
}

/** Файл з іншого пристрою відкрили (дивляться чи слухають) — він цінніший за давно не відкриване. */
const touched = new Map();
export function touchFile(rel) {
  const t = now();
  if (touched.get(rel) > t - 60) return;
  if (touched.size > 2000) touched.clear();
  touched.set(rel, t);
  q.run('UPDATE p2p_blobs SET used_at = ? WHERE file = ?', t, rel);
}
