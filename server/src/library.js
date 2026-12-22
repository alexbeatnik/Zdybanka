/**
 * Відео, музика й фото з диска: папки на комп’ютері-сервері — на його власному диску, на USB
 * чи на мережевому (SMB, NFS), підключеному в системі як /Volumes/Video або /mnt/nas/video.
 * Або папка на NAS за адресою smb://nas.local/Video: сервер читає її сам (smb.js) — так і на телефоні.
 *
 * Адміністратор додає папки в панелі (скільки завгодно, для відео й для музики). Сервер лише читає її: показує вкладені папки й відео чи музику та віддає файли.
 *
 * Браузер отримує підписані посилання /library/<вид>/<папка>/<шлях>?e=…&s=…: тег <video> не вміє
 * надсилати токен, а підпис діє добу й лише для одного файлу.
 *
 * Що браузер не відтворить сам, сервер готує в кеш (DATA_DIR/library-cache) і тримає там, поки є місце:
 * - відео H.264 у MKV, AVI, TS… лише перепаковується в MP4 — це секунди;
 * - решта (HEVC, MPEG-4, WMV…) перекодовується до VIDEO_RES — це довше, сторінка показує прогрес;
 * - музика (WMA, APE, AIFF…) перекодовується в M4A, поки браузер чекає на відповідь;
 * - фото: мініатюри для сітки, а HEIC, TIFF і завеликі знімки — ще й JPEG для перегляду (оригінал віддається як є).
 */
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config } from './config.js';
import { q, getSetting, setSetting } from './db.js';
import { probe, ffmpegCaps, FFMPEG } from './media.js';
import { fail, now } from './util.js';
import { isSmb, smbList, smbStat, smbOpen, smbCheck, smbProblem } from './smb.js';
import { tr } from './i18n.js';

export const EXT = {
  video: ['mp4', 'm4v', 'mov', 'webm', 'mkv', 'avi', 'wmv', 'flv', 'mpg', 'mpeg', 'ts', 'm2ts', 'mts', '3gp', 'ogv', 'vob'],
  audio: ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'wav', 'wma', 'aif', 'aiff', 'ape', 'mka'],
  photo: ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp', 'heic', 'heif', 'tif', 'tiff'],
};
/** Фото, які браузери показують як є (HEIC і TIFF — ні: для перегляду сервер робить JPEG). */
export const WEB_IMAGE = ['jpg', 'jpeg', 'png', 'gif', 'webp', 'avif', 'bmp'];
/** Більший знімок для перегляду стискається до JPEG 2560 пкс — оригінал лишається для завантаження. */
const PHOTO_VIEW_BYTES = 6 * 1024 * 1024;
const STAT_PARALLEL = 16; // скільки файлів папки питати в диска одночасно
/** Музика, яку браузери відтворюють як є. */
export const DIRECT_AUDIO = ['mp3', 'm4a', 'aac', 'ogg', 'oga', 'opus', 'flac', 'wav'];
/** Службові файли й папки NAS, Windows і macOS. */
export const HIDDEN = /^(\.|@eaDir$|#recycle$|#snapshot$|\$RECYCLE\.BIN$|System Volume Information$|lost\+found$)/i;
const MAX_ENTRIES = 2000;
const INDEX_AFTER_MS = 700; // музика: скільки чекати на диск, перш ніж показати список сканера (з NAS, що не спить, — десятки мс)
const URL_TTL = 24 * 3600;

export const CACHE_DIR = path.join(config.dataDir, 'library-cache');
export const collator = new Intl.Collator('uk', { numeric: true, sensitivity: 'base' });
export const extOf = (name) => path.extname(name).slice(1).toLowerCase();

/* ---------- Папки ---------- */

export const folderList = (kind) => (kind
  ? q.all('SELECT * FROM library_folders WHERE kind = ? ORDER BY name COLLATE NOCASE, id', kind)
  : q.all('SELECT * FROM library_folders ORDER BY kind DESC, name COLLATE NOCASE, id'));

export function getFolder(id) {
  const f = q.get('SELECT * FROM library_folders WHERE id = ?', Number(id) || 0);
  if (!f) fail(404, tr('Папку не знайдено'));
  return f;
}

/** Порожній рядок, якщо папку (на диску чи на NAS) можна читати; інакше — що з нею не так. */
export const checkFolder = (folder) => (isSmb(folder.path) ? smbCheck(folder) : checkDir(folder.path));

/** Порожній рядок, якщо папку можна читати; інакше — що з нею не так, людською мовою. */
export function checkDir(dir) {
  if (!dir || !path.isAbsolute(dir)) return tr('Вкажіть повний шлях до папки, наприклад /home/oleksii/Відео, /Volumes/Video або /mnt/nas/video');
  try {
    if (!fs.statSync(dir).isDirectory()) return tr('Це файл, а не папка');
    fs.readdirSync(dir);
    return '';
  } catch (e) {
    const phone = process.platform === 'android';
    if (e.code === 'ENOENT') return phone ? tr('Папки не знайдено на телефоні. Чи вставлено SD-картку?') : tr('Папки не знайдено. Чи підключено диск до цього комп’ютера?');
    if (e.code === 'EACCES' || e.code === 'EPERM') {
      return phone ? tr('Здибанка не має дозволу читати цю папку: дозвольте їй доступ до музики й відео в налаштуваннях телефона') : tr('Сервер не має прав читати цю папку');
    }
    return tr`Не вдалося відкрити папку: ${e.message}`;
  }
}

/** Підказки для форми «Додати папку»: відео й музика в домашній теці та підключені диски. */
export function suggestDirs() {
  // на телефоні папку обирають у системному вікні («Папка з музикою на телефоні»), а /mnt — системні теки Android
  if (process.platform === 'android') return [];
  const out = [];
  const add = (dir, depth = 1) => {
    let list;
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (HIDDEN.test(e.name) || e.name === 'Macintosh HD') continue;
      const p = path.join(dir, e.name);
      if (!e.isDirectory() && !e.isSymbolicLink()) continue;
      if (depth > 1) add(p, depth - 1);
      else if (!checkDir(p)) out.push(p);
    }
  };
  for (const n of ['Movies', 'Videos', 'Відео', 'Music', 'Музика']) { // i18n-skip
    const p = path.join(os.homedir(), n);
    if (!checkDir(p)) out.push(p);
  }
  if (process.platform === 'darwin') add('/Volumes');
  else {
    add('/mnt');
    add('/media', 2);
    add('/srv');
    add('/nas');
  }
  return out.slice(0, 30);
}

