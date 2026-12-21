/**
 * Музика з диска одним списком.
 *
 * Під час запуску сервера, після додавання папки з музикою й раз на 6 годин сервер обходить усі такі
 * папки й складає один список треків. Виконавця, назву, альбом і тривалість бере з тегів файлу (ffprobe),
 * а якщо тегів немає — з назви файлу й папки: «Океан Ельзи/01 - Обійми.mp3» → Океан Ельзи — Обійми.
 *
 * Обхід іде у два кроки. Спершу сервер лише перелічує файли (для мережевого диска з тисячами пісень це
 * секунди), і список одразу видно — з назвами з імен файлів. Потім у фоні читаються теги, і назви
 * уточнюються. Прочитане зберігається в базі (library_tracks): після перезапуску список готовий одразу,
 * а читаються лише нові й змінені файли.
 *
 * Сам список тримається в пам’яті вже відсортованим, тож пошук і гортання не чіпають ні базу, ні диск.
 * Якщо диск від’єднано, його треки лишаються в списку: зникнуть, лише коли обхід побачить, що файлів немає.
 */
import fs from 'node:fs';
import path from 'node:path';
import { q, tx } from './db.js';
import { ffmpegCaps, probeTags } from './media.js';
import { EXT, HIDDEN, DIRECT_AUDIO, collator, extOf, folderList, signedUrl, trackName, limiter, inputOf, diskTurn } from './library.js';
import { isSmb, smbList } from './smb.js';
import { tr } from './i18n.js';

const RESCAN_MS = 6 * 3600 * 1000;
const MAX_TRACKS = 200000;
const MAX_DEPTH = 30;

const scan = { running: false, found: 0, to_read: 0, read: 0, started_at: 0, finished_at: 0 };
let index = []; // відсортований список треків з усіх папок
let pending = null; // поточний обхід
let again = false; // попросили обійти ще раз, поки обхід ішов
let started = false;

/* ---------- Теги ---------- */

/**
 * Текст тегу без нулів і пробілів по краях. Старі MP3 часто мають теги в cp1251, які доходять сюди
 * як Latin-1 — «Îêåàí Åëüçè»; такі рядки перекодовуються в кирилицю. Звичайні «Café» чи «Größe» не чіпаються:
 * у зіпсованому рядку майже всі літери — символи з верхньої половини Latin-1.
 */
export function fixText(v) {
  const s = String(v ?? '').replace(/\0/g, '').trim();
  if (!/^[\x00-\xff]*$/.test(s)) return s;
  const high = (s.match(/[\xa0-\xff]/g) || []).length;
  const letters = (s.match(/[A-Za-z\xa0-\xff]/g) || []).length;
  if (letters < 4 || high < letters * 0.6) return s;
  const fixed = new TextDecoder('windows-1251').decode(Uint8Array.from(s, (c) => c.charCodeAt(0)));
  return /[а-яіїєґ]{2}/i.test(fixed) ? fixed : s;
}

/** «Release - Topic» — так YouTube підписує автоматичні канали виконавців. */
const cleanArtist = (s) => fixText(s).replace(/\s+-\s+Topic$/i, '');

async function readTags(full) {
  const { duration, tags } = await probeTags(full);
  return {
    artist: cleanArtist(tags.artist || tags.album_artist || tags.albumartist || ''),
    title: fixText(tags.title || ''),
    album: fixText(tags.album || ''),
    track: parseInt(tags.track || tags.tracknumber || '', 10) || 0,
    duration,
  };
}

/* ---------- Список ---------- */

function entry(folder, row) {
  const name = path.posix.basename(row.path);
  const dir = path.posix.dirname(row.path);
  const parent = dir === '.' ? folder.name : path.posix.basename(dir);
  const guess = trackName(name, parent);
  const artist = row.artist || guess.artist;
  const title = row.title || guess.title;
  const album = row.album || (dir === '.' ? '' : parent);
  return {
    fid: folder.id,
    path: row.path,
    ext: extOf(name),
    artist,
    title,
    album,
    track: row.track,
    duration: row.duration,
    hay: `${artist} ${title} ${album} ${row.path}`.toLowerCase(),
  };
}

const byArtist = (a, b) => collator.compare(a.artist, b.artist) || collator.compare(a.album, b.album)
  || a.track - b.track || collator.compare(a.title, b.title) || collator.compare(a.path, b.path);

