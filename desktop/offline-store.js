/**
 * Збережене офлайн: файли відео й музики на цьому комп’ютері, як кеш у Telegram.
 *
 * Що зберегти й у якій якості, вирішує людина; сервер готує копію (див. server/src/offline.js),
 * а тут вона завантажується в теку застосунку й лежить, доки не знадобиться місце:
 * якщо збережене перевищує ліміт, видаляється те, що найдовше не відкривали.
 * За бажання — ще й усе, що не відкривали довше за вибраний строк.
 *
 * Модуль не залежить від Electron, тож його перевіряють звичайні тести Node (desktop/test).
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { tr } from './i18n.mjs';

export const DEFAULT_SETTINGS = { limit_gb: 10, video_quality: '480', audio_quality: '192', max_age_days: 0 };
const LIMITS_GB = [1, 2, 5, 10, 20, 50, 0]; // 0 — без обмежень
const VIDEO_Q = ['360', '480', '720', '1080', 'orig'];
const AUDIO_Q = ['64', '96', '128', '192', 'orig'];
const AGES = [0, 7, 30, 90, 365];
const DAY = 86400 * 1000;

const MIME = {
  mp4: 'video/mp4', m4v: 'video/mp4', mov: 'video/quicktime', webm: 'video/webm',
  m4a: 'audio/mp4', mp3: 'audio/mpeg', aac: 'audio/aac', ogg: 'audio/ogg', oga: 'audio/ogg', opus: 'audio/ogg', flac: 'audio/flac', wav: 'audio/wav',
  jpg: 'image/jpeg', jpeg: 'image/jpeg', png: 'image/png', webp: 'image/webp',
};
const SAFE_EXT = /^[a-z0-9]{2,5}$/;

const clean = (s, n = 300) => String(s ?? '').slice(0, n);
const nameFor = (key, ext) => `${crypto.createHash('sha1').update(key).digest('hex').slice(0, 24)}.${ext}`;

export class OfflineStore {
  /** dir — тека застосунку; onChange — після кожної зміни (для вікна), onProgress({ key, loaded, total }). */
  constructor(dir, { onChange = () => {}, onProgress = () => {}, fetchImpl = fetch } = {}) {
    this.dir = dir;
    this.files = path.join(dir, 'files');
    this.indexFile = path.join(dir, 'index.json');
    this.onChange = onChange;
    this.onProgress = onProgress;
    this.fetch = fetchImpl;
    this.active = new Map(); // key → { controller, loaded, total, meta }
    fs.mkdirSync(this.files, { recursive: true });
    this.state = { items: {}, settings: { ...DEFAULT_SETTINGS } };
    try {
      const saved = JSON.parse(fs.readFileSync(this.indexFile, 'utf8'));
      this.state.items = saved.items || {};
      this.state.settings = { ...DEFAULT_SETTINGS, ...saved.settings };
    } catch {}
    // файл зник із теки (видалили вручну) — прибираємо й запис
    for (const [key, it] of Object.entries(this.state.items)) if (!fs.existsSync(path.join(this.files, it.file))) delete this.state.items[key];
    // недокачане після аварійного виходу
    for (const n of fs.readdirSync(this.files)) if (n.endsWith('.part')) fs.rmSync(path.join(this.files, n), { force: true });
    this.removeOld();
  }

  save() {
    const tmp = `${this.indexFile}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state));
    fs.renameSync(tmp, this.indexFile);
  }

  changed() {
    this.save();
    this.onChange(this.list());
  }

  usage() {
    return Object.values(this.state.items).reduce((s, it) => s + it.size + (it.thumb_size || 0), 0);
  }

  list() {
    return {
      items: Object.values(this.state.items).sort((a, b) => b.saved_at - a.saved_at),
      settings: { ...this.state.settings },
      usage: this.usage(),
      downloads: [...this.active.entries()].map(([key, d]) => ({ key, loaded: d.loaded, total: d.total, ...d.meta })),
    };
  }

  /** Абсолютний шлях до файлу з теки збереженого (null — якщо такого немає). */
  fileFor(name) {
    if (!/^[0-9a-f]{24}\.[a-z0-9]{2,5}$/.test(name)) return null;
    const p = path.join(this.files, name);
    return fs.existsSync(p) ? p : null;
  }

  /**
   * Завантажити файл: { key, url, ext, meta: { kind, title, artist, album, duration, quality, source }, thumb_url }.
   * Повертає збережений запис. Поки завантажується — видно в list().downloads.
   */
  async download({ key, url, ext, meta = {}, thumb_url: thumbUrl }) {
    key = clean(key, 1000);
    if (!key) throw new Error(tr('Немає ключа'));
    if (!/^https?:\/\//i.test(String(url))) throw new Error(tr('Некоректна адреса файлу'));
    ext = String(ext || '').toLowerCase();
    if (!SAFE_EXT.test(ext)) throw new Error(tr('Некоректне розширення'));
    if (this.active.has(key)) throw new Error(tr('Цей файл уже завантажується'));
    const controller = new AbortController();
    const info = {
      kind: meta.kind === 'video' ? 'video' : 'audio',
      title: clean(meta.title), artist: clean(meta.artist), album: clean(meta.album),
      duration: Number(meta.duration) || 0, quality: clean(meta.quality, 10), source: meta.source && typeof meta.source === 'object' ? meta.source : null,
    };
    const job = { controller, loaded: 0, total: 0, meta: info };
    this.active.set(key, job);
    this.onChange(this.list());
    const file = nameFor(key, ext);
    const part = path.join(this.files, `${file}.part`);
    try {
      const res = await this.fetch(url, { signal: controller.signal });
      if (!res.ok || !res.body) throw new Error(tr`Сервер відповів ${res.status}`);
      job.total = Number(res.headers.get('content-length')) || 0;
      let last = 0;
      const counter = new TransformStream({
        transform: (chunk, ctl) => {
          job.loaded += chunk.byteLength;
          if (Date.now() - last > 250) {
            last = Date.now();
            this.onProgress({ key, loaded: job.loaded, total: job.total });
          }
          ctl.enqueue(chunk);
        },
      });
      await pipeline(Readable.fromWeb(res.body.pipeThrough(counter)), fs.createWriteStream(part), { signal: controller.signal });
      const size = fs.statSync(part).size;
      if (job.total && size !== job.total) throw new Error(tr('Файл завантажився не повністю'));
      // старий запис з тим самим ключем (інша якість) — замінюємо
      if (this.state.items[key]) this.dropFiles(this.state.items[key]);
      fs.renameSync(part, path.join(this.files, file));
      const item = { key, ...info, file, ext, size, saved_at: Date.now(), used_at: Date.now(), thumb: null, thumb_size: 0 };
      if (thumbUrl && /^https?:\/\//i.test(thumbUrl)) {
        try {
          const t = await this.fetch(thumbUrl, { signal: controller.signal });
          if (t.ok) {
            const buf = Buffer.from(await t.arrayBuffer());
            if (buf.length < 5e6) {
              item.thumb = nameFor(`${key}#thumb`, 'jpg');
              fs.writeFileSync(path.join(this.files, item.thumb), buf);
              item.thumb_size = buf.length;
            }
          }
        } catch {} // без обкладинки теж добре
      }
      this.state.items[key] = item;
      this.active.delete(key);
      this.enforceLimit(key);
      this.changed();
      return item;
    } catch (e) {
      fs.rmSync(part, { force: true });
      this.active.delete(key);
      this.onChange(this.list());
      if (controller.signal.aborted) throw Object.assign(new Error(tr('Скасовано')), { cancelled: true });
      throw e;
    }
  }

  cancel(key) {
    this.active.get(key)?.controller.abort();
  }

  dropFiles(it) {
    fs.rmSync(path.join(this.files, it.file), { force: true });
    if (it.thumb) fs.rmSync(path.join(this.files, it.thumb), { force: true });
  }

  remove(key) {
    const it = this.state.items[key];
    if (!it) return false;
    this.dropFiles(it);
    delete this.state.items[key];
    this.changed();
    return true;
  }

  clear() {
    for (const it of Object.values(this.state.items)) this.dropFiles(it);
    this.state.items = {};
    this.changed();
  }

  /** Відкрили — файл стає «свіжим» і видалятиметься останнім. */
  touch(key) {
    const it = this.state.items[key];
    if (!it) return;
    it.used_at = Date.now();
    clearTimeout(this.touchTimer);
    this.touchTimer = setTimeout(() => this.save(), 2000);
    this.touchTimer.unref?.();
  }

  setSettings(s = {}) {
    const cur = this.state.settings;
    if (LIMITS_GB.includes(Number(s.limit_gb))) cur.limit_gb = Number(s.limit_gb);
    if (VIDEO_Q.includes(String(s.video_quality))) cur.video_quality = String(s.video_quality);
    if (AUDIO_Q.includes(String(s.audio_quality))) cur.audio_quality = String(s.audio_quality);
    if (AGES.includes(Number(s.max_age_days))) cur.max_age_days = Number(s.max_age_days);
    const removed = [...this.enforceLimit(), ...this.removeOld()];
    this.changed();
    return { settings: { ...cur }, removed: removed.length };
  }

  /** Понад ліміт — видаляємо те, що найдовше не відкривали (крім щойно збереженого). */
  enforceLimit(keep = '') {
    const limit = this.state.settings.limit_gb * 1024 ** 3;
    const removed = [];
    if (!limit) return removed;
    let used = this.usage();
    const old = Object.values(this.state.items).filter((it) => it.key !== keep).sort((a, b) => a.used_at - b.used_at);
    for (const it of old) {
      if (used <= limit) break;
      this.dropFiles(it);
      delete this.state.items[it.key];
      used -= it.size + (it.thumb_size || 0);
      removed.push(it.key);
    }
    return removed;
  }

  /** Те, що не відкривали довше за вибраний строк. */
  removeOld() {
    const days = this.state.settings.max_age_days;
    const removed = [];
    if (!days) return removed;
    const before = Date.now() - days * DAY;
    for (const it of Object.values(this.state.items)) {
      if (it.used_at >= before) continue;
      this.dropFiles(it);
      delete this.state.items[it.key];
      removed.push(it.key);
    }
    if (removed.length) this.save();
    return removed;
  }
}