/* ---------- Шляхи всередині папки ---------- */

/** Відносний шлях від клієнта → безпечний POSIX-шлях без «..», службових і порожніх частин. */
export function cleanRel(rel) {
  const s = String(rel ?? '').replace(/\\/g, '/');
  if (s.includes('\0') || s.length > 4000) fail(400, tr('Некоректний шлях'));
  const parts = s.split('/').filter((p) => p && p !== '.');
  if (parts.some((p) => p === '..' || HIDDEN.test(p))) fail(404, tr('Файл не знайдено'));
  return parts.join('/');
}

// Диск може бути мережевим (NAS, підключений у системі): кожен виклик — запит по мережі, тож тут усе асинхронне,
// щоб сервер тим часом відповідав іншим

// Людина, що відкриває папку чи файл, — першою: фоновий обхід музики (сотні запитів до диска підряд) стає на паузу,
// поки такі запити є. Без цього на NAS, що відповідає повільно, «Музика» відкривалася хвилину, поки йшов обхід.
let diskUsers = 0;
let diskFree = null;
export async function forPerson(fn) {
  diskUsers++;
  try {
    return await fn();
  } finally {
    if (--diskUsers === 0 && diskFree) {
      diskFree.resolve();
      diskFree = null;
    }
  }
}
/** Фонова робота з диском: дочекатися, поки люди не відкривають нічого з диска (одразу, якщо ніхто). */
export function diskTurn() {
  if (!diskUsers) return null;
  if (!diskFree) {
    let resolve;
    diskFree = { promise: new Promise((r) => { resolve = r; }), resolve };
  }
  return diskFree.promise;
}

async function rootOf(folder) {
  try {
    return await fs.promises.realpath(folder.path);
  } catch {
    fail(503, tr`Диск «${folder.name}» недоступний: перевірте, чи його підключено до сервера`);
  }
}

/** Абсолютний шлях усередині папки; посилання, що ведуть за її межі, не відкриваються. */
async function resolveIn(folder, rel) {
  const root = await rootOf(folder);
  const clean = cleanRel(rel);
  let real;
  try {
    real = await fs.promises.realpath(path.join(root, clean));
  } catch {
    fail(404, tr('Файл не знайдено'));
  }
  if (real !== root && !real.startsWith(root + path.sep)) fail(404, tr('Файл не знайдено'));
  return { root, full: real, rel: clean };
}

/* ---------- NAS ---------- */

let selfUrl = '';
/** Адреса самого сервера (http://127.0.0.1:порт): файли з NAS ffmpeg читає через підписане посилання, як браузер. */
export function setSelfUrl(url) {
  selfUrl = url;
}

