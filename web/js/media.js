// Допоміжні функції для завантаження: вибір файлів, зменшення фото, кадр-обкладинка відео, теги MP3.
import { upload } from './api.js';
import { html, modal, $, fsize } from './ui.js';
import { tr } from './i18n.js';

export function pickFiles({ accept = '', multiple = false } = {}) {
  return new Promise((resolve) => {
    const input = document.createElement('input');
    input.type = 'file';
    input.accept = accept;
    input.multiple = multiple;
    input.style.display = 'none';
    input.onchange = () => {
      resolve([...input.files]);
      input.remove();
    };
    document.body.appendChild(input);
    input.click();
  });
}

const toBlob = (canvas, type, quality) => new Promise((r) => canvas.toBlob(r, type, quality));
const EXT = { 'image/webp': '.webp', 'image/jpeg': '.jpg', 'image/png': '.png' };
// формати, які можна розкодувати й перестиснути (HEIC з iPhone — там, де браузер його читає)
const RECODE = /^image\/(jpeg|png|webp|bmp|avif|heic|heif)$/i;
const WEB_SAFE = /^image\/(jpeg|png|webp|gif)$/i;

/**
 * Стискає фото перед завантаженням: зменшує до maxDim по довшій стороні
 * та перекодовує у WebP (якість 0.8; у Safari без WebP-кодера — JPEG 0.82).
 * Фото з телефона в 3–8 МБ перетворюється на 200–500 КБ без помітної втрати якості.
 * GIF не чіпаємо — він може бути анімований.
 */
export async function prepareImage(file, maxDim = 2048) {
  const original = { blob: file, name: file.name };
  if (!RECODE.test(file.type) || typeof createImageBitmap !== 'function') return original;
  try {
    const bmp = await createImageBitmap(file, { imageOrientation: 'from-image' });
    const { width, height } = bmp;
    const k = Math.min(1, maxDim / Math.max(width, height));
    const w = Math.max(1, Math.round(width * k));
    const h = Math.max(1, Math.round(height * k));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const g = canvas.getContext('2d');
    g.imageSmoothingQuality = 'high';
    g.drawImage(bmp, 0, 0, w, h);
    bmp.close?.();
    let blob = await toBlob(canvas, 'image/webp', 0.8);
    if (!blob || blob.type !== 'image/webp') {
      // немає WebP-кодера: PNG лишаємо PNG (прозорість), решту — у JPEG
      blob = await toBlob(canvas, file.type === 'image/png' ? 'image/png' : 'image/jpeg', 0.82);
    }
    if (!blob) return original;
    // перестиснутий файл виявився більшим, а оригінал і так придатний — беремо оригінал
    if (blob.size >= file.size && k === 1 && WEB_SAFE.test(file.type)) return { ...original, width, height };
    const name = (file.name.replace(/\.[^.]+$/, '') || 'photo') + (EXT[blob.type] || '.jpg');
    return { blob, name, width: w, height: h };
  } catch {
    return original;
  }
}

/** Знімає кадр з відео для обкладинки + визначає тривалість. */
export function videoThumb(source) {
  return new Promise((resolve) => {
    const v = document.createElement('video');
    const url = typeof source === 'string' ? source : URL.createObjectURL(source);
    let done = false;
    const finish = (res) => {
      if (done) return;
      done = true;
      if (typeof source !== 'string') URL.revokeObjectURL(url);
      v.removeAttribute('src');
      v.load();
      resolve(res);
    };
    v.muted = true;
    v.playsInline = true;
    v.preload = 'auto';
    v.crossOrigin = 'anonymous';
    v.onloadedmetadata = () => {
      v.currentTime = Math.min(Math.max(1, v.duration * 0.2), Math.max(0, v.duration - 0.1)) || 0;
    };
    v.onseeked = async () => {
      const duration = v.duration || 0;
      try {
        const k = Math.min(1, 640 / (v.videoWidth || 640));
        const c = document.createElement('canvas');
        c.width = Math.round((v.videoWidth || 640) * k);
        c.height = Math.round((v.videoHeight || 360) * k);
        c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
        const blob = await new Promise((r) => c.toBlob(r, 'image/jpeg', 0.85));
        finish({ blob, duration });
      } catch {
        finish({ blob: null, duration });
      }
    };
    v.onerror = () => finish({ blob: null, duration: 0 });
    setTimeout(() => finish({ blob: null, duration: v.duration || 0 }), 15000);
    v.src = url;
  });
}

/** Кадр з відео, що вже відтворюється на сторінці. */
export function frameFromVideo(v) {
  return new Promise((resolve) => {
    try {
      const k = Math.min(1, 640 / v.videoWidth);
      const c = document.createElement('canvas');
      c.width = Math.round(v.videoWidth * k);
      c.height = Math.round(v.videoHeight * k);
      c.getContext('2d').drawImage(v, 0, 0, c.width, c.height);
      c.toBlob(resolve, 'image/jpeg', 0.85);
    } catch {
      resolve(null);
    }
  });
}

/* ---------- Теги аудіо ---------- */

