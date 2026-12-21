/**
 * Вбудований плеєр для відео з диска: файл грає як є, у повному розмірі, без копії в кеші.
 *
 * Браузер у застосунку (Electron, WebView на Android) сам відтворює H.264, H.265, VP9 і AV1, але не з будь-якого
 * контейнера і не з будь-яким звуком. Тож ffmpeg на льоту, з того місця, куди людина перемотала, пакує файл
 * у фрагментований MP4, а плеєр сторінки (web/js/streamplayer.js) згодовує його тегу <video> через Media Source:
 * - відео, яке браузер уміє, лише переноситься в MP4 — без перекодування, якість і розмір оригіналу;
 * - звук AC3, DTS, MP3, FLAC… стає AAC (стерео), AAC переноситься як є;
 * - і лише відео, яке браузер не відтворить (MPEG-4 з AVI, H.264 10 біт, H.265 там, де його не вміють),
 *   перекодовується в H.264 — теж у своєму розмірі (більше за 1080p зменшується, щоб встигати).
 * Мітки часу в потоці — справжні (від початку файлу), тож перемотка, історія перегляду й субтитри не плутаються.
 *
 * Звукову доріжку можна вибрати (a=номер), субтитри з файлу (текстові: SRT, ASS, WebVTT) і з файлів поруч
 * («Фільм.ukr.srt» біля «Фільм.mkv») віддаються як WebVTT.
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { FFMPEG, ffmpegCaps, h264HwArgs, hwFailed, HW_MOVFLAGS } from './media.js';
import { mediaFile, probeCached, signedUrl, extOf, cleanRel, plan } from './library.js';
import { isSmb, smbList, smbOpen } from './smb.js';
import { fail } from './util.js';
import { langNow, tr } from './i18n.js';

const TEXT_SUBS = ['subrip', 'srt', 'ass', 'ssa', 'webvtt', 'mov_text', 'text'];
const SIDE_SUBS = ['srt', 'vtt', 'ass', 'ssa'];
const MAX_SIDE_BYTES = 5 * 1024 * 1024;
const MAX_STREAMS = 8; // скільки ffmpeg на перегляд може працювати одночасно на весь сервер
const MAX_HEIGHT = 1080; // перекодоване відео більше за 1080p зменшується, щоб ffmpeg встигав
// на телефоні без апаратного кодера libx264 — найшвидший із пристойних пресетів, щоб встигати за переглядом
const SOFT_PRESET = process.platform === 'android' ? 'superfast' : 'veryfast';

const names = Object.fromEntries(['uk', 'en'].map((l) => [l, new Intl.DisplayNames([l], { type: 'language' })]));
/** «ukr» → «Українська» (мовою людини); невідома чи порожня мова — ''. */
export function langName(code) {
  if (!code || code === 'und') return '';
  try {
    const n = names[langNow()].of(code);
    if (n && n !== code && n !== 'root') return n[0].toUpperCase() + n.slice(1);
  } catch {}
  return code;
}

/** Що браузер вміє відтворювати через Media Source (каже сама сторінка): { hevc, hevc10, vp9, av1 }. */
export function clientCaps(c) {
  if (!c || typeof c !== 'object') c = {};
  return { mse: !!c.mse, hevc: !!c.hevc, hevc10: !!c.hevc10, vp9: !!c.vp9, av1: !!c.av1 };
}

const EIGHT_BIT = ['yuv420p', 'yuvj420p', ''];
const TEN_BIT = ['yuv420p10le', 'yuv420p10'];

/** Чи можна перенести відео як є, без перекодування. */
export function canCopy(v, caps) {
  if (!v) return false;
  if (v.codec === 'h264') return EIGHT_BIT.includes(v.pix_fmt) && !/4:4:4|4:2:2|Hi10|High 10/i.test(v.profile);
  if (v.codec === 'hevc') return (caps.hevc && EIGHT_BIT.includes(v.pix_fmt)) || (caps.hevc10 && TEN_BIT.includes(v.pix_fmt));
  if (v.codec === 'vp9') return caps.vp9 && [...EIGHT_BIT, ...TEN_BIT].includes(v.pix_fmt);
  if (v.codec === 'av1') return caps.av1 && [...EIGHT_BIT, ...TEN_BIT].includes(v.pix_fmt);
  return false;
}