/** Відповідь з файлом для протоколу ftoffline:// — з перемотуванням (Range), як у звичайного сервера. */
export async function serveFile(file, request) {
  const st = await fs.promises.stat(file);
  const type = MIME[path.extname(file).slice(1).toLowerCase()] || 'application/octet-stream';
  const range = request.headers.get('range');
  const m = range && /^bytes=(\d*)-(\d*)$/.exec(range.trim());
  if (m && (m[1] || m[2])) {
    let start;
    let end;
    if (m[1]) {
      start = Number(m[1]);
      end = m[2] ? Math.min(Number(m[2]), st.size - 1) : st.size - 1;
    } else {
      start = Math.max(0, st.size - Number(m[2]));
      end = st.size - 1;
    }
    if (start > end || start >= st.size) {
      return new Response(null, { status: 416, headers: { 'Content-Range': `bytes */${st.size}` } });
    }
    return new Response(Readable.toWeb(fs.createReadStream(file, { start, end })), {
      status: 206,
      headers: { 'Content-Type': type, 'Content-Length': String(end - start + 1), 'Content-Range': `bytes ${start}-${end}/${st.size}`, 'Accept-Ranges': 'bytes' },
    });
  }
  return new Response(Readable.toWeb(fs.createReadStream(file)), {
    status: 200,
    headers: { 'Content-Type': type, 'Content-Length': String(st.size), 'Accept-Ranges': 'bytes' },
  });
}