/** Що читати ffmpeg: шлях до файлу чи, для NAS, посилання на сам сервер. */
export const inputOf = (folder, rel) => (isSmb(folder.path) ? selfUrl + signedUrl('file', folder.id, rel) : path.join(folder.path, rel));

/** Помилку NAS — у відповідь: файлу немає — 404, NAS недоступний — 503 з поясненням. */
async function nasFail(err, folder, missing = tr('Файл не знайдено')) {
  if (err?.status && err.status < 600) throw err;
  if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR' || err?.code === 'EISDIR') fail(404, missing);
  fail(503, tr`Диск «${folder.name}» недоступний: ${await smbProblem(err, folder)}`);
}

/** Відкрити файл на NAS для читання (посилання /library/file/…): { size, mtimeMs, stream, close }. */
export async function openNasFile(folder, rel) {
  const clean = cleanRel(rel);
  if (!clean || !EXT[folder.kind].includes(extOf(clean))) fail(404, tr('Файл не знайдено'));
  try {
    return await smbOpen(folder, clean);
  } catch (e) {
    return nasFail(e, folder);
  }
}

/** Медіафайл потрібного виду всередині папки: { full, rel, st, input }; full — шлях чи адреса smb://… */
export async function mediaFile(folder, rel) {
  if (isSmb(folder.path)) {
    const clean = cleanRel(rel);
    if (!clean || !EXT[folder.kind].includes(extOf(clean))) fail(404, tr('Файл не знайдено'));
    let st;
    try {
      st = await smbStat(folder, clean);
    } catch (e) {
      await nasFail(e, folder);
    }
    if (st.isDir) fail(404, tr('Файл не знайдено'));
    return { full: `${folder.path}/${clean}`, rel: clean, st, input: inputOf(folder, clean) };
  }
  return forPerson(async () => {
    const { full, rel: clean } = await resolveIn(folder, rel);
    if (!EXT[folder.kind].includes(extOf(full))) fail(404, tr('Файл не знайдено'));
    const st = await fs.promises.stat(full);
    if (!st.isFile()) fail(404, tr('Файл не знайдено'));
    return { full, rel: clean, st, input: full };
  });
}

/* ---------- Підписані посилання ---------- */

let secretCache = '';
function secret() {
  if (!secretCache) {
    secretCache = getSetting('library_secret', '');
    if (!secretCache) {
      secretCache = crypto.randomBytes(32).toString('hex');
      setSetting('library_secret', secretCache);
    }
  }
  return secretCache;
}

const sign = (kind, folderId, rel, exp) => crypto.createHmac('sha256', secret()).update(`${kind}\n${folderId}\n${rel}\n${exp}`).digest('base64url').slice(0, 32);

/** kind: file — сам файл, play — підготовлена для браузера копія, thumb — кадр-обкладинка. */
export function signedUrl(kind, folderId, rel) {
  // строк округлено до години, щоб те саме посилання годину кешувалося браузером
  const exp = (Math.floor(now() / 3600) + 1) * 3600 + URL_TTL;
  const p = rel.split('/').map(encodeURIComponent).join('/');
  return `/library/${kind}/${folderId}/${p}?e=${exp}&s=${sign(kind, folderId, rel, exp)}`;
}

/** Готова копія з кешу для збереження офлайн: /library/copy/<ключ>.<розширення>?e=…&s=… */
export const copyUrl = (name) => signedUrl('copy', 0, name);

export function checkSignature(kind, folderId, rel, e, s) {
  const exp = Number(e) || 0;
  if (exp < now()) return false;
  const want = Buffer.from(sign(kind, folderId, rel, exp));
  const got = Buffer.from(String(s || ''));
  return got.length === want.length && crypto.timingSafeEqual(got, want);
}

/* ---------- Перегляд папки ---------- */

/** «01 - Гурт - Пісня.mp3» → { artist: 'Гурт', title: 'Пісня' }; без виконавця — назва альбому (папки). */
export function trackName(file, parent) {
  // номер доріжки на початку: «01 - », «1. », «01 » (але не «1984» чи «99 Luftballons»)
  const base = file.replace(/\.[^.]+$/, '').replace(/_/g, ' ').replace(/^(?:\d{1,3}\s*[-.)]|0\d(?=\s))\s*(?=\S)/, '').trim();
  const m = base.match(/^(.+?)\s+[-–—]\s+(.+)$/);
  return m ? { artist: m[1].trim(), title: m[2].trim() } : { artist: parent, title: base || file };
}

