// Фото, відео й музика — зі справжнім стисненням через ffmpeg (якщо його немає, ці перевірки пропускаються).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer, form, file, waitFor, gone } from './helpers.js';
import { png, wav, video as makeVideo, dims, hasFfmpeg } from './fixtures.js';

const noFfmpeg = hasFfmpeg ? false : 'ffmpeg не встановлено';

/** Завантажити відео й дочекатися, поки сервер його стисне. */
async function uploadAndWait(user, name, data) {
  const v = (await user.post('/videos', form({ video: file(name, data, 'video/mp4') }))).body;
  assert.equal(v.status, 'queued');
  const ready = await waitFor(async () => {
    const r = (await user.get(`/videos/${v.id}`)).body;
    return r.status !== 'queued' && r;
  }, { timeout: 60000 });
  return { uploaded: v, ready };
}

let srv;
let olena;
let taras;
before(async () => {
  srv = await startServer({ MEDIA_COMPRESS: '1' });
  await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
  taras = await srv.register('taras', 'Тарас', 'Шевчук');
});
after(() => srv.close());

test('альбом: створити, завантажити кілька фото, обкладинка — останнє фото', async () => {
  assert.equal((await olena.post('/albums', { title: '' })).status, 400);
  const album = (await olena.post('/albums', { title: 'Літо на дачі', description: 'Серпень' })).body;
  const f = new FormData();
  for (let i = 0; i < 3; i++) f.append('photos', file(`p${i}.png`, png(50 + i, 40), 'image/png'));
  const up = await olena.post(`/albums/${album.id}/photos`, f);
  assert.equal(up.status, 201);
  assert.equal(up.body.items.length, 3);
  const got = await taras.get(`/albums/${album.id}`);
  assert.equal(got.body.count, 3);
  assert.equal(got.body.can_edit, false);
  assert.equal(got.body.cover, got.body.photos[0].url);
});

test('у чужий альбом фото не завантажити, чужий альбом не змінити', async () => {
  const album = (await olena.post('/albums', { title: 'Особисте' })).body;
  const r = await taras.post(`/albums/${album.id}/photos`, form({ photos: file('x.png', png(10, 10), 'image/png') }));
  assert.equal(r.status, 403);
  assert.equal((await taras.patch(`/albums/${album.id}`, { title: 'Моє' })).status, 403);
  assert.equal((await taras.del(`/albums/${album.id}`)).status, 403);
  assert.equal(fs.readdirSync(`${srv.dataDir}/uploads/photos`).filter((n) => n.startsWith('tmp')).length, 0);
});

test('фото: підпис, коментар, вподобайка, зробити аватаром, видалити', async () => {
  const album = (await olena.post('/albums', { title: 'Портрети' })).body;
  const p = (await olena.post(`/albums/${album.id}/photos`, form({ photos: file('me.png', png(30, 30), 'image/png') }))).body.items[0];
  assert.equal((await olena.patch(`/photos/${p.id}`, { caption: 'Це я' })).body.caption, 'Це я');
  assert.equal((await taras.patch(`/photos/${p.id}`, { caption: 'Хак' })).status, 403);
  assert.equal((await taras.post('/comments', { type: 'photo', id: p.id, text: 'Гарне фото' })).status, 201);
  assert.equal((await taras.post('/likes', { type: 'photo', id: p.id })).body.likes, 1);
  const av = await olena.post(`/photos/${p.id}/avatar`);
  assert.equal(av.body.user.avatar, p.url);
  assert.equal((await taras.post(`/photos/${p.id}/avatar`)).status, 403);
  const disk = srv.mediaPath(p.url);
  assert.equal((await olena.del(`/photos/${p.id}`)).status, 200);
  assert.ok(await gone(disk));
  assert.equal((await olena.get('/me')).body.user.avatar, null, 'аватар прибрано разом із фото');
});

test('видалити альбом — фото зникають з диска', async () => {
  const album = (await olena.post('/albums', { title: 'На видалення' })).body;
  const p = (await olena.post(`/albums/${album.id}/photos`, form({ photos: file('d.png', png(20, 20), 'image/png') }))).body.items[0];
  await olena.del(`/albums/${album.id}`);
  assert.ok(await gone(srv.mediaPath(p.url)));
  assert.equal((await olena.get(`/albums/${album.id}`)).status, 404);
});

test('музика: виконавець і назва з імені файлу «Гурт - Пісня»', async () => {
  const r = await olena.post('/audio', form({ audio: file('Океан Ельзи - Обійми.wav', wav(1), 'audio/wav') }));
  assert.equal(r.status, 201);
  assert.equal(r.body.artist, 'Океан Ельзи');
  assert.equal(r.body.title, 'Обійми');
  assert.equal(r.body.added, true);
});

