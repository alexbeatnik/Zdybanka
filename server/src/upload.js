import crypto from 'node:crypto';
import path from 'node:path';
import multer from 'multer';
import { config, UPLOAD_DIR } from './config.js';
import { HttpError } from './util.js';
import { compressionEnabled } from './media.js';
import { inLangOf, keepLang, tr } from './i18n.js';

const TYPES = {
  image: {
    'image/jpeg': '.jpg', 'image/png': '.png', 'image/gif': '.gif', 'image/webp': '.webp', 'image/avif': '.avif', 'image/bmp': '.bmp',
  },
  video: {
    'video/mp4': '.mp4', 'video/webm': '.webm', 'video/ogg': '.ogv', 'video/quicktime': '.mov', 'video/x-matroska': '.mkv', 'video/x-m4v': '.m4v',
  },
  audio: {
    'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/ogg': '.ogg', 'audio/wav': '.wav', 'audio/x-wav': '.wav', 'audio/wave': '.wav',
    'audio/flac': '.flac', 'audio/x-flac': '.flac', 'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/aac': '.aac', 'audio/webm': '.weba', 'audio/opus': '.opus',
  },
};

/**
 * Відео, які браузери самі не відтворюють: приймаємо лише тоді, коли сервер може
 * перетворити їх у MP4 через ffmpeg (старі телефони — 3GP, камери — MTS, Windows — WMV…).
 */
const CONVERTIBLE_VIDEO = {
  mimes: {
    'video/x-msvideo': '.avi', 'video/avi': '.avi', 'video/msvideo': '.avi', 'video/3gpp': '.3gp', 'video/3gpp2': '.3g2',
    'video/mp2t': '.mts', 'video/vnd.dlna.mpeg-tts': '.mts', 'video/x-ms-wmv': '.wmv', 'video/x-ms-asf': '.asf',
    'video/x-flv': '.flv', 'video/mpeg': '.mpg', 'video/x-mpeg': '.mpg', 'video/dv': '.dv', 'video/x-dv': '.dv',
  },
  exts: ['.avi', '.3gp', '.3g2', '.mts', '.m2ts', '.ts', '.wmv', '.asf', '.flv', '.mpg', '.mpeg', '.vob', '.dv'],
};

const EXT_FALLBACK = {
  image: ['.jpg', '.jpeg', '.png', '.gif', '.webp', '.avif', '.bmp'],
  video: ['.mp4', '.webm', '.ogv', '.mov', '.mkv', '.m4v'],
  audio: ['.mp3', '.ogg', '.oga', '.wav', '.flac', '.m4a', '.aac', '.opus', '.weba'],
};

const mediaExtensions = new Set([
  ...Object.values(EXT_FALLBACK).flat(),
  ...Object.values(TYPES).flatMap(Object.values),
  ...CONVERTIBLE_VIDEO.exts,
]);
export const knownMediaFile = (filename) => mediaExtensions.has(path.extname(filename).toLowerCase());

const mimeOf = (file) => String(file.mimetype || '').toLowerCase();
const extName = (file) => path.extname(file.originalname || '').toLowerCase();

/** Відео, яке треба перетворити (чи взагалі незнайомий відеоформат). */
const isConvertibleVideo = (file) => !!CONVERTIBLE_VIDEO.mimes[mimeOf(file)] || CONVERTIBLE_VIDEO.exts.includes(extName(file))
  || mimeOf(file).startsWith('video/');

function kindOf(file) {
  const mime = mimeOf(file);
  for (const kind of Object.keys(TYPES)) if (TYPES[kind][mime]) return kind;
  const ext = extName(file);
  for (const kind of Object.keys(EXT_FALLBACK)) if (EXT_FALLBACK[kind].includes(ext)) return kind;
  return null;
}