/** Вміст папки: [{ name, dir, file, size?, mtimeMs?, at? }]; size — уже відомий (NAS), at — де взяти (диск). */
async function entriesOf(folder, rel) {
  if (isSmb(folder.path)) {
    const clean = cleanRel(rel);
    let list;
    try {
      list = await smbList(folder, clean);
    } catch (e) {
      await nasFail(e, folder, tr('Папку не знайдено'));
    }
    return { clean, list: list.filter((x) => !HIDDEN.test(x.name)).map((x) => ({ ...x, file: !x.dir })) };
  }
  const { root, full, rel: clean } = await resolveIn(folder, rel);
  if (!(await fs.promises.stat(full)).isDirectory()) fail(404, tr('Папку не знайдено'));
  const list = [];
  for (const e of await fs.promises.readdir(full, { withFileTypes: true })) {
    if (HIDDEN.test(e.name)) continue;
    let st = null;
    if (e.isSymbolicLink()) {
      // посилання показуємо, лише якщо воно веде всередину цієї ж папки
      try {
        const real = await fs.promises.realpath(path.join(full, e.name));
        if (real !== root && !real.startsWith(root + path.sep)) continue;
        st = await fs.promises.stat(real);
      } catch {
        continue;
      }
    }
    list.push({ name: e.name, dir: st ? st.isDirectory() : e.isDirectory(), file: st ? st.isFile() : e.isFile(), at: path.join(full, e.name) });
  }
  return { clean, list };
}

/**
 * Розмір і дата файлів папки на диску. Пісні вже знає сканер музики (library_tracks) — диск про них не питаємо;
 * решту питаємо паралельно: на NAS кожен запит — кілька мілісекунд мережі, і 740 пісень по черзі — це 6–9 секунд.
 */
async function fileStats(folder, files) {
  const unknown = files.filter((f) => f.size === undefined);
  if (folder.kind === 'audio' && unknown.length) {
    const rows = q.all('SELECT path, size, mtime FROM library_tracks WHERE folder_id = ? AND path IN (SELECT value FROM json_each(?))',
      folder.id, JSON.stringify(unknown.map((f) => f.path)));
    const known = new Map(rows.map((r) => [r.path, r]));
    for (const f of unknown) {
      const r = known.get(f.path);
      if (r) Object.assign(f, { size: r.size, mtimeMs: r.mtime * 1000 });
    }
  }
  const left = unknown.filter((f) => f.size === undefined);
  let next = 0;
  const worker = async () => {
    while (next < left.length) {
      const f = left[next++];
      try {
        const st = await fs.promises.stat(f.at);
        Object.assign(f, { size: st.size, mtimeMs: st.mtimeMs });
      } catch {}
    }
  };
  await Promise.all(Array.from({ length: Math.min(STAT_PARALLEL, left.length) }, worker));
}

export function browse(folder, rel) {
  if (isSmb(folder.path)) return browseIn(folder, rel);
  const disk = forPerson(() => browseIn(folder, rel));
  if (folder.kind !== 'audio') return disk;
  // Музика: диск не відповів за мить (NAS після простою розкручує диски й відповідає по кілька секунд на запит) —
  // показуємо список, який зберіг сканер; диск тим часом дочитує папку у фоні, і наступного разу відповість швидко
  disk.catch(() => {});
  let timer;
  const index = new Promise((resolve) => { timer = setTimeout(resolve, INDEX_AFTER_MS); })
    .then(() => indexListing(folder, rel) || disk);
  return Promise.race([disk, index]).finally(() => clearTimeout(timer));
}

/** Папка з музикою за списком сканера (library_tracks), без звернень до диска; null — сканер її ще не бачив. */
export function indexListing(folder, rel) {
  const clean = cleanRel(rel);
  const prefix = clean ? `${clean}/` : '';
  const rows = q.all('SELECT path, size, mtime FROM library_tracks WHERE folder_id = ? AND substr(path, 1, length(?)) = ?',
    folder.id, prefix, prefix);
  if (!rows.length) return null;
  const dirs = new Map();
  const files = [];
  for (const r of rows) {
    const rest = r.path.slice(prefix.length);
    const slash = rest.indexOf('/');
    if (slash < 0) files.push({ name: rest, path: r.path, size: r.size, mtimeMs: r.mtime * 1000 });
    else if (!dirs.has(rest.slice(0, slash))) dirs.set(rest.slice(0, slash), { name: rest.slice(0, slash), path: prefix + rest.slice(0, slash) });
  }
  const all = [...dirs.values()];
  const truncated = all.length + files.length > MAX_ENTRIES;
  const keepDirs = all.sort((a, b) => collator.compare(a.name, b.name)).slice(0, MAX_ENTRIES);
  return listing(folder, clean, keepDirs, files.slice(0, Math.max(0, MAX_ENTRIES - keepDirs.length)), truncated);
}

