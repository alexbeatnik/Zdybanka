// Тестові файли, створені на льоту: PNG, WAV, відео (через ffmpeg) і сторінка Telegram-каналу.
// Ними користуються і тести API (server/test), і UI-тести (e2e/run.mjs).
import { execFile, spawnSync } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

function crc32(buf) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}

/** PNG w×h; pixel(x, y) → [r, g, b]. */
export function png(w, h, pixel = (x, y) => [(x * 5) % 256, (y * 3) % 256, 140]) {
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) {
    const row = y * (w * 3 + 1);
    for (let x = 0; x < w; x++) raw.set(pixel(x, y), row + 1 + x * 3);
  }
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    const td = Buffer.concat([Buffer.from(type), data]);
    const crc = Buffer.alloc(4);
    crc.writeUInt32BE(crc32(td));
    return Buffer.concat([len, td, crc]);
  };
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** Стерео WAV із синусоїдою, що плавно затихає наприкінці. */
export function wav(seconds, freq = 440) {
  const rate = 44100;
  const n = rate * seconds;
  const data = Buffer.alloc(n * 4);
  for (let i = 0; i < n; i++) {
    const s = Math.round(Math.sin((2 * Math.PI * freq * i) / rate) * 0.3 * 32767 * Math.min(1, (n - i) / rate));
    data.writeInt16LE(s, i * 4);
    data.writeInt16LE(s, i * 4 + 2);
  }
  const h = Buffer.alloc(44);
  h.write('RIFF', 0);
  h.writeUInt32LE(36 + data.length, 4);
  h.write('WAVEfmt ', 8);
  h.writeUInt32LE(16, 16);
  h.writeUInt16LE(1, 20);
  h.writeUInt16LE(2, 22);
  h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * 4, 28);
  h.writeUInt16LE(4, 32);
  h.writeUInt16LE(16, 34);
  h.write('data', 36);
  h.writeUInt32LE(data.length, 40);
  return Buffer.concat([h, data]);
}

const iso = (sec) => new Date(sec * 1000).toISOString().replace('.000Z', '+00:00');

/**
 * Сторінка https://t.me/s/<username> з тією самою розміткою, що й у справжнього Telegram (грудень 2026).
 * post: { id, date (unix), html (вміст тексту), photo, video, thumb, src (адреса самого відео; без неї — «завелике»),
 *   fwd: { name, hidden }, service, poll }
 */
export const hasFfmpeg = spawnSync('ffmpeg', ['-version']).status === 0;

const runFile = promisify(execFile);

