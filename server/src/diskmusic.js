/**
 * «Додати до моєї музики»: пісня з папки на диску (локальної, USB чи NAS) стає звичайним треком у «Моїй музиці» —
 * грає й без диска, на інших пристроях людини і в друзів, її можна поширити в дописі чи надіслати в повідомленні.
 *
 * Сервер копіює файл у свої завантаження й далі поводиться з ним, як із завантаженим: великий (FLAC, WAV,
 * MP3 320) стискає у фоні в AAC (AUDIO_BITRATE), компактний лишає як є. Формати, яких браузер не грає (WMA, APE…),
 * спершу перетворюються в M4A. Копія одна на файл: хто додасть ту саму пісню другим, отримує той самий трек.
 * Звідки взято — у таблиці disk_audios.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { q, tx } from './db.js';
import { config, UPLOAD_DIR } from './config.js';
import { ffmpegCaps, enqueue, initialStatus } from './media.js';
import { now, fail } from './util.js';
import { mediaFile, playableAudio, trackName, DIRECT_AUDIO, extOf, cleanRel } from './library.js';
import { trackInfo } from './music.js';
import { copyOriginal } from './diskvideos.js';
import { publishAudio, shareAdds } from './p2p/share.js';
import { tr } from './i18n.js';

const logP2p = (e) => console.error(tr('P2P: музика не записалася в журнал:'), e);
const busy = new Map(); // «папка:шлях» → копія, що робиться зараз (подвійне натискання не робить двох)

/** Трек, уже зроблений з цього файлу (будь-ким), або null. */
function copyOf(folderId, rel) {
  return q.get(`SELECT a.* FROM disk_audios d JOIN audios a ON a.id = d.audio_id
    WHERE d.folder_id = ? AND d.path = ? ORDER BY a.id DESC LIMIT 1`, folderId, rel) || null;
}

/** Які з цих файлів папки вже в «Моїй музиці» людини: Set шляхів. */
export function myDiskTracks(userId, folderId, paths) {
  if (!paths.length) return new Set();
  return new Set(q.all(`SELECT d.path FROM disk_audios d JOIN user_audios ua ON ua.audio_id = d.audio_id
    WHERE ua.user_id = ? AND d.folder_id = ? AND d.path IN (SELECT value FROM json_each(?))`, userId, folderId, JSON.stringify(paths)).map((r) => r.path));
}

/** Те саме для списку з усіх папок: Set рядків «папка:шлях». */
export function myDiskTrackKeys(userId) {
  return new Set(q.all(`SELECT d.folder_id, d.path FROM disk_audios d JOIN user_audios ua ON ua.audio_id = d.audio_id
    WHERE ua.user_id = ?`, userId).map((r) => `${r.folder_id}:${r.path}`));
}

/**
 * Додати пісню з диска до своєї музики. Повертає { audio, created }: якщо копія вже є (хтось додав раніше),
 * людина просто отримує той самий трек.
 */
export async function addDiskTrack(user, folder, rel) {
  if (folder.kind !== 'audio') fail(400, tr('Це папка з відео'));
  const f = await mediaFile(folder, rel);
  const key = `${folder.id}:${f.rel}`;
  if (busy.has(key)) await busy.get(key).catch(() => {});
  const had = copyOf(folder.id, f.rel);
  if (had) {
    const added = q.run('INSERT OR IGNORE INTO user_audios(user_id, audio_id, added_at) VALUES (?, ?, ?)', user.id, had.id, now()).changes;
    if (added) shareAdds().catch(logP2p);
    return { audio: had, created: false };
  }
  const job = make(user, folder, f);
  busy.set(key, job);
  try {
    return { audio: await job, created: true };
  } finally {
    busy.delete(key);
  }
}

async function make(user, folder, f) {
  const ext = extOf(f.full);
  const playable = DIRECT_AUDIO.includes(ext);
  if (!playable && !ffmpegCaps().audio) fail(400, tr('Щоб додати такий файл, на сервері потрібен ffmpeg'));
  if (f.st.size > config.maxAudioMB * 1024 * 1024 && !ffmpegCaps().audio) fail(413, tr`Файл більший за ${config.maxAudioMB} МБ`);
  const tags = trackInfo(folder.id, f.rel);
  const parent = path.posix.basename(path.posix.dirname(`/${f.rel}`)) || folder.name;
  const named = trackName(path.posix.basename(f.rel), parent);
  const artist = (tags?.artist || named.artist || 'Невідомий виконавець').slice(0, 200); // i18n-skip
  const title = (tags?.title || named.title || 'Без назви').slice(0, 200); // i18n-skip

  // файл, який браузер не відтворить, — уже готовою M4A-копією (та сама, що для слухання з диска)
  const src = playable ? null : await playableAudio(folder, f.rel, true);
  const file = `audio/${crypto.randomBytes(16).toString('hex')}.${playable ? ext : 'm4a'}`;
  const out = path.join(UPLOAD_DIR, file);
  const tmp = `${out}.part`;
  fs.mkdirSync(path.dirname(out), { recursive: true });
  try {
    if (src) fs.copyFileSync(src, tmp);
    else await copyOriginal(folder, f, tmp);
    fs.renameSync(tmp, out);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
  const t = now();
  const id = tx(() => {
    const aid = q.run('INSERT INTO audios(owner_id, artist, title, file, duration, created_at, status, size, album, track_no) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      user.id, artist, title, file, Math.max(0, tags?.duration || 0), t, initialStatus('audio'), fs.statSync(out).size,
      (tags?.album || '').slice(0, 200), tags?.track || 0).id;
    q.run('INSERT INTO user_audios(user_id, audio_id, added_at) VALUES (?, ?, ?)', user.id, aid, t);
    q.run('INSERT INTO disk_audios(audio_id, folder_id, path) VALUES (?, ?, ?)', aid, folder.id, cleanRel(f.rel));
    return aid;
  });
  console.log(tr`  [диск] «${path.basename(f.rel)}» додано до своєї музики`);
  // далі — як завантажений трек: стиснення у фоні й друзям з інших вузлів
  enqueue('audio', id);
  publishAudio(id).catch(logP2p);
  return q.get('SELECT * FROM audios WHERE id = ?', id);
}
