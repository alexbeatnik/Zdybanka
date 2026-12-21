/**
 * Історія перегляду відео з диска: на якій хвилині людина зупинилася в кожному файлі.
 *
 * Плеєр раз на кілька секунд і на паузі повідомляє місце; сторінка відео продовжує звідти, у папці видно,
 * що переглянуто, і кнопка «Продовжити дивитися» вмикає серію, на якій зупинилися, а вкладка «Диск» показує
 * «Продовжити перегляд»: недодивлене й наступне в папці після досмотреного. Історія своя в кожної людини й лежить на цьому сервері.
 */
import path from 'node:path';
import { q } from './db.js';
import { now, fail, str } from './util.js';
import { browse, cleanRel, signedUrl, extOf, EXT } from './library.js';
import { ffmpegCaps } from './media.js';
import { tr } from './i18n.js';

/** Досмотрено: переглянуто 95 % (у фільмі на дві години це вже титри). */
const finished = (position, duration) => duration > 0 && position / duration >= 0.95;
/** Перші секунди — ще не перегляд: таке в історію не потрапляє. */
const MIN_SEC = 5;
/**
 * Позначка «переглянуто» тримається 30 днів після перегляду: у папці й серіалі одразу видно, що вже бачили
 * і де зупинилися. Потім картка знову як нова (історія лишається — з неї тільки зникає позначка).
 */
export const SEEN_DAYS = 30;
/** Досмотрено й не давніше SEEN_DAYS тому; time — у мілісекундах. */
export const seenSince = (done, time) => !!done && time > Date.now() - SEEN_DAYS * 86400e3;

function videoPath(folder, rel) {
  if (folder.kind !== 'video') fail(400, tr('Це папка з музикою'));
  const clean = cleanRel(rel);
  if (!clean || !EXT.video.includes(extOf(clean))) fail(404, tr('Файл не знайдено'));
  return clean;
}

const ser = (r) => (r ? { position: r.position, duration: r.duration, done: !!r.done, seen: seenSince(r.done, r.updated_at * 1000),
  updated_at: r.updated_at } : null);

/** Де людина зупинилася в цьому файлі: { position, duration, done, seen, updated_at } або null (seen — позначка «переглянуто»). */
export function watchOf(userId, folderId, rel) {
  let clean;
  try {
    clean = cleanRel(rel);
  } catch {
    return null;
  }
  return ser(q.get('SELECT * FROM disk_watch WHERE user_id = ? AND folder_id = ? AND path = ?', userId, folderId, clean));
}

/** Історія для файлів однієї папки: Map шлях → { position, duration, done, seen }. */
export function watchMap(userId, folderId, paths) {
  if (!paths.length) return new Map();
  const rows = q.all('SELECT * FROM disk_watch WHERE user_id = ? AND folder_id = ? AND path IN (SELECT value FROM json_each(?))',
    userId, folderId, JSON.stringify(paths));
  return new Map(rows.map((r) => [r.path, ser(r)]));
}

/**
 * Запам’ятати місце: { path, position, duration, next }. next — наступний файл у папці (його покаже
 * «Продовжити перегляд», коли цей досмотрено). Перші секунди без історії не записуються.
 */
export function saveWatch(userId, folder, body) {
  const rel = videoPath(folder, body.path);
  const duration = Math.max(0, Number(body.duration) || 0);
  const position = Math.min(Math.max(0, Number(body.position) || 0), duration || Infinity);
  const done = finished(position, duration);
  let next = null;
  if (body.next) {
    try {
      next = videoPath(folder, str(body.next, 4000));
    } catch {}
  }
  const had = q.get('SELECT 1 FROM disk_watch WHERE user_id = ? AND folder_id = ? AND path = ?', userId, folder.id, rel);
  if (!had && !done && position < MIN_SEC) return null;
  q.run(`INSERT INTO disk_watch(user_id, folder_id, path, position, duration, done, next_path, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, folder_id, path) DO UPDATE SET position = excluded.position, duration = excluded.duration,
      done = excluded.done, next_path = COALESCE(excluded.next_path, next_path), updated_at = excluded.updated_at`,
  userId, folder.id, rel, position, duration, done ? 1 : 0, next, now());
  return watchOf(userId, folder.id, rel);
}

/** Прибрати файл з історії (і не пропонувати його як наступний після попереднього). */
export function forgetWatch(userId, folder, rel) {
  const clean = videoPath(folder, rel);
  q.run('DELETE FROM disk_watch WHERE user_id = ? AND folder_id = ? AND path = ?', userId, folder.id, clean);
  q.run('UPDATE disk_watch SET next_path = NULL WHERE user_id = ? AND folder_id = ? AND next_path = ?', userId, folder.id, clean);
}

const titleOf = (rel) => path.posix.basename(rel).replace(/\.[^.]+$/, '');
const thumbOf = (folderId, rel) => (ffmpegCaps().ffmpeg ? signedUrl('thumb', folderId, rel) : '');

