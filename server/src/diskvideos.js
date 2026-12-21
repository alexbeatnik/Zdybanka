/**
 * «Додати до моїх відео»: фільм з папки на диску (локальної, USB чи мережевої) стає звичайним відео людини —
 * зі своєю сторінкою, коментарями, вподобайками й обміном з друзями.
 *
 * Сервер робить власну копію: стискає до VIDEO_RES (H.264 у MP4), як і завантажене відео, а компактне H.264
 * лише перепаковує. Поки копія готується, відео має статус importing і вже є в списку. Копії готуються
 * по одній; після перезапуску сервера недороблене продовжується. Звідки взято — у таблиці disk_videos.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { q } from './db.js';
import { config, UPLOAD_DIR } from './config.js';
import { ffmpegCaps } from './media.js';
import { now, fail, removeUpload } from './util.js';
import { isSmb } from './smb.js';
import {
  getFolder, mediaFile, openNasFile, probeCached, plan, convertArgs, ffmpeg, thumbFor, limiter, cleanRel, extOf, WEB_CONTAINER,
} from './library.js';
import { publishVideo } from './p2p/share.js';
import { tr } from './i18n.js';

const newName = (dir, ext) => `${dir}/${crypto.randomBytes(16).toString('hex')}${ext}`;
const progress = new Map(); // id відео → 0…1, поки копія готується
// id відео → токен його поточного завдання. SQLite віддає номер видаленого запису наступному, тож завдання
// для відео, яке видалили посеред імпорту, інакше записало б свій файл у нове відео з тим самим id
const jobs = new Map();
const one = limiter(1); // по одному: домашньому серверу важко стискати кілька фільмів разом

/** Відео людини, додане з цього файлу (якщо вже додавала): { id, status } або null. */
export function myDiskVideo(userId, folderId, rel) {
  let clean;
  try {
    clean = cleanRel(rel);
  } catch {
    return null;
  }
  return q.get(`SELECT v.id, v.status FROM disk_videos d JOIN videos v ON v.id = d.video_id
    WHERE d.user_id = ? AND d.folder_id = ? AND d.path = ? ORDER BY v.id DESC LIMIT 1`, userId, folderId, clean) || null;
}

/** Скільки копії вже готово (0…1) або null, якщо зараз не готується. */
export const importProgress = (id) => (progress.has(id) ? progress.get(id) : null);

const probeOf = (f) => (ffmpegCaps().ffmpeg ? probeCached(f.full, f.st, f.input).catch(() => null) : Promise.resolve(null));

/**
 * Як робити копію: transcode — стиснути, remux — лише перепакувати компактне H.264 в MP4,
 * copy — взяти файл як є (браузер його й так відтворить, а стиснути нічим).
 */
function modeOf(f, info) {
  const ext = extOf(f.full);
  const caps = ffmpegCaps();
  if (!info) {
    if (WEB_CONTAINER.includes(ext)) return 'copy';
    fail(400, tr('Щоб додати таке відео, на сервері потрібен ffmpeg'));
  }
  const base = plan(ext, info); // direct | remux | transcode | none
  if (base === 'none') fail(400, tr('У файлі немає відеодоріжки'));
  const short = Math.min(info.video.width, info.video.height);
  const kbps = info.bitrate / 1000;
  // компактне H.264 лише копіюється — але не в 10 бітах чи 4:4:4 (plan дає transcode): таке більшість пристроїв не відтворить
  const small = base !== 'transcode' && info.video.codec === 'h264' && short > 0 && short <= config.videoRes && (!kbps || kbps <= config.videoMaxKbps);
  if (small) return base === 'direct' && ['mp4', 'm4v'].includes(ext) ? 'copy' : 'remux';
  if (caps.video) return 'transcode';
  if (base === 'direct') return 'copy';
  if (base === 'remux') return 'remux';
  fail(400, tr('Щоб додати таке відео, на сервері потрібен ffmpeg з кодеком libx264'));
}

/** Файл як є: з локальної папки — копією, з мережевого диска — потоком. */
export async function copyOriginal(folder, f, tmp) {
  if (!isSmb(folder.path)) {
    fs.copyFileSync(f.full, tmp);
    return;
  }
  const nas = await openNasFile(folder, f.rel);
  if (!nas.size) {
    nas.close();
    fs.writeFileSync(tmp, '');
    return;
  }
  // потік закривається сам, а з ним і файл на NAS
  await pipeline(nas.stream(0, nas.size - 1), fs.createWriteStream(tmp));
}

/**
 * Додати відео з диска до своїх. Повертає { video, created }: якщо людина вже додала цей файл,
 * повертається те саме відео (а якщо копію тоді не вдалося зробити — вона готується знову).
 */