function decodeText(bytes, enc) {
  try {
    if (enc === 1) return new TextDecoder('utf-16').decode(bytes);
    if (enc === 2) return new TextDecoder('utf-16be').decode(bytes);
    if (enc === 3) return new TextDecoder('utf-8').decode(bytes);
    // «latin1» у старих MP3 дуже часто насправді windows-1251
    const hasHigh = bytes.some((b) => b >= 0xc0);
    return new TextDecoder(hasHigh ? 'windows-1251' : 'latin1').decode(bytes);
  } catch {
    return '';
  }
}

const clean = (s) => s.replace(/\0/g, '').trim();

async function readId3(file) {
  const head = new Uint8Array(await file.slice(0, 10).arrayBuffer());
  const tags = {};
  if (head[0] === 0x49 && head[1] === 0x44 && head[2] === 0x33) {
    const ver = head[3];
    const size = ((head[6] & 0x7f) << 21) | ((head[7] & 0x7f) << 14) | ((head[8] & 0x7f) << 7) | (head[9] & 0x7f);
    const buf = new Uint8Array(await file.slice(10, 10 + Math.min(size, 512 * 1024)).arrayBuffer());
    let p = 0;
    while (p + 10 < buf.length) {
      const id = String.fromCharCode(buf[p], buf[p + 1], buf[p + 2], buf[p + 3]);
      if (!/^[A-Z0-9]{4}$/.test(id)) break;
      const fs = ver === 4
        ? ((buf[p + 4] & 0x7f) << 21) | ((buf[p + 5] & 0x7f) << 14) | ((buf[p + 6] & 0x7f) << 7) | (buf[p + 7] & 0x7f)
        : (buf[p + 4] << 24) | (buf[p + 5] << 16) | (buf[p + 6] << 8) | buf[p + 7];
      if (fs <= 0 || p + 10 + fs > buf.length) break;
      if (['TIT2', 'TPE1', 'TALB', 'TRCK'].includes(id)) {
        const data = buf.subarray(p + 10, p + 10 + fs);
        tags[id] = clean(decodeText(data.subarray(1), data[0]));
      }
      p += 10 + fs;
    }
  }
  if ((!tags.TIT2 || !tags.TALB || !tags.TRCK) && file.size > 128) {
    const tail = new Uint8Array(await file.slice(file.size - 128).arrayBuffer());
    if (tail[0] === 0x54 && tail[1] === 0x41 && tail[2] === 0x47) {
      tags.TIT2 ||= clean(decodeText(tail.subarray(3, 33), 0));
      tags.TPE1 ||= clean(decodeText(tail.subarray(33, 63), 0));
      tags.TALB ||= clean(decodeText(tail.subarray(63, 93), 0));
      if (!tail[125]) tags.TRCK ||= tail[126];
    }
  }
  return { title: tags.TIT2 || '', artist: tags.TPE1 || '', album: tags.TALB || '', track_no: parseInt(tags.TRCK, 10) || 0 };
}

function audioDuration(file) {
  return new Promise((resolve) => {
    const a = document.createElement('audio');
    const url = URL.createObjectURL(file);
    const done = (d) => {
      URL.revokeObjectURL(url);
      resolve(Number.isFinite(d) ? d : 0);
    };
    a.preload = 'metadata';
    a.onloadedmetadata = () => done(a.duration);
    a.onerror = () => done(0);
    setTimeout(() => done(a.duration || 0), 8000);
    a.src = url;
  });
}

export async function audioMeta(file) {
  const [tags, duration] = await Promise.all([readId3(file).catch(() => ({})), audioDuration(file)]);
  let { artist = '', title = '' } = tags;
  if (!title) {
    const base = file.name.replace(/\.[^.]+$/, '').replace(/_/g, ' ');
    const parts = base.split(/\s+[-–—]\s+/);
    if (parts.length >= 2) {
      artist = artist || parts[0].trim();
      title = parts.slice(1).join(' - ').trim();
    } else title = base.trim();
  }
  return { artist, title, album: tags.album, track_no: tags.track_no, duration };
}

/* ---------- Вікно прогресу завантаження ---------- */

export function progressBox(title = tr('Завантаження')) {
  const box = modal({
    title,
    width: 420,
    body: html`<div class="upload_box">
      <div class="upload_name"></div>
      <div class="progress"><div class="progress_fill"></div></div>
      <div class="upload_info"></div>
    </div>`,
  });
  const name = $('.upload_name', box.body);
  const fill = $('.progress_fill', box.body);
  const info = $('.upload_info', box.body);
  return {
    close: box.close,
    set(label, fraction, extra = '') {
      if (label !== null) name.textContent = label;
      fill.style.width = `${Math.round(fraction * 100)}%`;
      info.textContent = extra || `${Math.round(fraction * 100)}%`;
    },
  };
}

/** Завантажити один файл з вікном прогресу. */
export async function uploadWithProgress(path, fd, { title = tr('Завантаження'), label = '', size = 0 } = {}) {
  const pb = progressBox(title);
  pb.set(label, 0);
  try {
    return await upload(path, fd, (f) => pb.set(null, f, size ? tr`${fsize(size * f)} з ${fsize(size)}` : ''));
  } finally {
    pb.close();
  }
}