/** Перебудувати список у пам’яті з бази. */
function rebuild() {
  const folders = new Map(folderList('audio').map((f) => [f.id, f]));
  const list = [];
  for (const row of q.all('SELECT * FROM library_tracks')) {
    const f = folders.get(row.folder_id);
    if (f) list.push(entry(f, row));
  }
  index = list.sort(byArtist);
}

let rebuildTimer = null;
/** Поки читаються теги, список оновлюється не частіше ніж раз на 2 секунди. */
function rebuildSoon() {
  if (rebuildTimer) return;
  rebuildTimer = setTimeout(() => {
    rebuildTimer = null;
    rebuild();
  }, 2000);
  rebuildTimer.unref();
}

/* ---------- Обхід папок ---------- */

/** Усі аудіофайли в папці на NAS — так само, як listFiles; full — що читати ffprobe. */
async function listNas(folder, limit) {
  const files = [];
  let ok = true;
  const walk = async (rel, depth) => {
    if (depth > MAX_DEPTH || files.length >= limit) return;
    let list;
    try {
      list = await smbList(folder, rel);
    } catch {
      ok = false;
      return;
    }
    for (const e of list) {
      if (HIDDEN.test(e.name) || files.length >= limit) continue;
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.dir) await walk(childRel, depth + 1);
      else if (EXT.audio.includes(extOf(e.name))) files.push({ rel: childRel, full: inputOf(folder, childRel), size: e.size, mtime: Math.floor(e.mtimeMs / 1000) });
    }
  };
  await walk('', 0);
  return { files, ok };
}

/** Усі аудіофайли в папці: [{ rel, full, size, mtime }]; ok — false, якщо щось прочитати не вдалося. */
async function listFiles(folder, limit) {
  if (isSmb(folder.path)) return listNas(folder, limit);
  let root;
  try {
    root = await fs.promises.realpath(folder.path);
  } catch {
    return { files: [], ok: false };
  }
  const files = [];
  const visited = new Set();
  let ok = true;
  const walk = async (dir, rel, depth) => {
    if (depth > MAX_DEPTH || visited.has(dir) || files.length >= limit) return;
    visited.add(dir);
    let list;
    try {
      await diskTurn(); // хтось відкриває папку чи файл — спершу він
      list = await fs.promises.readdir(dir, { withFileTypes: true });
    } catch {
      ok = false;
      return;
    }
    for (const e of list) {
      if (HIDDEN.test(e.name) || files.length >= limit) continue;
      const full = path.join(dir, e.name);
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      let real = full;
      let st = null;
      try {
        if (e.isSymbolicLink()) {
          // посилання — лише якщо веде всередину цієї ж папки
          real = await fs.promises.realpath(full);
          if (real !== root && !real.startsWith(root + path.sep)) continue;
        }
        if (e.isDirectory() || (e.isSymbolicLink() && (await fs.promises.stat(real)).isDirectory())) {
          await walk(real, childRel, depth + 1);
          continue;
        }
        if (!EXT.audio.includes(extOf(e.name))) continue;
        await diskTurn();
        st = await fs.promises.stat(real);
      } catch {
        continue;
      }
      if (st.isFile()) files.push({ rel: childRel, full: real, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) });
    }
  };
  await walk(root, '', 0);
  return { files, ok };
}

const probeLimit = limiter(4);

async function scanFolder(folder, budget) {
  const { files, ok } = await listFiles(folder, budget);
  if (!ok && !files.length) return 0; // диск від’єднано — старий список лишається
  const known = new Map(q.all('SELECT id, path, size, mtime FROM library_tracks WHERE folder_id = ?', folder.id).map((r) => [r.path, r]));
  const seen = new Set();
  tx(() => {
    for (const f of files) {
      seen.add(f.rel);
      const old = known.get(f.rel);
      if (!old) q.run('INSERT INTO library_tracks(folder_id, path, size, mtime) VALUES (?, ?, ?, ?)', folder.id, f.rel, f.size, f.mtime);
      else if (old.size !== f.size || old.mtime !== f.mtime) q.run('UPDATE library_tracks SET size = ?, mtime = ?, tagged = 0 WHERE id = ?', f.size, f.mtime, old.id);
    }
    // зниклі файли прибираємо, лише якщо папку вдалося прочитати всю
    if (ok) for (const [rel, r] of known) if (!seen.has(rel)) q.run('DELETE FROM library_tracks WHERE id = ?', r.id);
  });
  rebuild();

  if (!ffmpegCaps().ffmpeg) return files.length; // без ffprobe — назви з імен файлів
  const untagged = q.all('SELECT id, path FROM library_tracks WHERE folder_id = ? AND tagged = 0', folder.id);
  scan.to_read += untagged.length;
  const full = new Map(files.map((f) => [f.rel, f.full]));
  await Promise.all(untagged.map((r) => probeLimit(async () => {
    let t = { artist: '', title: '', album: '', track: 0, duration: 0 };
    try {
      await diskTurn();
      t = await readTags(full.get(r.path) || inputOf(folder, r.path));
    } catch {} // не прочиталося — лишаються назви з імені файлу
    q.run('UPDATE library_tracks SET tagged = 1, artist = ?, title = ?, album = ?, track = ?, duration = ? WHERE id = ?',
      t.artist, t.title, t.album, t.track, t.duration, r.id);
    scan.read++;
    rebuildSoon();
  })));
  return files.length;
}

