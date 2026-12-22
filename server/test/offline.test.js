// Збереження офлайн (застосунок для комп’ютера): сервер готує копію потрібної якості,
// а застосунок завантажує її за підписаним посиланням.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, waitFor, form, file } from './helpers.js';
import { video, wav, dims, hasFfmpeg } from './fixtures.js';

const skip = hasFfmpeg ? false : 'ffmpeg не встановлено';

let srv;
let owner;
let olena;
let nas;
let films;
let music;
let tmp;

before(async () => {
  srv = await startServer();
  owner = await srv.register('oleksii', 'Олексій');
  olena = await srv.register('olena', 'Олена');
  nas = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-nas-'));
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-dl-'));
  const put = (rel, data) => {
    fs.mkdirSync(path.dirname(path.join(nas, rel)), { recursive: true });
    fs.writeFileSync(path.join(nas, rel), data);
  };
  if (hasFfmpeg) {
    put('Фільми/Кіно.mkv', await video('k.mkv', ['-vf', 'scale=1280:720', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3']));
    put('Фільми/Кліп.mp4', await video('c.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']));
    put('Музика/Пісня.flac', await video('p.flac', ['-vn', '-c:a', 'flac']));
  }
  put('Музика/Запис.wav', wav(1));
  films = (await owner.post('/device/library', { name: 'Фільми', path: path.join(nas, 'Фільми'), kind: 'video' })).body;
  music = (await owner.post('/device/library', { name: 'Музика', path: path.join(nas, 'Музика'), kind: 'audio' })).body;
});

after(async () => {
  await srv.close();
  fs.rmSync(nas, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
});

/** Питати, поки копія не готова (як це робить застосунок). */
async function prepare(who, body) {
  return waitFor(async () => {
    const r = await who.post('/offline/prepare', body);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    return r.body.status !== 'converting' && r.body;
  }, { timeout: 60000, step: 150 });
}

/** Завантажити, як застосунок, і повернути шлях до файлу. */
async function download(url, name) {
  const r = await fetch(srv.base + url);
  assert.equal(r.status, 200, url);
  const out = path.join(tmp, name);
  fs.writeFileSync(out, Buffer.from(await r.arrayBuffer()));
  return out;
}

test('варіанти якості: лише менші за оригінал, з оцінкою розміру', { skip }, async () => {
  const kino = (await olena.post('/offline/options', { folder: films.id, path: 'Кіно.mkv' })).body;
  assert.equal(kino.kind, 'video');
  assert.deepEqual([kino.width, kino.height], [1280, 720]);
  assert.deepEqual(kino.options.map((o) => o.quality), ['360', '480', 'orig'], '720p і більше — не менші за оригінал');
  assert.ok(kino.options.every((o) => o.est > 0));
  assert.ok(kino.options[0].est < kino.options[1].est, '360p легше за 480p');

  const clip = (await olena.post('/offline/options', { folder: films.id, path: 'Кліп.mp4' })).body;
  assert.deepEqual(clip.options.map((o) => o.quality), ['orig'], 'відео 360p стискати вже нікуди');

  const song = (await olena.post('/offline/options', { folder: music.id, path: 'Пісня.flac' })).body;
  assert.equal(song.kind, 'audio');
  assert.equal(song.options.at(-1).quality, 'orig');
  assert.ok(song.duration > 1.5);
});

test('відео з диска в 360p: копія 640×360 за підписаним посиланням; удруге — одразу готова', { skip }, async () => {
  const p = await prepare(olena, { folder: films.id, path: 'Кіно.mkv', quality: '360' });
  assert.equal(p.status, 'ready', JSON.stringify(p));
  assert.deepEqual([p.ext, p.quality, p.mode], ['mp4', '360', 'transcode']);
  assert.match(p.url, /^\/library\/copy\/0\/[0-9a-f]{40}\.mp4\?e=\d+&s=/);
  assert.equal(dims(await download(p.url, 'k360.mp4')), '640x360');
  assert.ok(p.size > 0);

  const again = (await olena.post('/offline/prepare', { folder: films.id, path: 'Кіно.mkv', quality: '360' })).body;
  assert.equal(again.status, 'ready');
  assert.equal(again.url.split('?')[0], p.url.split('?')[0]);

  assert.equal((await fetch(srv.base + p.url.replace(/s=[^&]+/, 's=AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'))).status, 403);
  assert.equal((await fetch(srv.base + p.url.replace(/[0-9a-f]{40}/, '0'.repeat(40)))).status, 403, 'чужий файл — інший підпис');
  assert.equal((await srv.anon.post('/offline/prepare', { folder: films.id, path: 'Кіно.mkv', quality: '360' })).status, 401);
});

test('оригінал: MP4 — як є; MKV з H.264 лише перепаковується; 360p-відео в 360p не стискається вдруге', { skip }, async () => {
  const mp4 = await prepare(olena, { folder: films.id, path: 'Кліп.mp4', quality: 'orig' });
  assert.equal(mp4.mode, 'original');
  assert.match(mp4.url, /^\/library\/file\//);

  const mkv = await prepare(olena, { folder: films.id, path: 'Кіно.mkv', quality: 'orig' });
  assert.deepEqual([mkv.status, mkv.mode, mkv.ext], ['ready', 'remux', 'mp4']);
  assert.equal(dims(await download(mkv.url, 'kremux.mp4')), '1280x720');

  const small = await prepare(olena, { folder: films.id, path: 'Кліп.mp4', quality: '360' });
  assert.deepEqual([small.mode, small.quality], ['original', 'orig'], 'файл і так не більший — береться як є й так і підписується');
});

test('відео з розділу «Відео»: 480p — копія; оригінал — файл як є', { skip }, async () => {
  const data = await video('v.mp4', ['-vf', 'scale=1280:720', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  const v = (await olena.post('/videos', form({ video: file('Свято.mp4', data, 'video/mp4') }))).body;
  const p = await prepare(owner, { video: v.id, quality: '480' });
  assert.equal(p.status, 'ready', JSON.stringify(p));
  assert.equal(dims(await download(p.url, 'v480.mp4')), '854x480');
  const orig = await prepare(owner, { video: v.id, quality: 'orig' });
  assert.equal(orig.url, v.url);
});

test('музика: стиснення в M4A потрібного бітрейту; WAV в оригіналі — як є; пісня з розділу «Музика»', { skip }, async () => {
  const p = await prepare(olena, { folder: music.id, path: 'Пісня.flac', quality: '96' });
  assert.deepEqual([p.status, p.ext, p.quality], ['ready', 'm4a', '96']);
  const f = await download(p.url, 'song.m4a');
  assert.equal(fs.readFileSync(f).subarray(4, 8).toString(), 'ftyp', 'контейнер MP4/M4A');

  const w = await prepare(olena, { folder: music.id, path: 'Запис.wav', quality: 'orig' });
  assert.deepEqual([w.mode, w.quality], ['original', 'orig']);
  assert.match(w.url, /^\/library\/file\//);

  const a = (await olena.post('/audio', form({ audio: file('Гурт - Пісня.wav', wav(1), 'audio/wav') }))).body;
  const ua = await prepare(olena, { audio: a.id, quality: 'orig' });
  assert.equal(ua.url, a.url);
});

test('неправильні запити: якість, нічого не вказано, шлях за межі папки, немає такого відео', async () => {
  assert.equal((await olena.post('/offline/prepare', { folder: films.id, path: 'Кліп.mp4', quality: '999' })).status, hasFfmpeg ? 400 : 404);
  assert.equal((await olena.post('/offline/prepare', {})).status, 400);
  assert.equal((await olena.post('/offline/prepare', { folder: films.id, path: '../Музика/Запис.wav' })).status, 404);
  assert.equal((await olena.post('/offline/prepare', { video: 999999 })).status, 404);
  assert.equal((await olena.post('/offline/options', { audio: 999999 })).status, 404);
});
