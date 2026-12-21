/**
 * Копії для збереження офлайн — для застосунку на комп’ютері (desktop/).
 *
 * Застосунок просить, наприклад, «це відео з диска в 480p»; сервер готує копію в кеші (так само, як для
 * перегляду в браузері: та сама черга, той самий ffmpeg) і віддає підписане посилання, за яким застосунок
 * завантажує файл до себе. Якщо файл і так не більший за потрібне й відтворюється як є — віддається оригінал.
 *
 * Джерела: відео й пісні з розділів «Відео» й «Музика» ({ video: id } / { audio: id })
 * та файли з папок на диску ({ folder, path }).
 */
import fs from 'node:fs';
import path from 'node:path';
import { q } from './db.js';
import { UPLOAD_DIR } from './config.js';
import { ffmpegCaps } from './media.js';
import { fail, mediaUrl } from './util.js';
import {
  getFolder, mediaFile, keyOf, cachePath, fresh, probeCached, plan, convertArgs, cacheJob, ffmpeg, signedUrl, copyUrl,
  WEB_CONTAINER, DIRECT_AUDIO, extOf,
} from './library.js';
import { tr } from './i18n.js';

export const VIDEO_QUALITIES = [360, 480, 720, 1080];
export const AUDIO_QUALITIES = [64, 96, 128, 192];
/** Приблизний потік відео H.264 (CRF 28) для оцінки розміру, біт/с. */
const VIDEO_BPS = { 360: 500e3, 480: 850e3, 720: 1700e3, 1080: 3200e3 };
const AUDIO_IN_VIDEO_BPS = 128e3;

function statOr404(full) {
  try {
    const st = fs.statSync(full);
    if (st.isFile()) return st;
  } catch {}
  fail(404, tr('Файл не знайдено на сервері'));
}

/** Звідки брати файл: { kind, full, input, st, original, name }; input — що читати ffmpeg (для NAS — посилання). */
async function source(body = {}) {
  if (body.video) {
    const v = q.get('SELECT title, file FROM videos WHERE id = ?', Number(body.video) || 0);
    if (!v) fail(404, tr('Відео не знайдено'));
    const full = path.join(UPLOAD_DIR, v.file);
    return { kind: 'video', full, input: full, st: statOr404(full), original: mediaUrl(v.file), name: v.title };
  }
  if (body.audio) {
    const a = q.get('SELECT artist, title, file FROM audios WHERE id = ?', Number(body.audio) || 0);
    if (!a) fail(404, tr('Пісню не знайдено'));
    const full = path.join(UPLOAD_DIR, a.file);
    return { kind: 'audio', full, input: full, st: statOr404(full), original: mediaUrl(a.file), name: [a.artist, a.title].filter(Boolean).join(' – ') };
  }
  if (body.folder) {
    const folder = getFolder(body.folder);
    if (folder.kind === 'photo') fail(400, tr('Фото з диска офлайн не зберігаються — завантажте оригінал'));
    const f = await mediaFile(folder, body.path);
    return { kind: folder.kind, full: f.full, input: f.input, st: f.st, original: signedUrl('file', folder.id, f.rel), name: path.basename(f.rel).replace(/\.[^.]+$/, '') };
  }
  fail(400, tr('Вкажіть, що зберегти: video, audio або folder і path'));
}

const probe = (src) => (ffmpegCaps().ffmpeg ? probeCached(src.full, src.st, src.input).catch(() => null) : Promise.resolve(null));
const shortSide = (info) => (info?.video ? Math.min(info.video.width, info.video.height) : 0);

/** Яку якість можна вибрати й скільки приблизно займе файл: { kind, duration, size, width, height, options: [{ quality, est }] }. */
export async function offlineOptions(body) {
  const src = await source(body);
  const info = await probe(src);
  const duration = info?.duration || 0;
  const about = { kind: src.kind, name: src.name, duration, size: src.st.size, ext: extOf(src.full) };
  const options = [];
  if (src.kind === 'video') {
    const short = shortSide(info);
    if (info && ffmpegCaps().video) {
      for (const res of VIDEO_QUALITIES) {
        if (short && res >= short) break; // більше, ніж у файлі, не буває
        options.push({ quality: String(res), est: Math.round((duration * (VIDEO_BPS[res] + AUDIO_IN_VIDEO_BPS)) / 8) });
      }
    }
    options.push({ quality: 'orig', est: src.st.size });
    return { ...about, width: info?.video?.width || 0, height: info?.video?.height || 0, options };
  }
  const kbps = info ? Math.round((info.audio?.bitrate || info.bitrate) / 1000) : 0;
  if (info && ffmpegCaps().audio) {
    for (const k of AUDIO_QUALITIES) if (!kbps || k < kbps * 0.87) options.push({ quality: String(k), est: Math.round((duration * k * 1000) / 8) });
  }
  options.push({ quality: 'orig', est: src.st.size });
  return { ...about, bitrate: kbps, options };
}