/** Двосекундне відео через ffmpeg; args — кодек і розмір кадру, контейнер — з розширення name. */
export async function video(name, args) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-vid-'));
  const out = path.join(dir, name);
  try {
    await runFile('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
      '-t', '2', ...args, out]);
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** Знімок з ffmpeg: name — з розширенням, що каже формат (.jpg, .tif…), source — джерело lavfi. */
export function still(name, source = 'testsrc2=size=640x480') {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-img-'));
  const out = path.join(dir, name);
  try {
    const r = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', source, '-frames:v', '1', out], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
    return fs.readFileSync(out);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/** JPEG з позначкою EXIF про поворот (6 — телефон тримали боком: показувати повернутим на 90° за годинниковою). */
export function withOrientation(jpeg, orientation) {
  const u16 = (n) => Buffer.from([n >> 8, n & 255]);
  const u32 = (n) => Buffer.from([n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
  const tiff = Buffer.concat([Buffer.from('MM\0*', 'latin1'), u32(8), u16(1), u16(0x0112), u16(3), u32(1), u16(orientation), u16(0), u32(0)]);
  const app1 = Buffer.concat([Buffer.from('Exif\0\0', 'latin1'), tiff]);
  return Buffer.concat([jpeg.subarray(0, 2), Buffer.from([0xff, 0xe1]), u16(app1.length + 2), app1, jpeg.subarray(2)]);
}

/** Ширина й висота кадру відео на диску, наприклад '640x360'. */
export function dims(file) {
  const r = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=p=0:s=x', file], { encoding: 'utf8' });
  return r.stdout.trim();
}

export function tgPage({ username, title, description = '', avatar = null, posts = [] }) {
  const msg = (p) => {
    if (p.service) {
      return `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message service_message js-widget_message" data-post="${username}/${p.id}">
  <div class="tgme_widget_message_bubble"><div class="tgme_widget_message_text js-message_text">Channel photo updated</div></div></div></div>`;
    }
    const fwd = !p.fwd ? '' : p.fwd.hidden
      ? `<div class="tgme_widget_message_forwarded_from accent_color">Forwarded from&nbsp;<span class="tgme_widget_message_forwarded_from_name"><span dir="auto">${p.fwd.name}</span></span></div>`
      : `<div class="tgme_widget_message_forwarded_from accent_color">Forwarded from&nbsp;<a class="tgme_widget_message_forwarded_from_name" href="https://t.me/other/1"><span dir="auto">${p.fwd.name}</span></a></div>`;
    const photo = p.photo
      ? `<a class="tgme_widget_message_photo_wrap 5451940153522855056 1269378735_460004496" href="https://t.me/${username}/${p.id}" style="width:800px;background-image:url('${p.photo}')">
  <div class="tgme_widget_message_photo" style="padding-top:100%"></div>
</a>` : '';
    const video = p.video
      ? `<a class="tgme_widget_message_video_player not_supported js-message_video_player" href="https://t.me/${username}/${p.id}"><i class="tgme_widget_message_video_thumb" style="background-image:url('${p.thumb}')"></i>
<div class="tgme_widget_message_video_wrap" style="width:720px;padding-top:133.3%">${p.src ? `<video src="${p.src}" class="tgme_widget_message_video js-message_video" width="100%" height="100%"></video>` : ''}</div>
<div class="message_video_play js-message_video_play"></div>
<time class="message_video_duration js-message_video_duration">2:01</time>
</a>` : '';
    const poll = p.poll ? '<div class="tgme_widget_message_poll js-poll"><div class="tgme_widget_message_poll_question">Питання?</div></div>' : '';
    const text = p.html !== undefined ? `<div class="tgme_widget_message_text js-message_text" dir="auto">${p.html}</div>` : '';
    return `<div class="tgme_widget_message_wrap js-widget_message_wrap"><div class="tgme_widget_message text_not_supported_wrap js-widget_message" data-post="${username}/${p.id}" data-view="eyJjIjotMX0">
  <div class="tgme_widget_message_user"><a href="https://t.me/${username}"><i class="tgme_widget_message_user_photo bgcolor0" data-content="T"><img src="${avatar || ''}"></i></a></div>
  <div class="tgme_widget_message_bubble">
    <div class="tgme_widget_message_author accent_color"><a class="tgme_widget_message_owner_name" href="https://t.me/${username}"><span dir="auto">${title}</span></a></div>
${fwd}
${photo}${video}${poll}${text}
<div class="tgme_widget_message_footer compact js-message_footer">
  <div class="tgme_widget_message_info short js-message_info">
    <span class="tgme_widget_message_views">44.8K</span><span class="copyonly"> views</span><span class="tgme_widget_message_meta"><a class="tgme_widget_message_date" href="https://t.me/${username}/${p.id}"><time datetime="${iso(p.date)}" class="time">12:14</time></a></span>
  </div>
</div>
  </div>
</div></div>`;
  };
  return `<!DOCTYPE html>
<html><head><meta charset="utf-8"><title>${title} – Telegram</title></head><body>
<div class="tgme_channel_info">
          <div class="tgme_channel_info_header">
            <i class="tgme_page_photo_image bgcolor0" data-content="T"><img src="${avatar || ''}"></i>
            <div class="tgme_channel_info_header_title_wrap">
              <div class="tgme_channel_info_header_title"><span dir="auto">${title}</span></div>
              <div class="tgme_channel_info_header_labels"><i class="verified-icon"> ✔</i></div>
            </div>
            <div class="tgme_channel_info_header_username"><a href="https://t.me/${username}">@${username}</a></div>
          </div>
          <div class="tgme_channel_info_counters"><div class="tgme_channel_info_counter"><span class="counter_value">130K</span> <span class="counter_type">subscribers</span></div></div>
          <div class="tgme_channel_info_description">${description}</div>
</div>
<section class="tgme_channel_history js-message_history">
${posts.map(msg).join('')}
</section>
</body></html>`;
}