/** Пункт «Продовжити»: rel — файл, row — його запис в історії (якщо є), after — досмотрений файл перед ним. */
function continueItem(folder, rel, row, after) {
  const dir = path.posix.dirname(rel);
  const started = !!row && !row.done;
  return {
    folder: { id: folder.id, name: folder.name },
    path: rel,
    title: titleOf(rel),
    dir: dir === '.' ? '' : dir,
    thumb: thumbOf(folder.id, rel),
    position: started ? row.position : 0,
    duration: started ? row.duration : 0,
    after: after ? titleOf(after) : null,
  };
}

/** «Сезон 1» і «Сезон 2», «Show.S01.1080p» і «Show.S02.1080p» — та сама назва, інший лише номер. */
const sameShow = (a, b) => a.replace(/\d+/g, '#').toLowerCase() === b.replace(/\d+/g, '#').toLowerCase();

/**
 * Файл після rel: наступний у його папці (зокрема серія, якої там ще не було, коли людина дивилася попередню),
 * а після останнього — перший у папці наступного сезону. list — вміст папки; вище за папку top не шукаємо.
 */
async function fileAfter(rel, top, list) {
  const up = (p) => (p.includes('/') ? path.posix.dirname(p) : '');
  const dir = up(rel);
  const { files } = await list(dir);
  const at = files.findIndex((f) => f.path === rel);
  if (at < 0) return null;
  if (files[at + 1]) return files[at + 1].path;
  if (dir === top) return null;
  const dirs = (await list(up(dir))).dirs.filter((d) => sameShow(d.name, path.posix.basename(dir)));
  const season = dirs[dirs.findIndex((d) => d.path === dir) + 1];
  return season ? (await list(season.path)).files[0]?.path || null : null;
}

/**
 * «Продовжити дивитися» в папці диска: відео, на якому людина зупинилася в ній (чи у вкладених папках), —
 * недодивлене з того самого місця, а після досмотреного — наступне, пропускаючи вже переглянуті за останні 30 днів.
 * data — відповідь browse цієї папки. Немає що продовжувати — null.
 */
export async function continueIn(userId, folder, data) {
  const top = data.path;
  const list = async (dir) => (dir === top ? data : browse(folder, dir));
  // файл, якого в цій папці вже немає (перейменували, стерли), пропонувати не варто
  const gone = (rel) => !data.truncated && (top ? rel.slice(top.length + 1) : rel).indexOf('/') < 0 && !data.files.some((f) => f.path === rel);
  // шляхи всередині папки йдуть за абеткою між «папка/» і «папка0»: «0» — знак одразу після «/»
  const last = q.all(`SELECT * FROM disk_watch WHERE user_id = ? AND folder_id = ? ${top ? 'AND path > ? AND path < ?' : ''}
    ORDER BY updated_at DESC, done LIMIT 50`, userId, folder.id, ...(top ? [`${top}/`, `${top}0`] : [])).find((r) => !gone(r.path));
  if (!last) return null;
  let row = last;
  let rel = last.path;
  let after = null;
  const been = new Set();
  while (row?.done && (row === last || seenSince(row.done, row.updated_at * 1000))) {
    been.add(rel);
    const next = row.next_path && !gone(row.next_path) ? row.next_path : await fileAfter(rel, top, list).catch(() => null);
    if (!next || been.has(next)) return null;
    after = rel;
    rel = next;
    row = q.get('SELECT * FROM disk_watch WHERE user_id = ? AND folder_id = ? AND path = ?', userId, folder.id, rel);
  }
  return continueItem(folder, rel, row, after);
}

/**
 * «Продовжити перегляд»: недодивлене (з того самого місця) і наступне в папці після досмотреного, нові спершу.
 * Пункт: { folder: { id, name }, path, title, dir, thumb, position, duration, after, entry } — after: назва досмотреного,
 * якщо це наступний файл після нього; entry — шлях запису в історії (щоб прибрати пункт).
 */
export function continueList(userId, limit = 12) {
  const rows = q.all(`SELECT w.*, f.name AS folder_name FROM disk_watch w JOIN library_folders f ON f.id = w.folder_id
    WHERE w.user_id = ? AND f.kind = 'video' AND (w.done = 0 OR w.next_path IS NOT NULL) ORDER BY w.updated_at DESC LIMIT 200`, userId);
  const items = [];
  const seen = new Set();
  for (const r of rows) {
    const rel = r.done ? r.next_path : r.path;
    const key = `${r.folder_id}:${rel}`;
    if (seen.has(key)) continue;
    // наступний файл, який уже почали чи досмотріли, піде своїм рядком (чи не піде зовсім) — тож і «бачили»
    // його лише тоді: інакше почата друга серія зникла б, щойно додивилися першу
    const own = r.done ? q.get('SELECT * FROM disk_watch WHERE user_id = ? AND folder_id = ? AND path = ?', userId, r.folder_id, rel) : r;
    if (r.done && own) continue;
    seen.add(key);
    items.push({
      ...continueItem({ id: r.folder_id, name: r.folder_name }, rel, r, r.done ? r.path : null),
      entry: r.path,
      updated_at: r.updated_at,
    });
    if (items.length >= limit) break;
  }
  return items;
}