async function scanAll() {
  Object.assign(scan, { running: true, found: 0, to_read: 0, read: 0, started_at: Date.now() });
  const t0 = Date.now();
  try {
    let budget = MAX_TRACKS;
    for (const folder of folderList('audio')) {
      try {
        const n = await scanFolder(folder, budget);
        scan.found += n;
        budget = Math.max(0, budget - n);
      } catch (e) {
        console.error(tr`  [диск] не вдалося обійти «${folder.name}»:`, e.message);
      }
    }
  } finally {
    clearTimeout(rebuildTimer);
    rebuildTimer = null;
    rebuild();
    Object.assign(scan, { running: false, finished_at: Date.now() });
  }
  if (scan.read) console.log(tr`  [диск] музика: ${index.length} треків, теги прочитано для ${scan.read} за ${Math.round((Date.now() - t0) / 1000)} с`);
}

/** Обійти папки з музикою зараз (якщо обхід уже йде — ще раз після нього). */
export function rescanMusic() {
  started = true;
  if (pending) {
    again = true;
    return pending;
  }
  pending = (async () => {
    do {
      again = false;
      await scanAll();
    } while (again);
  })().finally(() => {
    pending = null;
  });
  return pending;
}

/** Під час запуску сервера: список з бази — одразу, обхід — у фоні, потім раз на 6 годин. */
export function startMusic() {
  if (started) return;
  started = true;
  rebuild();
  rescanMusic();
  setInterval(rescanMusic, RESCAN_MS).unref();
}

/** Папку прибрано — її треки бази вже видалила (ON DELETE CASCADE). */
export const forgetMusicFolder = () => rebuild();

export const musicIdle = () => pending || Promise.resolve();

export function musicState() {
  const counts = {};
  for (const t of index) counts[t.fid] = (counts[t.fid] || 0) + 1;
  return { tracks: index.length, counts, scan: { ...scan } };
}

const pub = (t) => ({
  id: `l${t.fid}:${t.path}`,
  folder: t.fid,
  path: t.path,
  artist: t.artist,
  title: t.title,
  album: t.album,
  duration: t.duration,
  ext: t.ext,
  url: signedUrl(DIRECT_AUDIO.includes(t.ext) ? 'file' : 'play', t.fid, t.path),
});

/** Теги одного треку зі списку: { artist, title, album, duration } або null, якщо його ще не прочитано. */
export function trackInfo(fid, rel) {
  const t = index.find((x) => x.fid === fid && x.path === rel);
  return t ? { artist: t.artist, title: t.title, album: t.album, track: t.track, duration: t.duration } : null;
}

/** Сторінка списку: пошук за словами (виконавець, назва, альбом, шлях); shuffle — випадкові треки. */
export function musicList({ q: query = '', offset = 0, limit = 200, shuffle = false } = {}) {
  if (!started) startMusic();
  const words = String(query).toLowerCase().split(/\s+/).filter(Boolean).slice(0, 8);
  const list = words.length ? index.filter((t) => words.every((w) => t.hay.includes(w))) : index;
  let items;
  if (shuffle) {
    const pool = list.slice();
    const n = Math.min(limit, pool.length);
    for (let i = 0; i < n; i++) {
      const j = i + Math.floor(Math.random() * (pool.length - i));
      [pool[i], pool[j]] = [pool[j], pool[i]];
    }
    items = pool.slice(0, n);
  } else items = list.slice(offset, offset + limit);
  return {
    count: list.length,
    total: index.length,
    items: items.map(pub),
    scan: { running: scan.running, found: scan.found, read: scan.read, to_read: scan.to_read },
  };
}