async function browseIn(folder, rel) {
  const { clean, list } = await entriesOf(folder, rel);
  const dirs = [];
  const files = [];
  let truncated = false;
  for (const e of list) {
    if (dirs.length + files.length >= MAX_ENTRIES) {
      truncated = true;
      break;
    }
    const childRel = clean ? `${clean}/${e.name}` : e.name;
    if (e.dir) dirs.push({ name: e.name, path: childRel });
    else if (e.file && EXT[folder.kind].includes(extOf(e.name))) files.push({ ...e, path: childRel });
  }
  await fileStats(folder, files);
  return listing(folder, clean, dirs, files, truncated);
}

/** Відповідь перегляду папки: вкладені папки й файли (розмір і дата вже відомі), упорядковані за назвою. */
function listing(folder, clean, dirs, files, truncated) {
  dirs.sort((a, b) => collator.compare(a.name, b.name));
  files.sort((a, b) => collator.compare(a.name, b.name));
  const parent = clean ? path.posix.basename(clean) : folder.name;
  const items = files.map((f) => {
    const st = f.size === undefined ? null : f;
    const item = { name: f.name, path: f.path, ext: extOf(f.name), size: st ? st.size : 0, mtime: st ? Math.floor(st.mtimeMs / 1000) : 0 };
    // версія файлу для збереженого на комп’ютері: коли підключили папку, коли змінили файл, скільки він важить.
    // Прибрали папку й підключили іншу з тим самим номером і файлом з тією самою назвою — версія інша
    item.ver = `${folder.created_at}:${item.mtime}:${item.size}`;
    if (folder.kind === 'video') {
      // кадр-обкладинку робить ffmpeg; без нього (на телефоні) — заглушка замість зламаної картинки
      return { ...item, title: f.name.replace(/\.[^.]+$/, ''), thumb: ffmpegCaps().ffmpeg ? signedUrl('thumb', folder.id, f.path) : '' };
    }
    if (folder.kind === 'photo') {
      // url — що показати на весь екран, orig — оригінал для завантаження; без ffmpeg мініатюра — сам файл
      const ff = ffmpegCaps().ffmpeg;
      const web = WEB_IMAGE.includes(item.ext);
      const orig = signedUrl('file', folder.id, f.path);
      const asIs = web && (item.ext === 'gif' || item.size <= PHOTO_VIEW_BYTES || !ff);
      return {
        ...item,
        title: f.name.replace(/\.[^.]+$/, ''),
        thumb: ff ? signedUrl('thumb', folder.id, f.path) : web ? orig : '',
        url: asIs ? orig : ff ? signedUrl('play', folder.id, f.path) : '',
        orig,
      };
    }
    return {
      ...item,
      ...trackName(f.name, parent),
      id: `l${folder.id}:${f.path}`,
      url: signedUrl(DIRECT_AUDIO.includes(item.ext) ? 'file' : 'play', folder.id, f.path),
    };
  });

  const parts = clean ? clean.split('/') : [];
  return {
    folder: { id: folder.id, name: folder.name, kind: folder.kind },
    path: clean,
    name: parent,
    crumbs: parts.map((p, i) => ({ name: p, path: parts.slice(0, i + 1).join('/') })),
    dirs,
    files: items,
    truncated,
  };
}

/* ---------- Кеш підготовлених файлів ---------- */

export const keyOf = (tag, full, st) => crypto.createHash('sha1')
  .update(`${tag}\n${full}\n${st.size}\n${st.mtimeMs}\n${tag === 'thumb' || tag.startsWith('photo') ? '' : `${config.videoRes}\n${config.audioBitrate}`}`).digest('hex');
export const cachePath = (key, ext) => path.join(CACHE_DIR, `${key}.${ext}`);

export function fresh(file) {
  try {
    // позначка «нещодавно дивилися» — у часі доступу, щоб старі копії видалялися першими. Час зміни лишається:
    // з нього Last-Modified, і браузер, що вже має копію чи обкладинку, чує «не змінилося» (304)
    const st = fs.statSync(file);
    fs.utimesSync(file, new Date(), st.mtime);
    return true;
  } catch {
    return false;
  }
}

