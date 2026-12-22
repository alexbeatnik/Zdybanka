import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

const env = process.env;
/** Версія Здибанки — з package.json: її показують налаштування й порівнює перевірка оновлень (web/js/update-check.js). */
const { version } = JSON.parse(fs.readFileSync(path.join(ROOT, 'package.json'), 'utf8'));
const num = (v, d) => (v !== undefined && v !== '' && !Number.isNaN(Number(v)) ? Number(v) : d);

export const config = {
  port: num(env.PORT, 3000),
  host: env.HOST || '0.0.0.0',
  dataDir: path.resolve(env.DATA_DIR || path.join(ROOT, 'data')),
  webDir: path.resolve(env.WEB_DIR || path.join(ROOT, 'web')),
  webLang: ['uk', 'en'].includes(env.WEB_LANG) ? env.WEB_LANG : '',
  updateCheck: env.UPDATE_CHECK !== '0', // питати GitHub про нову версію (UPDATE_CHECK=0 — лише кнопкою в налаштуваннях)
  siteName: env.SITE_NAME || 'Здибанка', // i18n-skip
  // Ліміти розміру файлів (МБ)
  maxFileMB: Math.max(1, num(env.MAX_FILE_MB, 256)),
  maxPhotoMB: num(env.MAX_PHOTO_MB, 25),
  maxAudioMB: num(env.MAX_AUDIO_MB, 200),
  maxVideoMB: num(env.MAX_VIDEO_MB, 4096),
  // Стиснення відео й аудіо через ffmpeg (MEDIA_COMPRESS=0 — вимкнути)
  compress: env.MEDIA_COMPRESS !== '0',
  videoRes: num(env.VIDEO_RES, 360), // 360p: коротша сторона кадру після стиснення, px
  videoCrf: num(env.VIDEO_CRF, 28), // якість H.264: менше — краще й більше
  videoPreset: env.VIDEO_PRESET || 'veryfast',
  videoMaxKbps: num(env.VIDEO_MAX_KBPS, 800), // H.264 не більше videoRes і з меншим бітрейтом не перекодовується
  audioBitrate: env.AUDIO_BITRATE || '128k',
  // Медіатека з мережевого диска: скільки місця віддати під підготовлені для браузера копії (MKV, AVI…), ГБ
  libraryCacheGB: Math.max(0.1, num(env.LIBRARY_CACHE_GB, 20)),
  // Новини з публічних Telegram-каналів (TELEGRAM=0 — вимкнути)
  telegram: env.TELEGRAM !== '0',
  tgIntervalMin: Math.max(10, num(env.TG_INTERVAL_MIN, 60)), // як часто перевіряти канали, хв
  tgKeepDays: Math.max(1, num(env.TG_KEEP_DAYS, 7)), // скільки днів зберігати пости (крім поширених)
  tgBase: (env.TG_BASE || 'https://t.me').replace(/\/+$/, ''), // звідки брати сторінки каналів (у тестах — свій сервер)
  // Подкасти (PODCASTS=0 — вимкнути): де шукати (у тестах — свій сервер); PODCAST_LAN=1 — дозволити стрічки з домашньої мережі
  podcasts: env.PODCASTS !== '0',
  podcastSearch: (env.PODCAST_SEARCH || 'https://itunes.apple.com').replace(/\/+$/, ''),
  podcastLan: env.PODCAST_LAN === '1',
  hostNetwork: env.HOST_NETWORK || '', // файл, де застосунок на телефоні пише, Wi‑Fi зараз чи мобільний інтернет (telegram.js)
  // P2P: обмін з вузлами друзів у спільній мережі (P2P=0 — вимкнути); пошук сусідів через mDNS
  // (P2P_DISCOVERY=0 — лише за адресою); назва цього пристрою для друзів
  p2p: env.P2P !== '0',
  p2pDiscovery: env.P2P_DISCOVERY !== '0',
  // скільки місця можуть займати відео й музика з інших пристроїв (друзів і своїх), ГБ (0 — без межі);
  // власник пристрою змінює в «Поруч»
  p2pSpaceGB: Math.max(0, num(env.P2P_SPACE_GB, 10)),
  // відео й музику друзів пристрій забирає сам лише з P2P_AUTO_MEDIA=1 (спершу; далі — як вирішить власник у налаштуваннях)
  p2pAutoMedia: env.P2P_AUTO_MEDIA === '1',
  // застосунок для Android: вузол каже йому в stdout, коли обмінюється, щоб телефон не засинав посеред обміну
  hostStatus: env.HOST_STATUS === '1',
  // сервер запускає застосунок (на комп’ютері чи телефоні) і піднімає знову, коли той виходить з кодом 75:
  // тоді власник може очистити профіль на цьому пристрої (src/reset.js)
  hostRestart: env.HOST_RESTART === '1',
  deviceName: (env.DEVICE_NAME || os.hostname().replace(/\.local$/, '')).slice(0, 60),
  // Один пристрій — одна людина: обліковий запис створюється, лише поки їх немає. open — з будь-якого пристрою в мережі,
  // closed — лише на самому пристрої
  registration: env.REGISTRATION || 'open',
  version,
};

export const UPLOAD_DIR = path.join(config.dataDir, 'uploads');

/**
 * Як телефон зараз у мережі — застосунок на Android пише це у файл HOST_NETWORK (LocalNode.java):
 * wifi — безлімітна мережа (Wi‑Fi), mobile — лімітна (мобільний інтернет, роздача з іншого телефона), none — мережі немає.
 * На ноутбуці файлу немає: null. Читають новини з Telegram (telegram.js) і пошук дисків у мережі (nasfind.js).
 */
export function hostNetwork() {
  if (!config.hostNetwork) return null;
  try {
    const v = fs.readFileSync(config.hostNetwork, 'utf8').trim();
    return ['wifi', 'mobile', 'none'].includes(v) ? v : null;
  } catch {
    return null;
  }
}