function extOf(file, kind) {
  if (kind === 'file') return '.bin';
  const ext = extName(file);
  if (EXT_FALLBACK[kind].includes(ext)) return ext === '.jpeg' ? '.jpg' : ext;
  if (TYPES[kind][mimeOf(file)]) return TYPES[kind][mimeOf(file)];
  if (kind === 'video') {
    if (CONVERTIBLE_VIDEO.exts.includes(ext)) return ext;
    return CONVERTIBLE_VIDEO.mimes[mimeOf(file)] || '.video';
  }
  return '';
}

/**
 * Створює multer з правилами: fields = { fieldName: { kind: 'image'|'video'|'audio', dir, maxCount } }
 */
export function uploader(fields, maxMB) {
  const byField = fields;
  const storage = multer.diskStorage({
    destination: (req, file, cb) => cb(null, path.join(UPLOAD_DIR, byField[file.fieldname].dir)),
    filename: (req, file, cb) => {
      const kind = byField[file.fieldname].kind;
      cb(null, crypto.randomBytes(16).toString('hex') + extOf(file, kind));
    },
  });
  const m = multer({
    storage,
    limits: { fileSize: maxMB * 1024 * 1024, files: 100 },
    fileFilter: (req, file, cb) => inLangOf(req, () => {
      const rule = byField[file.fieldname];
      if (!rule) return cb(new HttpError(400, tr`Невідоме поле файлу: ${file.fieldname}`));
      // Назви файлів приходять у latin1 — перекодовуємо, щоб кирилиця не ламалась
      try {
        file.originalname = Buffer.from(file.originalname, 'latin1').toString('utf8');
      } catch {}
      if (rule.kind === 'file') return cb(null, true);
      const kind = kindOf(file);
      if (kind === rule.kind) return cb(null, true);
      if (rule.kind === 'video' && kind === null && isConvertibleVideo(file)) {
        if (compressionEnabled('video')) return cb(null, true);
        const fmt = (extName(file).slice(1) || tr('цього формату')).toUpperCase();
        return cb(new HttpError(400, tr`Відео ${fmt} браузери не відтворюють, а на сервері немає ffmpeg, щоб його перетворити. Збережіть відео як MP4 або встановіть ffmpeg на сервер.`));
      }
      const names = { image: tr('зображення'), video: tr('відео'), audio: tr('аудіо') };
      cb(new HttpError(400, tr`Файл «${file.originalname}» не схожий на ${names[rule.kind]}`));
    }),
  });
  const parse = m.fields(Object.entries(fields).map(([name, r]) => ({ name, maxCount: r.maxCount || 1 })));
  return (req, res, next) => parse(req, res, keepLang(next));
}

/** Шлях до файлу відносно теки uploads. */
export const rel = (file) => (file ? `${path.basename(path.dirname(file.path))}/${file.filename}` : null);

export const firstFile = (req, field) => (req.files && req.files[field] && req.files[field][0]) || null;

export const photoUpload = (field = 'photo', dir = 'photos', maxCount = 1) => uploader({ [field]: { kind: 'image', dir, maxCount } }, config.maxPhotoMB);
export const videoUpload = () => uploader({ video: { kind: 'video', dir: 'videos' }, thumb: { kind: 'image', dir: 'thumbs' } }, config.maxVideoMB);
/** Особисте повідомлення: фото, відео (з обкладинкою) або аудіо. Ліміти кожного виду перевіряє маршрут. */
export const messageUpload = () => uploader({
  file: { kind: 'file', dir: '.private' },
  photo: { kind: 'image', dir: 'messages' },
  video: { kind: 'video', dir: 'messages' },
  thumb: { kind: 'image', dir: 'thumbs' },
  audio: { kind: 'audio', dir: 'messages' },
}, Math.max(config.maxFileMB, config.maxPhotoMB, config.maxVideoMB, config.maxAudioMB));
export const audioUpload = () => uploader({ audio: { kind: 'audio', dir: 'audio' } }, config.maxAudioMB);
