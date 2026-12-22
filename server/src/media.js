/**
 * Стиснення відео та аудіо через ffmpeg.
 *
 * Файл приймається одразу (статус 'queued'), а стискається у фоні по одному,
 * з низьким пріоритетом процесу, щоб домашній сервер не «задихався».
 * Відео → MP4 (H.264 360p: коротша сторона ≤ 360 px, AAC 96k), аудіо → M4A (AAC 128k).
 * Результат замінює оригінал, лише якщо він помітно менший (або якщо оригінал
 * у форматі, який браузери не відтворюють). Старий файл видаляється через 30 хв,
 * щоб не обірвати тих, хто саме його слухає чи дивиться.
 * Без ffmpeg усе працює як раніше — файли просто зберігаються як є.
 */
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { config, UPLOAD_DIR } from './config.js';
import { q, getSetting, setSetting } from './db.js';
import { now, removeUpload } from './util.js';
import { tr } from './i18n.js';

export const FFMPEG = process.env.FFMPEG_PATH || 'ffmpeg';
const FFPROBE = process.env.FFPROBE_PATH || 'ffprobe';
const KEEP_OLD_SEC = 30 * 60;

let caps = null;
const NO_CAPS = { ffmpeg: false, video: false, audio: false, hw: '', version: '' };

/**
 * Апаратний кодер H.264 телефона (MediaCodec, є лише в ffmpeg для Android) — для перегляду на льоту: швидко й без
 * нагріву. pix_fmt — формат кадру, який кодер приймає (nv12 чи yuv420p). Синхронний режим MediaCodec у ffmpeg з MP4
 * не працює (кодер зупиняється після кількох кадрів), тож лише асинхронний, а moov пишеться після першого кадру.
 */
export function h264HwArgs(pixFmt, kbps) {
  return ['-c:v', 'h264_mediacodec', '-ndk_async', '1', '-pix_fmt', pixFmt, '-b:v', `${kbps}k`, '-bitrate_mode', 'vbr', '-g', '60', '-bf', '0'];
}
export const HW_MOVFLAGS = '+delay_moov';

/** Чи справді кодер працює на цьому пристрої: пробна секунда відео в той самий фрагментований MP4, що й для перегляду. */
function hwWorks(pixFmt) {
  const w = 320;
  const h = 240;
  const r = spawnSync(FFMPEG, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', 'rawvideo', '-pix_fmt', 'yuv420p', '-s', `${w}x${h}`, '-r', '25',
    '-i', 'pipe:0', ...h264HwArgs(pixFmt, 1000), '-f', 'mp4', '-movflags', `frag_keyframe+empty_moov+default_base_moof${HW_MOVFLAGS}`, 'pipe:1'],
  { input: Buffer.alloc(w * h * 1.5 * 25, 128), timeout: 20000, maxBuffer: 16 * 1024 * 1024 });
  return r.status === 0 && !!r.stdout && r.stdout.includes('moof');
}

/** Апаратний кодер зламався на справжньому відео — до перезапуску сервера лише libx264. */
export function hwFailed() {
  if (caps?.hw) console.error(tr('  ⚠ Апаратний кодер H.264 не впорався — далі відео перекодовує libx264'));
  if (caps) caps.hw = '';
}

/** Що вміє стиснення завантажених файлів: ffmpegCaps(), якщо його не вимкнено (MEDIA_COMPRESS=0). */
export const mediaCaps = () => (config.compress ? ffmpegCaps() : NO_CAPS);

/** Що вміє встановлений ffmpeg (перевіряється один раз). Медіатеці з диска він потрібен і без стиснення. */
export function ffmpegCaps() {
  if (caps) return caps;
  caps = { ...NO_CAPS };
  try {
    const enc = spawnSync(FFMPEG, ['-hide_banner', '-encoders'], { encoding: 'utf8', timeout: 15000 });
    const probe = spawnSync(FFPROBE, ['-version'], { encoding: 'utf8', timeout: 15000 });
    if (enc.status === 0 && probe.status === 0) {
      caps.ffmpeg = true;
      caps.version = (probe.stdout.match(/version (\S+)/) || [])[1] || '';
      const has = (name) => new RegExp(`^\\s*\\S+\\s+${name}\\s`, 'm').test(enc.stdout);
      caps.audio = has('aac');
      caps.video = caps.audio && has('libx264');
      if (caps.video && has('h264_mediacodec') && process.env.VIDEO_HW !== '0') caps.hw = ['nv12', 'yuv420p'].find(hwWorks) || '';
    }
  } catch {}
  return caps;
}