test('музика: додати чужий трек собі й прибрати; редагувати й видаляти — лише власник', async () => {
  const a = (await olena.post('/audio', form({ audio: file('song.wav', wav(1), 'audio/wav'), artist: 'Гурт', title: 'Пісня' }))).body;
  const cover = () => form({ cover: file('cover.png', png(48, 48), 'image/png') });
  assert.equal((await taras.post(`/audio/${a.id}/cover`, cover())).status, 403);
  const result = await olena.post(`/audio/${a.id}/cover`, cover());
  assert.match(result.body.cover, /^\/media\/thumbs\//);
  assert.equal((await taras.post(`/audio/${a.id}/add`)).body.added, true);
  const list = await taras.get(`/audio?user_id=${taras.user.id}`);
  assert.equal(list.body.items.find((x) => x.id === a.id).cover, result.body.cover);
  assert.equal((await olena.del(`/audio/${a.id}/cover`)).body.cover, null);
  assert.equal((await taras.del(`/audio/${a.id}/add`)).body.added, false);
  assert.equal((await taras.patch(`/audio/${a.id}`, { title: 'Моя' })).status, 403);
  assert.equal((await taras.del(`/audio/${a.id}`)).status, 403);
  assert.equal((await olena.patch(`/audio/${a.id}`, { title: 'Нова назва' })).body.title, 'Нова назва');
  const found = await taras.get(`/audio/search?q=${encodeURIComponent('нова')}`);
  assert.ok(found.body.items.some((x) => x.id === a.id));
});

test('не-аудіо в музику не потрапляє', async () => {
  const r = await olena.post('/audio', form({ audio: file('notes.txt', 'hello', 'text/plain') }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /не схожий на аудіо/);
});

test('старий файл із невідомим розширенням доступний як вкладення', async () => {
  const url = '/media/videos/old-clip.txt';
  fs.writeFileSync(srv.mediaPath(url), 'old clip');
  const res = await fetch(srv.base + url);
  assert.equal(res.status, 200);
  assert.equal(res.headers.get('content-type'), 'application/octet-stream');
  assert.equal(res.headers.get('content-disposition'), 'attachment');
  assert.equal(await res.text(), 'old clip');
});

test('стиснення аудіо: WAV стає M4A й важить у рази менше', { skip: noFfmpeg }, async () => {
  const src = wav(6);
  const a = (await olena.post('/audio', form({ audio: file('Стиснення.wav', src, 'audio/wav'), duration: 6 }))).body;
  assert.equal(a.status, 'queued');
  assert.equal((await fetch(srv.base + a.url)).status, 200, 'файл доступний одразу, ще до стиснення');
  const ready = await waitFor(async () => {
    const r = (await olena.get(`/audio?user_id=${olena.user.id}`)).body.items.find((x) => x.id === a.id);
    return r.status !== 'queued' && r;
  }, { timeout: 30000 });
  assert.equal(ready.status, 'ready');
  assert.match(ready.url, /\.m4a$/);
  assert.ok(ready.size < src.length / 4, `${ready.size} байт замість ${src.length}`);
});

test('стиснення відео: MP4 1080p стає 360p, з’являється обкладинка', { skip: noFfmpeg }, async () => {
  const src = await makeVideo('big.mp4', ['-vf', 'scale=1920:1080', '-c:v', 'libx264', '-crf', '5', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  const { uploaded, ready } = await uploadAndWait(olena, 'Відео з дачі.mp4', src);
  assert.equal(uploaded.title, 'Відео з дачі');
  assert.equal(ready.status, 'ready');
  assert.match(ready.url, /\.mp4$/);
  assert.equal(dims(srv.mediaPath(ready.url)), '640x360');
  assert.ok(ready.size < src.length, `${ready.size} байт замість ${src.length}`);
  assert.ok(ready.thumb, 'сервер сам зробив обкладинку');
  assert.ok(ready.duration > 1);
});

test('вертикальне відео з телефона теж 360p: 1080×1920 → 360×640', { skip: noFfmpeg }, async () => {
  const src = await makeVideo('phone.mp4', ['-vf', 'scale=1080:1920', '-c:v', 'libx264', '-crf', '5', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  const { ready } = await uploadAndWait(olena, 'Сторіз.mp4', src);
  assert.equal(ready.status, 'ready');
  assert.equal(dims(srv.mediaPath(ready.url)), '360x640');
});

test('легке відео 360p у H.264 не перекодовується', { skip: noFfmpeg }, async () => {
  const src = await makeVideo('light.mp4', ['-c:v', 'libx264', '-crf', '30', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k']);
  const { uploaded, ready } = await uploadAndWait(olena, 'Легке.mp4', src);
  assert.equal(ready.status, 'ready');
  assert.equal(ready.url, uploaded.url, 'той самий файл');
  assert.equal(ready.size, src.length);
});

test('AVI перетворюється на MP4, який грає браузер', { skip: noFfmpeg }, async () => {
  const src = await makeVideo('old.avi', ['-c:v', 'mpeg4', '-c:a', 'mp3']);
  const v = (await olena.post('/videos', form({ video: file('Старе відео.avi', src, 'video/x-msvideo') }))).body;
  assert.equal(v.status, 'queued');
  const ready = await waitFor(async () => {
    const r = (await olena.get(`/videos/${v.id}`)).body;
    return r.status !== 'queued' && r;
  }, { timeout: 60000 });
  assert.equal(ready.status, 'ready');
  assert.match(ready.url, /\.mp4$/);
});

test('зіпсоване відео не висить у черзі вічно — стає «failed»', { skip: noFfmpeg }, async () => {
  const v = (await olena.post('/videos', form({ video: file('broken.avi', Buffer.alloc(4096, 7), 'video/x-msvideo') }))).body;
  const done = await waitFor(async () => {
    const r = (await olena.get(`/videos/${v.id}`)).body;
    return r.status !== 'queued' && r;
  }, { timeout: 30000 });
  assert.equal(done.status, 'failed');
});

test('видалити відео, поки воно стискається: на диску нічого не лишається', { skip: noFfmpeg }, async () => {
  const src = await makeVideo('del.mp4', ['-vf', 'scale=1280:720', '-c:v', 'libx264', '-crf', '5', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  await srv.idle();
  const list = (dir) => new Set(fs.readdirSync(`${srv.dataDir}/uploads/${dir}`));
  const was = { videos: list('videos'), thumbs: list('thumbs') };
  const v = (await olena.post('/videos', form({ video: file('Видалю одразу.mp4', src, 'video/mp4') }))).body;
  assert.equal((await olena.del(`/videos/${v.id}`)).status, 200);
  await srv.idle();
  const extra = (dir) => [...list(dir)].filter((n) => !was[dir].has(n));
  await waitFor(() => !extra('videos').length && !extra('thumbs').length, { timeout: 3000 }).catch(() => {});
  assert.deepEqual(extra('videos'), [], 'ні оригіналу, ні стисненої копії');
  assert.deepEqual(extra('thumbs'), [], 'і обкладинки теж');
});

test('відео: назва обов’язкова при редагуванні, чуже не змінити', async () => {
  const v = (await olena.post('/videos', form({ video: file('clip.webm', Buffer.from('1a45dfa3', 'hex'), 'video/webm'), title: 'Кліп' }))).body;
  assert.equal((await olena.patch(`/videos/${v.id}`, { title: '' })).status, 400);
  assert.equal((await taras.patch(`/videos/${v.id}`, { title: 'Моє' })).status, 403);
  assert.equal((await taras.del(`/videos/${v.id}`)).status, 403);
  assert.equal((await olena.del(`/videos/${v.id}`)).status, 200);
});

test('перегляди: чуже відео — раз від людини, а не за кожне відкриття; перевірка готовності (peek) і свої — не перегляд', async () => {
  const v = (await olena.post('/videos', form({ video: file('views.webm', Buffer.from('1a45dfa3', 'hex'), 'video/webm'), title: 'Перегляди' }))).body;
  const views = async () => (await olena.get(`/videos/${v.id}`)).body.views;
  assert.equal(await views(), 0, 'свої — не перегляд');
  for (let i = 0; i < 3; i++) assert.equal((await taras.get(`/videos/${v.id}`, { peek: 1 })).status, 200);
  assert.equal(await views(), 0, 'сторінка лише чекала, поки відео додасться');
  for (let i = 0; i < 3; i++) await taras.get(`/videos/${v.id}`);
  assert.equal(await views(), 1, 'оновлював сторінку — той самий перегляд');
  assert.equal((await olena.del(`/videos/${v.id}`)).status, 200);

  // нове відео дістало номер видаленого: перегляд старого годину тому не забирає перегляду в нового
  const v2 = (await olena.post('/videos', form({ video: file('views2.webm', Buffer.from('1a45dfa3', 'hex'), 'video/webm'), title: 'Нове' }))).body;
  assert.equal(v2.id, v.id, 'номер видаленого дістався новому — саме цей випадок');
  await taras.get(`/videos/${v2.id}`);
  assert.equal((await olena.get(`/videos/${v2.id}`)).body.views, 1);
  assert.equal((await olena.del(`/videos/${v2.id}`)).status, 200);
});

test('server-info показує, що стиснення ввімкнено', { skip: noFfmpeg }, async () => {
  const r = await srv.anon.get('/server-info');
  assert.equal(r.body.compression.audio, true);
  assert.equal(r.body.compression.video_res, 360, 'підказка «стисне відео до 360p»');
});