function readyCopy(out, extra) {
  return { status: 'ready', url: copyUrl(path.basename(out)), size: fs.statSync(out).size, ext: extOf(out), ...extra };
}
const failed = (error, extra) => ({ status: 'failed', error, ...extra });

/**
 * Підготувати копію для збереження. quality: відео — 360 | 480 | 720 | 1080 | orig, музика — 64 | 96 | 128 | 192 | orig.
 * Повторювати, поки status — converting; коли ready — завантажувати за url.
 */
export async function prepareOffline(body) {
  const src = await source(body);
  const quality = String(body.quality ?? 'orig');
  const ext = extOf(src.full);
  const caps = ffmpegCaps();
  const info = await probe(src);
  const duration = info?.duration || 0;
  const original = { status: 'ready', mode: 'original', url: src.original, size: src.st.size, ext, duration, quality: 'orig' };

  if (src.kind === 'video') {
    const res = quality === 'orig' ? 0 : Number(quality);
    if (quality !== 'orig' && !VIDEO_QUALITIES.includes(res)) fail(400, tr('Якість відео: 360, 480, 720, 1080 або orig'));
    if (!info) return WEB_CONTAINER.includes(ext) ? original : failed(tr('Щоб зберегти таке відео, на сервері потрібен ffmpeg.'), { duration });
    const base = plan(ext, info); // direct | remux | transcode | none
    if (base === 'none') return failed(tr('У файлі немає відеодоріжки'), { duration });
    const short = shortSide(info);
    // оригінал або файл і так не більший за потрібне: лише зробити придатним для програвача
    const mode = !res || short <= res ? base : 'transcode';
    if (mode === 'direct') return original;
    if (mode === 'transcode' && !caps.video) return failed(tr('Щоб стиснути відео, ffmpeg на сервері потрібен з кодеком libx264.'), { duration });
    const target = mode === 'transcode' ? Math.min(res || short, 1080) : 0;
    const out = cachePath(keyOf(`offline-${mode}-${target}`, src.full, src.st), 'mp4');
    const extra = { mode, duration, quality: target ? String(target) : 'orig' };
    if (fresh(out)) return readyCopy(out, extra);
    const job = cacheJob({
      key: path.basename(out),
      out,
      duration,
      label: tr`офлайн-копія ${target ? `${target}p` : 'MP4'}: ${src.name}`,
      failText: tr('Не вдалося підготувати відео'),
      run: (tmp, onTime) => ffmpeg(convertArgs(mode, src.input, info, tmp, target || undefined), onTime),
    });
    return { ...job, ...extra, ext: 'mp4' };
  }

  const kbps = quality === 'orig' ? 0 : Number(quality);
  if (quality !== 'orig' && !AUDIO_QUALITIES.includes(kbps)) fail(400, tr('Якість музики: 64, 96, 128, 192 або orig'));
  const direct = DIRECT_AUDIO.includes(ext);
  const srcKbps = info ? (info.audio?.bitrate || info.bitrate) / 1000 : 0;
  // без стиснення або файл і так легкий — беремо як є
  if (direct && (!kbps || (srcKbps && srcKbps <= kbps * 1.15))) return original;
  if (!caps.audio) return direct ? original : failed(tr('Щоб зберегти такий файл, на сервері потрібен ffmpeg.'), { duration });
  const rate = kbps || 192;
  const out = cachePath(keyOf(`offline-a${rate}`, src.full, src.st), 'm4a');
  const extra = { mode: 'audio', duration, quality: String(rate) };
  if (fresh(out)) return readyCopy(out, extra);
  const job = cacheJob({
    key: path.basename(out),
    out,
    duration,
    heavy: false,
    failText: tr('Не вдалося підготувати пісню'),
    run: (tmp, onTime) => ffmpeg(['-i', src.input, '-vn', '-map', '0:a:0', '-c:a', 'aac', '-b:a', `${rate}k`, '-ac', '2', '-movflags', '+faststart', '-f', 'mp4', tmp], onTime),
  });
  return { ...job, ...extra, ext: 'm4a' };
}