const hex = (n) => Math.max(0, Math.min(255, n | 0)).toString(16).padStart(2, '0');
/** Рядок кодеків для MediaSource.addSourceBuffer: що буде в потоці. */
export function mimeOf(info, copy) {
  const v = info.video;
  let vc = 'avc1.640028';
  if (copy && v.codec === 'h264') {
    const prof = { baseline: '42', 'constrained baseline': '42', main: '4d', extended: '58', high: '64' }[v.profile.toLowerCase()] || '64';
    vc = `avc1.${prof}${prof === '42' ? 'e0' : '00'}${hex(v.level || 40)}`;
  } else if (copy && v.codec === 'hevc') {
    vc = TEN_BIT.includes(v.pix_fmt) ? `hvc1.2.4.L${v.level || 120}.90` : `hvc1.1.6.L${v.level || 120}.90`;
  } else if (copy && v.codec === 'vp9') {
    vc = TEN_BIT.includes(v.pix_fmt) ? 'vp09.02.40.10' : 'vp09.00.40.08';
  } else if (copy && v.codec === 'av1') {
    vc = TEN_BIT.includes(v.pix_fmt) ? 'av01.0.08M.10' : 'av01.0.08M.08';
  }
  return `video/mp4; codecs="${info.audios.length ? `${vc}, mp4a.40.2` : vc}"`;
}

const trackLabel = (t, i, what) => [langName(t.lang), t.title].filter(Boolean).join(' — ') || `${what} ${i + 1}`;

/** Файли субтитрів поруч з відео: «Фільм.srt», «Фільм.ukr.srt»… → [{ name, label, lang }]. */
async function sideSubs(folder, rel) {
  const dir = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  const base = path.posix.basename(rel).replace(/\.[^.]+$/, '').toLowerCase();
  let names = [];
  try {
    names = isSmb(folder.path)
      ? (await smbList(folder, dir)).filter((x) => !x.dir).map((x) => x.name)
      : fs.readdirSync(path.join(folder.path, dir));
  } catch {
    return [];
  }
  return names
    .filter((n) => n.toLowerCase().startsWith(`${base}.`) && SIDE_SUBS.includes(extOf(n)))
    .sort()
    .map((name) => {
      const mid = name.slice(base.length + 1, -(extOf(name).length + 1));
      const lang = (mid.match(/(?:^|\.)([a-z]{2,3})(?:\.|$)/i) || [])[1] || '';
      const named = langName(lang.toLowerCase());
      return { name, lang: named ? lang.toLowerCase() : '', label: [named !== lang ? named : '', mid].filter(Boolean).join(' — ') || tr('З файлу') };
    });
}

/**
 * Як дивитися відео у вбудованому плеєрі: { mode: 'stream', url, mime, intact, direct, audio: [...], subs: [...] }
 * або null — тоді працює звичайний шлях (файл як є чи копія в кеші): немає ffmpeg чи сторінка не вміє Media Source.
 */