export const compressionEnabled = (kind) => !!mediaCaps()[kind];

const abs = (rel) => path.join(UPLOAD_DIR, rel);
const newName = (dir, ext) => `${dir}/${crypto.randomBytes(16).toString('hex')}${ext}`;
const sizeOf = (rel) => {
  try {
    return fs.statSync(abs(rel)).size;
  } catch {
    return 0;
  }
};

/** Запуск ffmpeg/ffprobe з низьким пріоритетом; повертає stdout (raw — як Buffer). */
function run(cmd, args, raw = false) {
  return new Promise((resolve, reject) => {
    const p = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    try {
      os.setPriority(p.pid, 15);
    } catch {}
    const out = [];
    let err = '';
    p.stdout.on('data', (d) => { out.push(d); });
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.on('error', reject);
    p.on('close', (code) => (code === 0 ? resolve(raw ? Buffer.concat(out) : Buffer.concat(out).toString()) : reject(new Error(tr`${path.basename(cmd)} завершився з кодом ${code}: ${err.trim().split('\n').slice(-3).join(' | ')}`))));
  });
}

export async function probe(file) {
  const out = await run(FFPROBE, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file]);
  const j = JSON.parse(out);
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && !(s.disposition && s.disposition.attached_pic));
  const a = (j.streams || []).find((s) => s.codec_type === 'audio');
  const fmt = j.format || {};
  // доріжки для вбудованого плеєра: який звук (мова, назва) і які субтитри є у файлі
  const track = (s) => ({ codec: s.codec_name || '', lang: s.tags?.language || '', title: s.tags?.title || '', default: !!s.disposition?.default, forced: !!s.disposition?.forced });
  const of = (type) => (j.streams || []).filter((s) => s.codec_type === type);
  return {
    duration: Number(fmt.duration) || 0,
    bitrate: Number(fmt.bit_rate) || 0,
    format: fmt.format_name || '',
    start: Number(fmt.start_time) || 0,
    video: v ? { codec: v.codec_name, width: v.width || 0, height: v.height || 0, profile: v.profile || '', level: Number(v.level) || 0, pix_fmt: v.pix_fmt || '' } : null,
    audio: a ? { codec: a.codec_name, bitrate: Number(a.bit_rate) || 0 } : null,
    audios: of('audio').map((s) => ({ ...track(s), channels: s.channels || 0, profile: s.profile || '' })),
    subs: of('subtitle').map(track),
  };
}

/** Теги й тривалість аудіофайлу: { duration, tags } (назви тегів — малими літерами: artist, title, album, track…). */
export async function probeTags(file) {
  const out = await run(FFPROBE, ['-v', 'error', '-print_format', 'json=string_validation=ignore', '-select_streams', 'a:0',
    '-show_entries', 'format=duration:format_tags:stream_tags', file], true);
  // старі теги ID3v1 ffprobe віддає байтами як є (часто cp1251), тож JSON читається побайтово,
  // а кожен тег — як UTF-8, якщо це UTF-8, інакше лишається байтами (кодування вгадує music.js)
  const j = JSON.parse(out.toString('latin1'));
  const utf8 = new TextDecoder('utf-8', { fatal: true });
  const text = (v) => {
    const bytes = Buffer.from(String(v), 'latin1');
    try {
      return utf8.decode(bytes);
    } catch {
      return bytes.toString('latin1');
    }
  };
  const tags = {};
  // MP3, FLAC, M4A тримають теги у файлі, OGG й Opus — у доріжці
  for (const src of [j.format?.tags, j.streams?.[0]?.tags]) {
    for (const [k, v] of Object.entries(src || {})) tags[k.toLowerCase()] ??= text(v);
  }
  return { duration: Number(j.format?.duration) || 0, tags };
}

