// Апаратний кодер телефона (MediaCodec) для перегляду відео з диска на льоту — без телефона: «ffmpeg» тут —
// обгортка над справжнім ffmpeg, що вдає, ніби в ньому є h264_mediacodec (насправді кодує libx264), або що кодер зламався.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer } from './helpers.js';
import { video, hasFfmpeg } from './fixtures.js';

const noFfmpeg = hasFfmpeg ? false : 'ffmpeg не встановлено';

const FAKE = `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
let args = process.argv.slice(2);
const note = (what) => fs.appendFileSync(process.env.FAKE_LOG, what + '\\n');
if (args.includes('-encoders')) {
  const r = spawnSync('ffmpeg', args, { encoding: 'utf8' });
  process.stdout.write(r.stdout + ' V....D h264_mediacodec       H.264 Android MediaCodec encoder (codec h264)\\n');
  process.exit(r.status);
}
const hw = args.indexOf('h264_mediacodec');
if (hw > 0) {
  const probe = args.includes('pipe:0');
  if (process.env.FAKE_HW === 'broken' && !probe) {
    note('hw-broken');
    process.stderr.write('MediaCodec: configure failed\\n');
    process.exit(1);
  }
  note(probe ? 'probe' : 'hw');
  args[hw] = 'libx264';
  for (const opt of ['-ndk_async', '-bitrate_mode']) {
    const i = args.indexOf(opt);
    if (i >= 0) args.splice(i, 2);
  }
  args.splice(hw + 1, 0, '-preset', 'ultrafast');
} else if (args.includes('libx264')) {
  note('x264');
}
process.exit(spawnSync('ffmpeg', args, { stdio: 'inherit' }).status ?? 1);
`;

let srv;
let owner;
let dir;
let log;
let films;
before(async () => {
  if (!hasFfmpeg) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-hw-'));
  const fake = path.join(dir, 'ffmpeg');
  fs.writeFileSync(fake, `#!${process.execPath}\n${FAKE}`, { mode: 0o755 });
  log = path.join(dir, 'calls.log');
  fs.writeFileSync(log, '');
  Object.assign(process.env, { FAKE_LOG: log, FAKE_HW: 'ok' });
  srv = await startServer({ FFMPEG_PATH: fake });
  owner = await srv.register('oleksii', 'Олексій', 'Поляков');
  fs.mkdirSync(path.join(dir, 'Кіно'));
  fs.writeFileSync(path.join(dir, 'Кіно', 'Старе.avi'), await video('s.avi', ['-vf', 'scale=1280:720', '-c:v', 'mpeg4', '-c:a', 'mp3']));
  films = (await owner.post('/device/library', { name: 'Кіно', path: path.join(dir, 'Кіно'), kind: 'video' })).body;
});
after(async () => {
  if (!srv) return;
  await srv.close();
  fs.rmSync(dir, { recursive: true, force: true });
});

const calls = () => fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean);

test('аргументи потоку: апаратний кодер з бітрейтом за розміром кадру, як є — без нього', { skip: noFfmpeg }, async () => {
  const { streamArgs, hwKbps } = await import('../src/stream.js');
  assert.equal(hwKbps({ width: 720, height: 304 }), 1500, 'не менше 1,5 Мбіт/с');
  assert.equal(hwKbps({ width: 1280, height: 720 }), 2765);
  assert.equal(hwKbps({ width: 3840, height: 2160 }), hwKbps({ width: 1920, height: 1080 }), '4K зменшується до 1080p');
  assert.equal(hwKbps({ width: 1920, height: 1080 }), 6221);

  const info = { start: 0, video: { codec: 'mpeg4', width: 720, height: 304 }, audios: [{ codec: 'ac3', channels: 6 }] };
  const hw = streamArgs('in.avi', info, { copy: false, hw: 'nv12' });
  assert.deepEqual(hw.slice(hw.indexOf('-c:v'), hw.indexOf('-c:v') + 12),
    ['-c:v', 'h264_mediacodec', '-ndk_async', '1', '-pix_fmt', 'nv12', '-b:v', '1500k', '-bitrate_mode', 'vbr', '-g', '60']);
  assert.match(hw[hw.indexOf('-movflags') + 1], /\+delay_moov$/, 'moov — після першого кадру: інакше MediaCodec не дає відео в MP4');
  const soft = streamArgs('in.avi', info, { copy: false });
  assert.equal(soft[soft.indexOf('-c:v') + 1], 'libx264');
  assert.doesNotMatch(soft.join(' '), /mediacodec|delay_moov/);
  const copy = streamArgs('in.mkv', { ...info, video: { codec: 'h264', width: 720, height: 304 } }, { copy: true, hw: 'nv12' });
  assert.equal(copy[copy.indexOf('-c:v') + 1], 'copy', 'що браузер грає сам — не перекодовується');
});

test('AVI на льоту: апаратний кодер; зламався — той самий запит доробляє libx264, і далі лише він', { skip: noFfmpeg }, async () => {
  const client = { mse: true, hevc: false, vp9: true, av1: false };
  const s = (await owner.post(`/library/${films.id}/play`, { path: 'Старе.avi', client })).body;
  assert.equal(s.mode, 'stream');
  assert.equal(s.intact, false);
  assert.deepEqual(calls(), ['probe'], 'кодер перевірено пробним кодуванням');

  const file = path.join(dir, 'stream.mp4');
  const save = async () => {
    const res = await fetch(`${srv.base}${s.url}&t=1`);
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
    const probe = (...args) => spawnSync('ffprobe', ['-v', 'error', ...args, '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim();
    assert.equal(probe('-show_entries', 'stream=codec_name,width,height', '-select_streams', 'v:0'), 'h264,1280,720');
    const start = Number(probe('-show_entries', 'packet=pts_time', '-select_streams', 'v:0', '-read_intervals', '%+#1'));
    assert.ok(Math.abs(start - 1) < 0.1, `рівно з 1 с: ${start}`);
  };

  await save();
  assert.deepEqual(calls(), ['probe', 'hw']);

  process.env.FAKE_HW = 'broken';
  await save();
  assert.deepEqual(calls(), ['probe', 'hw', 'hw-broken', 'x264'], 'глядач нічого не помітив');
  await save();
  assert.deepEqual(calls(), ['probe', 'hw', 'hw-broken', 'x264', 'x264'], 'зламаний кодер більше не пробується');
});