export async function addDiskVideo(user, folder, rel) {
  if (folder.kind !== 'video') fail(400, tr('Це папка з музикою'));
  const f = await mediaFile(folder, rel);
  const info = await probeOf(f);
  const had = myDiskVideo(user.id, folder.id, f.rel);
  if (had && had.status !== 'failed') return { video: q.get('SELECT * FROM videos WHERE id = ?', had.id), created: false };
  modeOf(f, info); // що з файлом не так — кажемо одразу, а не через кілька хвилин
  if (had) {
    q.run("UPDATE videos SET status = 'importing' WHERE id = ?", had.id);
    start(had.id);
    return { video: q.get('SELECT * FROM videos WHERE id = ?', had.id), created: false };
  }
  const title = path.basename(f.rel).replace(/\.[^.]+$/, '').slice(0, 200) || 'Без назви'; // i18n-skip
  const { id } = q.run(`INSERT INTO videos(owner_id, title, description, file, thumb, duration, created_at, status, size)
    VALUES (?, ?, '', '', NULL, ?, ?, 'importing', 0)`, user.id, title, info?.duration || 0, now());
  q.run('INSERT INTO disk_videos(video_id, user_id, folder_id, path) VALUES (?, ?, ?, ?)', id, user.id, folder.id, f.rel);
  start(id);
  return { video: q.get('SELECT * FROM videos WHERE id = ?', id), created: true };
}

/**
 * Почати копію для відео id. Кожне завдання має свій токен: нове (для нового відео з тим самим id) робить
 * попереднє застарілим, і те вже нічого не запише.
 */
function start(id) {
  const row = q.get('SELECT folder_id, path FROM disk_videos WHERE video_id = ?', id);
  const job = { token: crypto.randomUUID(), folder: row?.folder_id, path: row?.path };
  const was = jobs.get(id);
  // те саме відео вже готується (той самий файл) — друге завдання ні до чого
  if (was && was.folder === job.folder && was.path === job.path && liveRow(id, was)) return;
  jobs.set(id, job);
  progress.set(id, 0);
  const mine = () => jobs.get(id) === job;
  one(() => work(id, job, mine))
    .catch((e) => {
      if (!mine()) return;
      console.error(tr`  [диск] не вдалося додати відео #${id} до своїх: ${e.message}`);
      q.run("UPDATE videos SET status = 'failed' WHERE id = ? AND status = 'importing'", id);
    })
    .finally(() => {
      if (!mine()) return;
      jobs.delete(id);
      progress.delete(id);
    });
}

/** Запис відео id досі той, для якого запущено завдання job: імпортується й узятий з того самого файлу. */
const liveRow = (id, job) => !!q.get(`SELECT 1 FROM videos v JOIN disk_videos d ON d.video_id = v.id
  WHERE v.id = ? AND v.status = 'importing' AND d.folder_id = ? AND d.path = ?`, id, job.folder, job.path);

async function work(id, job, mine) {
  if (!mine() || !liveRow(id, job)) return; // відео видалили, поки воно чекало
  const row = { folder_id: job.folder, path: job.path };
  const folder = getFolder(row.folder_id);
  const f = await mediaFile(folder, row.path);
  const info = await probeOf(f);
  const mode = modeOf(f, info);
  const duration = info?.duration || 0;
  const file = newName('videos', mode === 'copy' ? `.${extOf(f.full)}` : '.mp4');
  const out = path.join(UPLOAD_DIR, file);
  const tmp = `${out}.part`;
  const t0 = Date.now();
  try {
    if (mode === 'copy') await copyOriginal(folder, f, tmp);
    else {
      await ffmpeg(convertArgs(mode, f.input, info, tmp, config.videoRes), (sec) => {
        if (duration > 0 && mine()) progress.set(id, Math.min(0.99, sec / duration));
      });
    }
    fs.renameSync(tmp, out);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  let thumb = null;
  const shot = await thumbFor(folder, f.rel).catch(() => null);
  if (shot) {
    thumb = newName('thumbs', '.jpg');
    fs.copyFileSync(shot, path.join(UPLOAD_DIR, thumb));
  }
  // запис має бути досі тим самим: не видаленим і не новим відео з тим самим id
  const changed = mine() && liveRow(id, job) && q.run(`UPDATE videos SET file = ?, thumb = COALESCE(thumb, ?), size = ?, status = 'ready',
      duration = CASE WHEN duration > 0 THEN duration ELSE ? END WHERE id = ? AND status = 'importing'`,
  file, thumb, fs.statSync(out).size, duration, id).changes;
  if (!changed) {
    // видалили (чи замінили іншим відео), поки готувалося
    removeUpload(file);
    if (thumb) removeUpload(thumb);
    return;
  }
  console.log(tr`  [диск] «${path.basename(f.rel)}» додано до своїх відео за ${Math.round((Date.now() - t0) / 1000)} с`);
  // друзям з інших вузлів — як і завантажене відео
  publishVideo(id).catch((e) => console.error(tr('P2P: відео не записалося в журнал:'), e));
}

/** Після перезапуску: доробити копії, що готувалися. */
export function resumeDiskVideos() {
  for (const { id } of q.all("SELECT id FROM videos WHERE status = 'importing' ORDER BY id")) {
    if (q.get('SELECT 1 FROM disk_videos WHERE video_id = ?', id)) start(id);
    else q.run("UPDATE videos SET status = 'failed' WHERE id = ?", id);
  }
}