function scheduleDelete(rel) {
  if (rel) q.run('INSERT OR REPLACE INTO pending_deletes(path, at) VALUES (?, ?)', rel, now() + KEEP_OLD_SEC);
}

function purgeOld() {
  for (const row of q.all('SELECT path FROM pending_deletes WHERE at <= ?', now())) {
    removeUpload(row.path);
    q.run('DELETE FROM pending_deletes WHERE path = ?', row.path);
  }
}

/* ---------- Де лежать файли ---------- */

/**
 * Черга стискає не лише розділи «Відео» й «Музика», а й файли з особистих повідомлень.
 * Для кожного виду — таблиця й назви колонок, куди записати результат.
 */
const TARGETS = {
  video: { kind: 'video', table: 'videos', file: 'file', thumb: 'thumb', duration: 'duration', status: 'status', size: 'size', dir: 'videos' },
  audio: { kind: 'audio', table: 'audios', file: 'file', duration: 'duration', status: 'status', size: 'size', dir: 'audio' },
  msg_video: {
    kind: 'video', table: 'messages', file: 'media', thumb: 'media_thumb', duration: 'media_duration', status: 'media_status', size: 'media_size',
    dir: 'messages', where: "media_kind = 'video'",
  },
  msg_audio: {
    kind: 'audio', table: 'messages', file: 'media', duration: 'media_duration', status: 'media_status', size: 'media_size',
    dir: 'messages', where: "media_kind = 'audio'",
  },
};

const processed = new Set();
/** Підписка на «файл оброблено» (наприклад, щоб оновити повідомлення в чаті). */
export function onProcessed(fn) {
  processed.add(fn);
  return () => processed.delete(fn);
}
function notifyProcessed(kind, id) {
  for (const fn of processed) {
    try {
      fn(kind, id);
    } catch (e) {
      console.error(e);
    }
  }
}

/* ---------- Відео ---------- */

/** Контейнери, які браузери відтворюють напряму (за розширенням збереженого файлу). */
const WEB_VIDEO_EXT = ['.mp4', '.m4v', '.mov', '.webm'];
export const webVideoFile = (rel) => WEB_VIDEO_EXT.includes(path.extname(rel || '').toLowerCase());

const WEB_VIDEO = (info, rel) => webVideoFile(rel) && info.video && ['h264', 'vp8', 'vp9', 'av1'].includes(info.video.codec)
  && /mp4|mov|webm/.test(info.format) && (!info.audio || ['aac', 'mp3', 'opus', 'vorbis'].includes(info.audio.codec));