export async function streamPlan(folder, rel, client) {
  const caps = clientCaps(client);
  const ff = ffmpegCaps();
  if (!caps.mse || !ff.ffmpeg || !ff.audio) return null;
  const { full, rel: clean, st, input } = await mediaFile(folder, rel);
  const info = await probeCached(full, st, input).catch(() => null);
  if (!info?.video) return null;
  const copy = canCopy(info.video, caps);
  if (!copy && !ff.video) return null;
  const base = signedUrl('stream', folder.id, clean);
  const subsUrl = signedUrl('subs', folder.id, clean);
  const audioDefault = Math.max(0, info.audios.findIndex((a) => a.default));
  const subs = [];
  info.subs.forEach((s, i) => {
    if (TEXT_SUBS.includes(s.codec)) subs.push({ id: `s${i}`, label: trackLabel(s, i, tr('Субтитри')) + (s.forced ? tr(' (лише написи)') : ''), lang: s.lang, forced: s.forced, url: `${subsUrl}&i=${i}` });
  });
  for (const f of await sideSubs(folder, clean)) subs.push({ id: `x:${f.name}`, label: tr`${f.label} · файл`, lang: f.lang, url: `${subsUrl}&x=${encodeURIComponent(f.name)}` });
  const original = signedUrl('file', folder.id, clean);
  return {
    status: 'ready',
    mode: 'stream',
    // MP4 чи WebM, які браузер відтворить і сам, з першою звуковою доріжкою грають просто з файлу
    direct: plan(extOf(full), info) === 'direct' ? original : '',
    url: `${base}&v=${copy ? 'copy' : 'enc'}`,
    mime: mimeOf(info, copy),
    intact: copy, // відео йде без перекодування
    codec: info.video.codec,
    original,
    size: st.size,
    duration: info.duration,
    width: info.video.width,
    height: info.video.height,
    audio: info.audios.map((a, i) => ({ label: trackLabel(a, i, tr('Доріжка')), lang: a.lang, codec: a.codec, channels: a.channels })),
    audioDefault,
    subs,
  };
}

/** Бітрейт для апаратного кодера (кбіт/с): за розміром кадру після зменшення до 1080p — від 1,5 до 8 Мбіт/с. */
export function hwKbps(v) {
  const h = Math.min(MAX_HEIGHT, v.height || MAX_HEIGHT);
  const w = v.height ? (v.width * h) / v.height : (h * 16) / 9;
  return Math.max(1500, Math.min(8000, Math.round((w * h * 3) / 1000)));
}

/**
 * Аргументи ffmpeg для потоку з секунди t: звукова доріжка audio, відео як є (copy) чи перекодоване —
 * апаратним кодером телефона (hw — його pix_fmt) або libx264.
 */
export function streamArgs(input, info, { t = 0, audio = 0, copy = true, hw = '' } = {}) {
  if (copy) hw = '';
  const a = info.audios[audio] ? audio : 0;
  const snd = info.audios[a];
  const args = ['-hide_banner', '-nostdin', '-loglevel', 'error', '-fflags', '+genpts'];
  // як є — з ключового кадру перед t (інакше нічого показати), перекодоване — рівно з t
  if (t > 0) args.push(...(copy ? ['-noaccurate_seek'] : []), '-ss', t.toFixed(3));
  args.push('-i', input, '-map', '0:v:0', ...(snd ? ['-map', `0:a:${a}`] : []), '-sn', '-dn', '-map_metadata', '-1', '-map_chapters', '-1');
  if (copy) {
    args.push('-c:v', 'copy');
    if (info.video.codec === 'hevc') args.push('-tag:v', 'hvc1');
  } else {
    args.push('-vf', `scale=w=-2:h='min(${MAX_HEIGHT},trunc(ih/2)*2)'`);
    if (hw) args.push(...h264HwArgs(hw, hwKbps(info.video)));
    else args.push('-c:v', 'libx264', '-preset', SOFT_PRESET, '-crf', '20', '-pix_fmt', 'yuv420p', '-profile:v', 'high');
  }
  if (snd) {
    const aacOk = snd.codec === 'aac' && (!snd.profile || snd.profile === 'LC') && snd.channels <= 2;
    args.push(...(aacOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '192k', '-ac', '2']));
  }
  // справжні мітки часу (від початку файлу): плеєр ставить шматки туди, де вони в фільмі
  args.push('-copyts', '-avoid_negative_ts', 'disabled', '-use_editlist', '0');
  if (Math.abs(info.start) > 0.001) args.push('-output_ts_offset', (-info.start).toFixed(3));
  args.push('-f', 'mp4', '-movflags', `frag_keyframe+empty_moov+default_base_moof+frag_discont${hw ? HW_MOVFLAGS : ''}`, '-frag_duration', '2000000', 'pipe:1');
  return args;
}