/** Тримаємо кеш у межах LIBRARY_CACHE_GB: прибираємо те, що найдовше не відкривали. */
export function trimCache(keep = '') {
  let entries;
  try {
    entries = fs.readdirSync(CACHE_DIR)
      .filter((n) => !n.endsWith('.part'))
      .map((n) => {
        const p = path.join(CACHE_DIR, n);
        const st = fs.statSync(p);
        return { p, size: st.size, t: Math.max(st.atimeMs, st.mtimeMs) };
      });
  } catch {
    return;
  }
  let total = entries.reduce((s, e) => s + e.size, 0);
  const limit = config.libraryCacheGB * 1024 ** 3;
  for (const e of entries.sort((a, b) => a.t - b.t)) {
    if (total <= limit) break;
    if (e.p === keep) continue;
    fs.rmSync(e.p, { force: true });
    total -= e.size;
  }
}

/** ffmpeg з низьким пріоритетом; onTime(секунди) — скільки вже оброблено. */
export function ffmpeg(args, onTime) {
  return new Promise((resolve, reject) => {
    const p = spawn(FFMPEG, ['-hide_banner', '-nostdin', '-y', ...(onTime ? ['-progress', 'pipe:1', '-nostats'] : []), ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      os.setPriority(p.pid, 15);
    } catch {}
    let err = '';
    let buf = '';
    p.stdout.on('data', (d) => {
      if (!onTime) return;
      buf += d;
      const lines = buf.split('\n');
      buf = lines.pop();
      for (const l of lines) if (l.startsWith('out_time_us=')) onTime(Number(l.slice(12)) / 1e6 || 0);
    });
    p.stderr.on('data', (d) => { err = (err + d).slice(-3000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(err.trim().split('\n').slice(-2).join(' | ') || tr`ffmpeg: код ${code}`))));
  });
}

/** Записати результат у тимчасовий файл і лише потім перейменувати — щоб недороблене не потрапило в кеш. */
async function produce(out, run) {
  fs.mkdirSync(CACHE_DIR, { recursive: true });
  const tmp = `${out}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.part`;
  try {
    await run(tmp);
    fs.renameSync(tmp, out);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  trimCache(out);
}

/** Не більше n завдань одночасно. */
export function limiter(n) {
  let active = 0;
  const waiting = [];
  const next = () => {
    if (active >= n || !waiting.length) return;
    active++;
    const { fn, resolve, reject } = waiting.shift();
    fn().then(resolve, reject).finally(() => {
      active--;
      next();
    });
  };
  return (fn) => new Promise((resolve, reject) => {
    waiting.push({ fn, resolve, reject });
    next();
  });
}
const thumbLimit = limiter(2);
const audioLimit = limiter(2);

const probes = new Map();
/** ffprobe один раз на файл; input — що читати (для NAS — посилання на сам сервер). */
export async function probeCached(full, st, input = full) {
  const key = keyOf('probe', full, st);
  if (!probes.has(key)) {
    if (probes.size > 1000) probes.delete(probes.keys().next().value);
    probes.set(key, probe(input).catch((e) => {
      probes.delete(key);
      throw e;
    }));
  }
  return probes.get(key);
}

/* ---------- Обкладинки відео ---------- */

const thumbJobs = new Map();
/** Шлях до JPEG-кадру з відео (робиться один раз) або null, якщо кадр не вийшло дістати. */
export async function thumbFor(folder, rel) {
  if (folder.kind === 'photo') return photoJpeg(folder, rel, 'thumb');
  const { full, st, input } = await mediaFile(folder, rel);
  if (folder.kind !== 'video' || !ffmpegCaps().ffmpeg) return null;
  const key = keyOf('thumb', full, st);
  const out = cachePath(key, 'jpg');
  if (fresh(out)) return out;
  if (!thumbJobs.has(key)) {
    thumbJobs.set(key, thumbLimit(async () => {
      const info = await probeCached(full, st, input).catch(() => ({ duration: 0 }));
      const at = info.duration > 60 ? Math.min(info.duration * 0.1, 120) : info.duration / 3;
      await produce(out, (tmp) => ffmpeg(['-ss', at.toFixed(2), '-i', input, '-frames:v', '1', '-vf', "scale='min(480,iw)':-2", '-c:v', 'mjpeg', '-q:v', '5', '-update', '1', '-f', 'image2', tmp]));
      return out;
    }).catch(() => null).finally(() => thumbJobs.delete(key)));
  }
  return thumbJobs.get(key);
}

/* ---------- Фото ---------- */

const PHOTO_BOX = { thumb: 512, view: 2560 };
/**
 * JPEG з фото (робиться раз, лежить у кеші): thumb — для сітки, view — для перегляду (HEIC, TIFF, завеликі).
 * ffmpeg сам повертає знімок за EXIF (телефон тримали боком). null — не вийшло (пошкоджений файл, немає ffmpeg).
 */
export async function photoJpeg(folder, rel, size) {
  const { full, st, input } = await mediaFile(folder, rel);
  if (!ffmpegCaps().ffmpeg) return null;
  const key = keyOf(`photo${size}`, full, st);
  const out = cachePath(key, 'jpg');
  if (fresh(out)) return out;
  if (!thumbJobs.has(key)) {
    const box = PHOTO_BOX[size];
    thumbJobs.set(key, thumbLimit(async () => {
      await produce(out, (tmp) => ffmpeg(['-i', input, '-frames:v', '1',
        '-vf', `scale=w='min(${box},iw)':h='min(${box},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2`,
        '-c:v', 'mjpeg', '-q:v', size === 'thumb' ? '5' : '3', '-update', '1', '-f', 'image2', tmp]));
      return out;
    }).catch(() => null).finally(() => thumbJobs.delete(key)));
  }
  return thumbJobs.get(key);
}

/* ---------- Відео: як є, перепакувати чи перекодувати ---------- */

export const WEB_CONTAINER = ['mp4', 'm4v', 'mov', 'webm'];
const WEB_VCODEC = ['h264', 'vp8', 'vp9', 'av1'];
const WEB_ACODEC = ['aac', 'mp3', 'opus', 'vorbis'];

export function plan(ext, info) {
  const v = info.video;
  if (!v) return 'none';
  const audioOk = !info.audio || WEB_ACODEC.includes(info.audio.codec);
  // H.264 у 10 бітах чи 4:2:2 браузери не декодують — лише перекодувати
  const deep = v.codec === 'h264' && v.pix_fmt && !['yuv420p', 'yuvj420p'].includes(v.pix_fmt);
  if (deep) return 'transcode';
  if (WEB_CONTAINER.includes(ext) && WEB_VCODEC.includes(v.codec) && audioOk) return 'direct';
  if (v.codec === 'h264') return 'remux';
  return 'transcode';
}

/** Аргументи ffmpeg: remux — лише перепакувати, transcode — перекодувати до res (коротша сторона кадру). */
export function convertArgs(mode, full, info, tmp, res = config.videoRes) {
  const common = ['-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn', '-map_metadata', '-1'];
  const audioCopy = info.audio && ['aac', 'mp3'].includes(info.audio.codec);
  const audio = audioCopy ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '128k', '-ac', '2'];
  const video = mode === 'remux'
    ? ['-c:v', 'copy']
    : ['-vf', `scale=w='if(gte(iw,ih),-2,min(${res},trunc(iw/2)*2))':h='if(gte(iw,ih),min(${res},trunc(ih/2)*2),-2)'`,
      '-c:v', 'libx264', '-preset', config.videoPreset, '-crf', String(config.videoCrf), '-pix_fmt', 'yuv420p', '-profile:v', 'high'];
  return ['-fflags', '+genpts', '-i', full, ...common, ...video, ...audio, '-movflags', '+faststart', '-f', 'mp4', tmp];
}

const jobs = new Map(); // ключ кешу → { status, progress, error, seen, started }
let chain = Promise.resolve(); // відео готуються по одному, щоб не задушити домашній сервер
const lightJobs = new Set(); // музика — до двох одночасно
const ABANDONED_MS = 5 * 60 * 1000;

/**
 * Підготувати файл у кеш (out) — для перегляду в браузері чи для збереження офлайн.
 * Перший виклик ставить завдання в чергу, наступні повертають стан: { status: converting | failed, progress, queued, error }.
 * run(tmp, onTime) — сама робота (ffmpeg); heavy — відео, по одному; інакше — поруч, до двох.
 * Завдання, про яке 5 хвилин ніхто не питав, з черги прибирається, не почавшись.
 */
export function cacheJob({ key, out, run, duration = 0, heavy = true, label = '', failText = tr('Не вдалося підготувати файл') }) {
  let job = jobs.get(key);
  if (!job || (job.status === 'failed' && Date.now() - job.seen > 60000)) {
    job = { status: 'converting', progress: 0, error: '', seen: Date.now(), started: false };
    jobs.set(key, job);
    const work = async () => {
      if (Date.now() - job.seen > ABANDONED_MS) {
        jobs.delete(key);
        return;
      }
      job.started = true;
      const t0 = Date.now();
      await produce(out, (tmp) => run(tmp, (sec) => {
        if (duration > 0) job.progress = Math.min(0.99, sec / duration);
      }));
      jobs.delete(key);
      if (label) console.log(tr`  [диск] ${label} за ${Math.round((Date.now() - t0) / 1000)} с`);
    };
    const failed = (e) => {
      job.status = 'failed';
      job.error = failText;
      console.error(tr`  [диск] ${failText.toLowerCase()}${label ? ` (${label})` : ''}: ${e.message}`);
    };
    if (heavy) chain = chain.then(work).catch(failed);
    else {
      const p = audioLimit(work).catch(failed).finally(() => lightJobs.delete(p));
      lightJobs.add(p);
    }
  }
  job.seen = Date.now();
  return { status: job.status, progress: job.progress, queued: !job.started, error: job.error };
}

/**
 * Що потрібно, щоб подивитися відео: { status: ready | converting | failed, url, mode, progress, error, info }.
 * Підготовку запускає перший виклик; сторінка викликає знову, поки status — converting.
 */
export async function playVideo(folder, rel) {
  const { full, rel: clean, st, input } = await mediaFile(folder, rel);
  const ext = extOf(full);
  const caps = ffmpegCaps();
  let info = null;
  if (caps.ffmpeg) info = await probeCached(full, st, input).catch(() => null);
  const original = signedUrl('file', folder.id, clean);
  const about = { original, size: st.size, duration: info?.duration || 0, width: info?.video?.width || 0, height: info?.video?.height || 0 };
  const direct = { status: 'ready', mode: 'direct', url: original, ...about };
  // без ffmpeg покладаємося на розширення: MP4 і WebM здебільшого грають
  if (!info) return WEB_CONTAINER.includes(ext) ? direct : { status: 'failed', mode: 'none', error: tr('Щоб дивитися такі відео в браузері, на сервері потрібен ffmpeg.'), ...about };
  const mode = plan(ext, info);
  if (mode === 'direct') return direct;
  if (mode === 'none') return { status: 'failed', mode, error: tr('У файлі немає відеодоріжки'), ...about };
  if (mode === 'transcode' && !caps.video) return { status: 'failed', mode, error: tr('Щоб перетворити це відео, ffmpeg на сервері потрібен з кодеком libx264.'), ...about };

  const key = keyOf('play', full, st);
  const out = cachePath(key, 'mp4');
  if (fresh(out)) return { status: 'ready', mode, url: signedUrl('play', folder.id, clean), ...about };

  // хтось відкрив відео й пішов, не дочекавшись черги, — cacheJob не витрачатиме на нього час
  const job = cacheJob({
    key,
    out,
    duration: info.duration,
    label: `${mode === 'remux' ? tr('перепаковано') : tr`перетворено в ${config.videoRes}p`}: ${clean}`,
    failText: tr('Не вдалося підготувати відео'),
    run: (tmp, onTime) => ffmpeg(convertArgs(mode, input, info, tmp), onTime),
  });
  if (job.status === 'failed') return { status: 'failed', mode, error: job.error, ...about };
  return { status: 'converting', mode, progress: job.progress, queued: job.queued, ...about };
}

/** Готова копія відео з кешу (null — якщо її ще немає). */
export async function readyVideo(folder, rel) {
  const { full, st } = await mediaFile(folder, rel);
  const out = cachePath(keyOf('play', full, st), 'mp4');
  return fresh(out) ? out : null;
}

/* ---------- Музика ---------- */

const audioJobs = new Map();
/** Файл, який відтворить браузер: оригінал або M4A-копія (робиться, поки браузер чекає). */
export async function playableAudio(folder, rel, converted) {
  const { full, st, input } = await mediaFile(folder, rel);
  if (!converted) return full;
  if (!ffmpegCaps().audio) fail(415, tr('Щоб слухати такі файли, на сервері потрібен ffmpeg'));
  const key = keyOf('play', full, st);
  const out = cachePath(key, 'm4a');
  if (fresh(out)) return out;
  if (!audioJobs.has(key)) {
    audioJobs.set(key, audioLimit(() => produce(out, (tmp) => ffmpeg(['-i', input, '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', config.audioBitrate, '-ac', '2', '-movflags', '+faststart', '-f', 'mp4', tmp])))
      .finally(() => audioJobs.delete(key)));
  }
  await audioJobs.get(key);
  return out;
}

/** Файл для посилання /library/file/… (оригінал на диску; з NAS віддає openNasFile). */
export const originalFile = async (folder, rel) => (await mediaFile(folder, rel)).full;

/** Для тестів і вкладки «Цей пристрій»: скільки займає кеш. */
export function cacheSize() {
  try {
    return fs.readdirSync(CACHE_DIR).reduce((s, n) => s + fs.statSync(path.join(CACHE_DIR, n)).size, 0);
  } catch {
    return 0;
  }
}

/** Чи всі підготовки завершено (для тестів). */
export const libraryIdle = () => chain.then(() => Promise.all([...thumbJobs.values(), ...audioJobs.values(), ...lightJobs].map((p) => p.catch(() => {}))));