async function compressVideo(t, id) {
  const v = q.get(`SELECT * FROM ${t.table} WHERE id = ?`, id);
  if (!v || !v[t.file]) return null;
  const src = v[t.file];
  const before = sizeOf(src);
  const info = await probe(abs(src));
  const result = { before, after: before };
  if (!info.video) {
    q.run(`UPDATE ${t.table} SET ${t.status} = ?, ${t.size} = ? WHERE id = ?`, webVideoFile(src) ? 'ready' : 'failed', before, id);
    return result;
  }
  const res = config.videoRes;
  const shortSide = Math.min(info.video.width, info.video.height);
  const kbps = info.bitrate / 1000;
  // уже компактне H.264 у MP4 — не чіпаємо
  const small = WEB_VIDEO(info, src) && info.video.codec === 'h264' && shortSide > 0 && shortSide <= res && kbps > 0 && kbps <= config.videoMaxKbps;

  let file = src;
  if (!small) {
    const outRel = newName(t.dir, '.mp4');
    const tmp = `${abs(outRel)}.part`;
    try {
      await run(FFMPEG, [
        '-hide_banner', '-nostdin', '-y', '-i', abs(src),
        '-map', '0:v:0', '-map', '0:a:0?', '-sn', '-dn',
        // 360p і для горизонтального, і для вертикального відео: коротша сторона — не більше res,
        // довга — за пропорцією; обидві парні, бо H.264 у yuv420p інакше не кодується
        '-vf', `scale=w='if(gte(iw,ih),-2,min(${res},trunc(iw/2)*2))':h='if(gte(iw,ih),min(${res},trunc(ih/2)*2),-2)'`,
        '-c:v', 'libx264', '-preset', config.videoPreset, '-crf', String(config.videoCrf),
        '-pix_fmt', 'yuv420p', '-profile:v', 'high',
        '-c:a', 'aac', '-b:a', '96k', '-ac', '2',
        '-movflags', '+faststart', '-map_metadata', '-1', '-f', 'mp4', tmp,
      ]);
      const after = fs.statSync(tmp).size;
      if (after > 0 && (after < before * 0.9 || !WEB_VIDEO(info, src))) {
        fs.renameSync(tmp, abs(outRel));
        file = outRel;
        result.after = after;
      } else fs.rmSync(tmp, { force: true });
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  // обкладинка, якщо браузер не зміг її зняти (наприклад, .mkv чи HEVC)
  let thumb = v[t.thumb];
  if (!thumb) {
    const thumbRel = newName('thumbs', '.jpg');
    try {
      const at = info.duration > 3 ? Math.min(3, info.duration / 3) : 0;
      await run(FFMPEG, ['-hide_banner', '-nostdin', '-y', '-ss', String(at), '-i', abs(file), '-frames:v', '1', '-vf', "scale='min(640,iw)':-2", '-q:v', '4', abs(thumbRel)]);
      thumb = thumbRel;
    } catch {}
  }

  const changed = q.run(
    `UPDATE ${t.table} SET ${t.file} = ?, ${t.thumb} = COALESCE(${t.thumb}, ?), ${t.size} = ?, ${t.status} = 'ready',
       ${t.duration} = CASE WHEN ${t.duration} > 0 THEN ${t.duration} ELSE ? END WHERE id = ? AND ${t.file} = ?`,
    file, thumb, result.after, info.duration, id, src,
  ).changes;
  if (!changed) {
    // відео видалили або замінили, поки ми працювали
    if (file !== src) removeUpload(file);
    if (thumb && thumb !== v[t.thumb]) removeUpload(thumb);
    return null;
  }
  if (thumb && v[t.thumb] && thumb !== v[t.thumb]) removeUpload(thumb);
  if (file !== src) scheduleDelete(src);
  return result;
}

/* ---------- Аудіо ---------- */

async function compressAudio(t, id) {
  const a = q.get(`SELECT * FROM ${t.table} WHERE id = ?`, id);
  if (!a || !a[t.file]) return null;
  const src = a[t.file];
  const before = sizeOf(src);
  const info = await probe(abs(src));
  const result = { before, after: before };
  if (!info.audio) {
    q.run(`UPDATE ${t.table} SET ${t.status} = 'ready', ${t.size} = ? WHERE id = ?`, before, id);
    return result;
  }
  const kbps = (info.audio.bitrate || info.bitrate) / 1000;
  const target = parseInt(config.audioBitrate, 10) || 128;
  const lossy = ['aac', 'mp3', 'opus', 'vorbis'].includes(info.audio.codec);
  // уже стиснений трек з невеликим бітрейтом — залишаємо як є
  const small = lossy && kbps > 0 && kbps <= target * 1.3;

  let file = src;
  if (!small) {
    const outRel = newName(t.dir, '.m4a');
    const tmp = `${abs(outRel)}.part`;
    try {
      await run(FFMPEG, [
        '-hide_banner', '-nostdin', '-y', '-i', abs(src),
        '-map', '0:a:0', '-vn', '-sn', '-dn',
        '-c:a', 'aac', '-b:a', config.audioBitrate, '-ac', '2',
        '-map_metadata', '-1', '-movflags', '+faststart', '-f', 'mp4', tmp,
      ]);
      const after = fs.statSync(tmp).size;
      if (after > 0 && after < before * 0.9) {
        fs.renameSync(tmp, abs(outRel));
        file = outRel;
        result.after = after;
      } else fs.rmSync(tmp, { force: true });
    } catch (e) {
      fs.rmSync(tmp, { force: true });
      throw e;
    }
  }

  const changed = q.run(
    `UPDATE ${t.table} SET ${t.file} = ?, ${t.size} = ?, ${t.status} = 'ready',
       ${t.duration} = CASE WHEN ${t.duration} > 0 THEN ${t.duration} ELSE ? END WHERE id = ? AND ${t.file} = ?`,
    file, result.after, info.duration, id, src,
  ).changes;
  if (!changed) {
    if (file !== src) removeUpload(file);
    return null;
  }
  if (file !== src) scheduleDelete(src);
  return result;
}

/* ---------- Черга ---------- */

const queue = []; // нові файли
const later = []; // перестиснення старих відео — лише коли нових немає
let busy = false;
const recompressing = new Set(); // ще не перестиснуті старі відео: 'kind:id'

/** Стиснути одразу (для CLI). kind: video | audio | msg_video | msg_audio. Повертає { before, after } або null. */
export async function compressNow(kind, id) {
  const t = TARGETS[kind];
  return t.kind === 'video' ? compressVideo(t, id) : compressAudio(t, id);
}

/** Позначити, що стиснути не вдалося: відео, яке браузер не покаже, — 'failed', решта — як є. */
export function markFailed(kind, id) {
  const t = TARGETS[kind];
  const row = q.get(`SELECT ${t.file} AS file FROM ${t.table} WHERE id = ?`, id);
  const status = row && t.kind === 'video' && !webVideoFile(row.file) ? 'failed' : 'ready';
  q.run(`UPDATE ${t.table} SET ${t.status} = ? WHERE id = ?`, status, id);
}

/** Записи, що чекають на стиснення: [{ kind, id }]. */
export function queuedRows(extra = '') {
  const out = [];
  for (const [kind, t] of Object.entries(TARGETS)) {
    // файли друзів з інших вузлів (p2p/<хеш>) не чіпаємо: за хешем їх забирають інші
    const cond = [`${t.file} IS NOT NULL`, `${t.file} NOT LIKE 'p2p/%'`, `(${t.status} = 'queued'${extra ? ` OR ${extra.replaceAll('$size', t.size)}` : ''})`, t.where].filter(Boolean).join(' AND ');
    for (const r of q.all(`SELECT id FROM ${t.table} WHERE ${cond} ORDER BY id`)) out.push({ kind, id: r.id });
  }
  return out;
}

/**
 * Старі відео, які стиснуто під більший розмір, ніж VIDEO_RES зараз: його зменшили (720 → 360)
 * або відео завантажили ще до 360p. У settings.video_res — під який розмір уже стиснуто все на сервері.
 * Що й так не більше нового розміру, лише перевіряється — перекодовується решта.
 */
export function videosToRecompress() {
  const done = Number(getSetting('video_res', 0));
  if (done && done <= config.videoRes) return [];
  const out = [];
  for (const [kind, t] of Object.entries(TARGETS)) {
    if (t.kind !== 'video') continue;
    const cond = [`${t.file} IS NOT NULL`, `${t.file} NOT LIKE 'p2p/%'`, `${t.status} = 'ready'`, t.where].filter(Boolean).join(' AND ');
    for (const r of q.all(`SELECT id FROM ${t.table} WHERE ${cond} ORDER BY id`)) out.push({ kind, id: r.id });
  }
  return out;
}

/** Запам’ятати, що все відео на сервері — не більше поточного VIDEO_RES. */
export const recompressDone = () => setSetting('video_res', config.videoRes);

async function runJob(job) {
  const failed = (e) => console.error(tr`  [медіа] не вдалося стиснути ${job.kind} #${job.id}: ${e.message}`);
  const t0 = Date.now();
  try {
    const r = await compressNow(job.kind, job.id);
    if (r && r.after < r.before) {
      const mb = (n) => (n / 1048576).toFixed(1);
      console.log(tr`  [медіа] ${job.kind} #${job.id}: ${mb(r.before)} → ${mb(r.after)} МБ за ${Math.round((Date.now() - t0) / 1000)} с`);
    }
  } catch (e) {
    failed(e);
    // оригінал, який браузер не покаже, позначаємо окремо, щоб не вводити в оману
    try {
      markFailed(job.kind, job.id);
    } catch (err) {
      failed(err); // скажімо, диск переповнено: решта черги однаково має йти далі
    }
  }
  try {
    notifyProcessed(job.kind, job.id);
    if (recompressing.delete(`${job.kind}:${job.id}`) && !recompressing.size) {
      recompressDone();
      console.log(tr`  [медіа] старі відео перестиснуто до ${config.videoRes}p`);
    }
  } catch (e) {
    failed(e);
  }
}

async function pump() {
  if (busy) return;
  busy = true;
  while (queue.length || later.length) await runJob(queue.shift() || later.shift());
  busy = false;
}

/** Поставити файл у чергу стиснення; background — після всіх нових файлів. */
export function enqueue(kind, id, { background = false } = {}) {
  if (!compressionEnabled(TARGETS[kind].kind)) return;
  const same = (j) => j.kind === kind && j.id === id;
  if (!background) {
    const i = later.findIndex(same);
    if (i >= 0) later.splice(i, 1); // новий файл не чекає на перестиснення старих
  }
  if (!queue.some(same) && !later.some(same)) (background ? later : queue).push({ kind, id });
  setImmediate(pump);
}

export const queueLength = () => queue.length + later.length + (busy ? 1 : 0);

/** Початковий статус для нового файлу. */
export const initialStatus = (kind) => (compressionEnabled(TARGETS[kind].kind) ? 'queued' : 'ready');

/**
 * Недороблені копії, що лишилися після раптової зупинки (телефон закриває застосунок без попередження): їхні назви
 * випадкові, тож самі вони не перезапишуться. Старші за добу прибираємо; файли друзів, які ще докачуються, лишаємо —
 * їх продовжуємо з місця обриву.
 */
export async function sweepParts(maxAge = 24 * 3600 * 1000) {
  const wanted = new Set(q.all('SELECT file FROM p2p_need').map((n) => path.join(UPLOAD_DIR, `${n.file}.part`)));
  for (const dir of [UPLOAD_DIR, path.join(config.dataDir, 'library-cache')]) {
    const names = await fs.promises.readdir(dir, { recursive: true }).catch(() => []);
    for (const name of names) {
      const full = path.join(dir, name);
      if (!/\.(part|tmp)$/.test(name) || wanted.has(full)) continue;
      const st = await fs.promises.stat(full).catch(() => null);
      if (st?.isFile() && Date.now() - st.mtimeMs > maxAge) await fs.promises.unlink(full).catch(() => {});
    }
  }
}

/** Запуск при старті сервера: дочищаємо чергу після перезапуску й видаляємо старі оригінали. */
export function startMediaWorker() {
  const c = mediaCaps();
  if (!config.compress) console.log(tr('  Стиснення медіа вимкнено (MEDIA_COMPRESS=0).'));
  else if (!c.ffmpeg) console.log(tr('  ⚠ ffmpeg не знайдено — відео й аудіо зберігатимуться без стиснення. Встановіть ffmpeg, щоб файли важили в рази менше.'));
  else console.log(tr`  Стиснення медіа: ffmpeg ${c.version} (відео: ${c.video ? tr('так') : tr('ні, немає libx264')}, аудіо: ${c.audio ? tr('так') : tr('ні')})`);
  if (ffmpegCaps().hw) console.log(tr`  Перегляд відео з диска: апаратний кодер H.264 (MediaCodec, ${ffmpegCaps().hw})`);
  for (const { kind, id } of queuedRows()) {
    if (compressionEnabled(TARGETS[kind].kind)) enqueue(kind, id);
    else markFailed(kind, id);
  }
  if (compressionEnabled('video')) {
    const old = videosToRecompress();
    if (!old.length) recompressDone();
    else {
      console.log(tr`  Старі відео стиснуто під більший розмір — перестискаю до ${config.videoRes}p у фоні (${old.length} шт.).`);
      for (const { kind, id } of old) {
        recompressing.add(`${kind}:${id}`);
        enqueue(kind, id, { background: true });
      }
    }
  }
  sweepParts().catch(() => {});
  purgeOld();
  setInterval(purgeOld, 60 * 1000).unref();
}