const running = new Set();
/**
 * ffmpeg, чий вихід іде просто у відповідь; браузер закрив з’єднання (перемотав, пішов) — процес зупиняється.
 * fallback — аргументи на випадок, коли апаратний кодер не дав жодного фрагмента відео: тоді відповідь ще не почалася,
 * і той самий запит обслуговує libx264 (а апаратний кодер більше не пробується).
 */
function pipeFfmpeg(req, res, args, type, { input = null, fallback = null } = {}) {
  // забагато одночасно — найстаріший перегляд поступається
  while (running.size >= MAX_STREAMS) {
    const old = running.values().next().value;
    running.delete(old);
    old.evicted = true;
    old.kill('SIGKILL');
  }
  const p = spawn(FFMPEG, args, { stdio: [input ? 'pipe' : 'ignore', 'pipe', 'pipe'] });
  running.add(p);
  let err = '';
  let gone = false; // браузер пішов сам
  let started = !fallback;
  p.stderr.on('data', (d) => { err = (err + d).slice(-2000); });
  const stop = () => {
    running.delete(p);
    if (p.exitCode === null) p.kill('SIGKILL');
  };
  const leave = () => {
    gone = true;
    stop();
  };
  const begin = () => res.status(200).set({ 'Content-Type': type, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  p.on('error', (e) => {
    stop();
    if (!res.headersSent) res.status(500).type('text/plain; charset=utf-8').send(tr('ffmpeg не запустився'));
    console.error(tr`  [плеєр] ${e.message}`);
  });
  p.on('close', (code) => {
    running.delete(p);
    if (!started) {
      if (gone || p.evicted || res.writableEnded) return;
      console.error(tr`  [плеєр] апаратний кодер: ${err.trim().split('\n').slice(-2).join(' | ') || tr`немає відео (код ${code})`}`);
      hwFailed();
      pipeFfmpeg(req, res, fallback, type, { input });
      return;
    }
    if (code && code !== 255 && !res.writableEnded && err) console.error(tr`  [плеєр] ffmpeg: ${err.trim().split('\n').slice(-2).join(' | ')}`);
  });
  if (started) {
    begin();
    p.stdout.pipe(res);
  } else {
    // відповідь починається з першим фрагментом відео (moof), а доти вихід ffmpeg чекає тут
    const head = [];
    const onData = (d) => {
      head.push(d);
      const buf = Buffer.concat(head);
      if (!buf.includes('moof') && buf.length < 8 << 20) return;
      started = true;
      p.stdout.off('data', onData);
      begin();
      res.write(buf);
      p.stdout.pipe(res);
    };
    p.stdout.on('data', onData);
  }
  if (input) {
    p.stdin.on('error', () => {});
    p.stdin.end(input);
  }
  req.on('close', leave);
  res.on('close', leave);
}

/** /library/stream/<папка>/<файл>?…&t=секунди&a=доріжка&v=copy|enc — сам потік. */
export async function sendStream(req, res, folder, rel) {
  if (folder.kind !== 'video') fail(404, tr('Файл не знайдено'));
  const { full, st, input } = await mediaFile(folder, rel);
  const info = await probeCached(full, st, input);
  if (!info.video) fail(415, tr('У файлі немає відеодоріжки'));
  const t = Math.max(0, Math.min(Number(req.query.t) || 0, Math.max(0, info.duration - 1)));
  const copy = req.query.v !== 'enc' && ['h264', 'hevc', 'vp9', 'av1'].includes(info.video.codec);
  if (!copy && !ffmpegCaps().video) fail(415, tr('Щоб перетворювати таке відео, ffmpeg на сервері потрібен з кодеком libx264'));
  const opts = { t, audio: Number(req.query.a) || 0, copy };
  const hw = copy ? '' : ffmpegCaps().hw;
  pipeFfmpeg(req, res, streamArgs(input, info, { ...opts, hw }), 'video/mp4', { fallback: hw ? streamArgs(input, info, opts) : null });
}

/* ---------- Субтитри ---------- */

/** Текст файлу субтитрів: UTF-8, UTF-16 чи (для старих російських і українських) Windows-1251. */
export function decodeText(buf) {
  if (buf[0] === 0xff && buf[1] === 0xfe) return new TextDecoder('utf-16le').decode(buf);
  if (buf[0] === 0xfe && buf[1] === 0xff) return new TextDecoder('utf-16be').decode(buf);
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1251').decode(buf);
  }
}

/** SRT → WebVTT: кома в часі стає крапкою. */
export function srtToVtt(text) {
  const body = text.replace(/^﻿/, '').replace(/\r\n?/g, '\n')
    .replace(/(\d{1,2}:\d{2}:\d{2}),(\d{1,3})/g, (m, hms, ms) => `${hms.padStart(8, '0')}.${ms.padEnd(3, '0')}`);
  return `WEBVTT\n\n${body.trim()}\n`;
}

async function readSide(folder, rel) {
  if (isSmb(folder.path)) {
    const f = await smbOpen(folder, rel);
    if (f.size > MAX_SIDE_BYTES) {
      f.close?.();
      fail(413, tr('Завеликий файл субтитрів'));
    }
    const parts = [];
    for await (const c of f.stream(0, Math.max(0, f.size - 1))) parts.push(c);
    return Buffer.concat(parts);
  }
  const full = path.join(folder.path, rel);
  if (fs.statSync(full).size > MAX_SIDE_BYTES) fail(413, tr('Завеликий файл субтитрів'));
  return fs.readFileSync(full);
}

/** /library/subs/<папка>/<файл>?…&i=номер (з самого відео, з секунди t) або &x=ім’я (файл поруч) — WebVTT. */
export async function sendSubs(req, res, folder, rel) {
  if (folder.kind !== 'video') fail(404, tr('Файл не знайдено'));
  const { full, st, input, rel: clean } = await mediaFile(folder, rel);
  if (req.query.x !== undefined) {
    const name = String(req.query.x);
    const ok = (await sideSubs(folder, clean)).some((s) => s.name === name);
    if (!ok || name.includes('/') || name.includes('\\')) fail(404, tr('Субтитрів не знайдено'));
    const dir = clean.includes('/') ? clean.slice(0, clean.lastIndexOf('/') + 1) : '';
    const text = decodeText(await readSide(folder, cleanRel(dir + name)));
    const ext = extOf(name);
    if (ext === 'srt' || ext === 'vtt') {
      res.set('Cache-Control', 'private, max-age=600');
      return res.type('text/vtt; charset=utf-8').send(ext === 'srt' ? srtToVtt(text) : text.replace(/^﻿/, ''));
    }
    // ASS/SSA — через ffmpeg (стилі губляться, текст лишається)
    return pipeFfmpeg(req, res, ['-hide_banner', '-nostdin', '-loglevel', 'error', '-f', ext, '-i', 'pipe:0', '-c:s', 'webvtt', '-f', 'webvtt', 'pipe:1'],
      'text/vtt; charset=utf-8', { input: Buffer.from(text) });
  }
  const info = await probeCached(full, st, input);
  const i = Number(req.query.i);
  if (!Number.isInteger(i) || !info.subs[i] || !TEXT_SUBS.includes(info.subs[i].codec)) fail(404, tr('Субтитрів не знайдено'));
  const t = Math.max(0, Number(req.query.t) || 0);
  // з місця перегляду й далі, поки не скінчиться файл: репліки приходять одна за одною, плеєр додає їх у міру появи;
  // читаємо в 12 разів швидше за перегляд — і встигаємо, і не забираємо диск у самого відео
  pipeFfmpeg(req, res, [
    '-hide_banner', '-nostdin', '-loglevel', 'error', '-readrate', '12', '-readrate_initial_burst', '60',
    ...(t > 0 ? ['-ss', t.toFixed(3)] : []), '-i', input, '-map', `0:s:${i}`,
    '-copyts', ...(Math.abs(info.start) > 0.001 ? ['-output_ts_offset', (-info.start).toFixed(3)] : []),
    '-c:s', 'webvtt', '-flush_packets', '1', '-f', 'webvtt', 'pipe:1',
  ], 'text/vtt; charset=utf-8');
}

export const streamCount = () => running.size;
