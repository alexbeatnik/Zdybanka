// Медіатека з мережевого диска: папка на «диску» — звичайна тимчасова тека з відео й музикою.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { startServer, waitFor } from './helpers.js';
import { video, wav, dims, hasFfmpeg, png, still, withOrientation } from './fixtures.js';

const noFfmpeg = hasFfmpeg ? false : 'ffmpeg не встановлено';

let srv;
let owner;
let olena;
let nas;
const put = (rel, data) => {
  fs.mkdirSync(path.dirname(path.join(nas, rel)), { recursive: true });
  fs.writeFileSync(path.join(nas, rel), data);
};
before(async () => {
  srv = await startServer();
  owner = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');

  // «мережевий диск»: фільми, мультики й музика, а також те, що показувати не можна
  nas = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-nas-'));
  const clip = hasFfmpeg ? await video('c.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']) : Buffer.from('mp4');
  put('Відео/Мультики/Ведмедик 2.mp4', clip);
  put('Відео/Мультики/Ведмедик 10.mp4', clip);
  put('Відео/Мультики/Ведмедик 1.mp4', clip);
  put('Відео/Мультики/опис.txt', 'не відео');
  put('Відео/Мультики/._Ведмедик 1.mp4', 'службовий файл macOS');
  put('Відео/@eaDir/кадр.mp4', clip);
  put('Відео/.приховане/таємне.mp4', clip);
  put('Відео/Кіно.mkv', hasFfmpeg ? await video('k.mkv', ['-vf', 'scale=1280:720', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3']) : Buffer.from('mkv'));
  put('Відео/Старе.avi', hasFfmpeg ? await video('s.avi', ['-vf', 'scale=1280:720', '-c:v', 'mpeg4', '-c:a', 'mp3']) : Buffer.from('avi'));
  put('Музика/Океан Ельзи/01 - Обійми.wav', wav(1));
  put('Музика/Океан Ельзи/02 Без бою.wav', wav(1));
  put('Музика/Збірка/Гурт - Пісня.wma', hasFfmpeg ? await video('p.wma', ['-vn', '-c:a', 'wmav2']) : Buffer.from('wma'));
  put('секрет.mp4', clip); // поза підключеною папкою
  fs.symlinkSync(path.join(nas, 'секрет.mp4'), path.join(nas, 'Відео', 'посилання.mp4'));
});
after(async () => {
  await srv.close();
  fs.rmSync(nas, { recursive: true, force: true });
});

const addFolder = (name, rel, kind) => owner.post('/device/library', { name, path: path.join(nas, rel), kind });
const fetchUrl = (url, opts) => fetch(srv.base + url, opts);

let films;
let music;

test('власник додає папки; шлях перевіряється; звичайній людині налаштування пристрою недоступна', async () => {
  assert.equal((await olena.post('/device/library', { name: 'X', path: nas, kind: 'video' })).status, 403);
  assert.equal((await olena.get('/device/library')).status, 403);

  assert.match((await owner.post('/device/library', { name: 'X', path: 'Відео', kind: 'video' })).body.error, /повний шлях/);
  assert.match((await addFolder('X', 'Немає такої', 'video')).body.error, /не знайдено/);
  assert.match((await addFolder('X', 'секрет.mp4', 'video')).body.error, /файл, а не папка/);
  assert.equal((await addFolder('X', 'Відео', 'books')).status, 400);

  const a = await addFolder('Фільми', 'Відео/', 'video');
  assert.equal(a.status, 201, JSON.stringify(a.body));
  films = a.body;
  assert.equal(films.path, path.join(nas, 'Відео'), 'скісна риска в кінці прибрана');
  assert.equal((await addFolder('Ще раз', 'Відео', 'video')).status, 409);
  music = (await addFolder('', 'Музика', 'audio')).body;
  assert.equal(music.name, 'Музика', 'без назви — назва папки');

  const list = await owner.get('/device/library');
  assert.deepEqual(list.body.items.map((f) => [f.name, f.kind, f.error]), [['Фільми', 'video', ''], ['Музика', 'audio', '']]);
});

test('люди бачать список папок без шляхів на сервері', async () => {
  const r = await olena.get('/library');
  assert.deepEqual(r.body.items, [{ id: films.id, name: 'Фільми', kind: 'video' }, { id: music.id, name: 'Музика', kind: 'audio' }]);
  assert.deepEqual((await olena.get('/library', { kind: 'audio' })).body.items.map((f) => f.name), ['Музика']);
  assert.equal((await srv.anon.get('/library')).status, 401);
});

test('перегляд папки: лише відео, без службових файлів, у природному порядку', async () => {
  const root = (await olena.get(`/library/${films.id}/browse`)).body;
  assert.equal(root.name, 'Фільми');
  assert.deepEqual(root.dirs.map((d) => d.name), ['Мультики']);
  assert.deepEqual(root.files.map((f) => f.name), ['Кіно.mkv', 'Старе.avi'], 'посилання за межі папки не показується');
  const sub = (await olena.get(`/library/${films.id}/browse`, { path: 'Мультики' })).body;
  assert.deepEqual(sub.files.map((f) => f.title), ['Ведмедик 1', 'Ведмедик 2', 'Ведмедик 10']);
  assert.deepEqual(sub.crumbs, [{ name: 'Мультики', path: 'Мультики' }]);
  assert.ok(sub.files[0].size > 0);
  if (hasFfmpeg) assert.match(sub.files[0].thumb, /^\/library\/thumb\//);
  else assert.equal(sub.files[0].thumb, '', 'без ffmpeg кадру не буде — і посилання немає');
});

test('за межі папки не вийти: .., службові папки, посилання назовні', async () => {
  for (const p of ['..', '../Музика', 'Мультики/../..', '@eaDir', '.приховане', '/etc']) {
    const r = await olena.get(`/library/${films.id}/browse`, { path: p });
    assert.ok([400, 404].includes(r.status), `${p}: ${r.status}`);
  }
  assert.equal((await olena.post(`/library/${films.id}/play`, { path: 'посилання.mp4' })).status, 404);
  assert.equal((await olena.post(`/library/${films.id}/play`, { path: 'Мультики/опис.txt' })).status, 404);
  assert.equal((await olena.get('/library/999/browse')).status, 404);
});

test('MP4 грає як є: підписане посилання, перемотування (Range), чужий підпис не діє', async () => {
  const r = (await olena.post(`/library/${films.id}/play`, { path: 'Мультики/Ведмедик 1.mp4' })).body;
  assert.equal(r.status, 'ready');
  assert.equal(r.mode, 'direct');
  assert.match(r.url, /^\/library\/file\/\d+\/%D0%9C/);
  const full = await fetchUrl(r.url);
  assert.equal(full.status, 200);
  const size = Number(full.headers.get('content-length'));
  assert.ok(size > 0);
  const part = await fetchUrl(r.url, { headers: { range: 'bytes=0-99' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 100);

  assert.equal((await fetchUrl(r.url.replace(/s=[^&]+/, 's=AAAA'))).status, 403, 'підпис підроблено');
  const other = r.url.replace(encodeURIComponent('Ведмедик 1'), encodeURIComponent('Ведмедик 2'));
  assert.notEqual(other, r.url);
  assert.equal((await fetchUrl(other)).status, 403, 'підпис іншого файлу');
  assert.equal((await fetchUrl(r.url.replace(/e=\d+/, 'e=1000'))).status, 403, 'строк минув');
  assert.equal((await fetchUrl(r.url.split('?')[0])).status, 403, 'без підпису');
});

test('MKV з H.264 перепаковується в MP4, AVI перекодовується в 360p; прогрес видно', { skip: noFfmpeg }, async () => {
  const play = (p) => olena.post(`/library/${films.id}/play`, { path: p }).then((x) => x.body);
  const first = await play('Кіно.mkv');
  assert.equal(first.mode, 'remux');
  assert.ok(['converting', 'ready'].includes(first.status));
  if (first.status === 'converting') assert.ok(first.progress >= 0 && first.progress < 1, 'частка готового');
  assert.equal(first.width, 1280);
  const mkv = await waitFor(async () => { const r = await play('Кіно.mkv'); return r.status === 'ready' && r; }, { timeout: 60000 });
  assert.match(mkv.url, /^\/library\/play\//);
  const file = path.join(srv.dataDir, 'mkv.mp4');
  fs.writeFileSync(file, Buffer.from(await (await fetchUrl(mkv.url)).arrayBuffer()));
  assert.equal(dims(file), '1280x720', 'перепакування не змінює якості');

  const avi = await play('Старе.avi');
  assert.equal(avi.mode, 'transcode');
  const ready = await waitFor(async () => { const r = await play('Старе.avi'); return r.status === 'ready' && r; }, { timeout: 60000 });
  fs.writeFileSync(file, Buffer.from(await (await fetchUrl(ready.url)).arrayBuffer()));
  assert.equal(dims(file), '640x360');
  assert.equal((await fetchUrl(ready.url, { headers: { range: 'bytes=0-9' } })).status, 206);

  // оригінали на «диску» не змінено
  assert.ok(fs.existsSync(path.join(nas, 'Відео/Кіно.mkv')));
  assert.ok(fs.existsSync(path.join(nas, 'Відео/Старе.avi')));
});

test('вбудований плеєр: файл як є з будь-якого місця, звукова доріжка, субтитри з файлу й поруч; AVI — у своєму розмірі', { skip: noFfmpeg }, async () => {
  // серія: H.264 + дві звукові доріжки AC3 (укр, англ) + субтитри SRT усередині; поруч — «Серія 1.ukr.srt» у cp1251
  const dir = path.join(nas, 'Серіали');
  fs.mkdirSync(dir, { recursive: true });
  const srt = path.join(dir, 'in.srt');
  fs.writeFileSync(srt, '1\n00:00:01,000 --> 00:00:02,500\nПривіт з фільму\n\n2\n00:00:04,000 --> 00:00:05,000\nДругий рядок\n');
  const ff = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440',
    '-f', 'lavfi', '-i', 'sine=frequency=880', '-i', srt, '-t', '6', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s',
    '-c:v', 'libx264', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-c:s', 'srt',
    '-metadata:s:a:0', 'language=ukr', '-metadata:s:a:1', 'language=eng', '-metadata:s:a:1', 'title=Original', '-metadata:s:s:0', 'language=ukr',
    path.join(dir, 'Серія 1.mkv')]);
  assert.equal(ff.status, 0, String(ff.stderr));
  fs.rmSync(srt);
  // «Привіт» у Windows-1251
  fs.writeFileSync(path.join(dir, 'Серія 1.ukr.srt'), Buffer.concat([Buffer.from('1\r\n00:00:01,000 --> 00:00:03,000\r\n'), Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xb3, 0xf2])]));
  fs.writeFileSync(path.join(dir, 'Інша.srt'), '1\n00:00:01,000 --> 00:00:02,000\nне до цієї серії\n');
  const shows = (await addFolder('Серіали', 'Серіали', 'video')).body;
  const client = { mse: true, hevc: false, vp9: true, av1: false };
  const play = (folder, p, c = client) => olena.post(`/library/${folder.id}/play`, { path: p, client: c }).then((x) => x.body);
  const file = path.join(srv.dataDir, 'stream.mp4');
  const save = async (url) => {
    const res = await fetchUrl(url);
    assert.equal(res.status, 200, url);
    assert.equal(res.headers.get('content-type'), 'video/mp4');
    fs.writeFileSync(file, Buffer.from(await res.arrayBuffer()));
  };
  const probe = (...args) => spawnSync('ffprobe', ['-v', 'error', ...args, '-of', 'csv=p=0', file], { encoding: 'utf8' }).stdout.trim();

  try {
    const s = await play(shows, 'Серія 1.mkv');
    assert.equal(s.status, 'ready');
    assert.equal(s.mode, 'stream', 'з Media Source — вбудований плеєр, без копії в кеші');
    assert.equal(s.intact, true, 'H.264 іде як є');
    assert.equal(s.direct, '', 'MKV браузер сам не відкриє — лише потоком');
    assert.match(s.mime, /^video\/mp4; codecs="avc1\.[0-9a-f]{6}, mp4a\.40\.2"$/);
    assert.equal(s.width, 640);
    assert.deepEqual(s.audio.map((a) => a.label), ['Українська', 'Англійська — Original']);
    assert.deepEqual(s.subs.map((x) => x.label), ['Українська', 'Українська — ukr · файл'], 'субтитри з відео і файл поруч; чужий файл — ні');
    assert.equal((await play(shows, 'Серія 1.mkv', null)).mode, 'remux', 'без Media Source — як раніше');

    // з 3-ї секунди, друга доріжка: мітки часу справжні, звук — AAC, відео не перекодоване
    await save(`${s.url}&t=3.2&a=1`);
    assert.equal(probe('-show_entries', 'stream=codec_name', '-select_streams', 'v:0'), 'h264');
    assert.equal(probe('-show_entries', 'stream=codec_name', '-select_streams', 'a'), 'aac', 'одна доріжка, у AAC');
    const first = Number(probe('-show_entries', 'packet=pts_time', '-select_streams', 'v:0', '-read_intervals', '%+#1'));
    assert.ok(first >= 2.9 && first <= 3.25, `потік з ключового кадру перед 3.2 с, а не з нуля: ${first}`);
    assert.equal(probe('-show_entries', 'stream=width,height', '-select_streams', 'v:0').replace(',', 'x'), '640x360');

    // субтитри з відео — WebVTT; з файлу поруч — cp1251 стає кирилицею
    const vtt = await (await fetchUrl(s.subs[0].url)).text();
    assert.match(vtt, /^WEBVTT/);
    // старіший ffmpeg, складаючи цей MKV, зсуває всі доріжки на затримку кодера AC-3 (256 відліків — 6 мс)
    assert.match(vtt, /00:01\.00\d --> 00:02\.50\d\nПривіт з фільму/);
    const side = await fetchUrl(s.subs[1].url);
    assert.match(side.headers.get('content-type'), /text\/vtt/);
    assert.equal(await side.text(), 'WEBVTT\n\n1\n00:00:01.000 --> 00:00:03.000\nПривіт\n');
    assert.equal((await fetchUrl(s.subs[1].url.replace(/x=[^&]+/, `x=${encodeURIComponent('Інша.srt')}`))).status, 404, 'лише файли цієї серії');
    assert.equal((await fetchUrl(s.subs[0].url.replace(/s=[^&]+/, 's=AAAA'))).status, 403, 'підпис підроблено');
    assert.equal((await fetchUrl(s.url.replace(/s=[^&]+/, 's=AAAA'))).status, 403);

    // AVI (MPEG-4) браузер не вміє — перекодовується на льоту, але в повному розмірі, а не в 360p
    const avi = await play(films, 'Старе.avi');
    assert.equal(avi.mode, 'stream');
    assert.equal(avi.intact, false);
    assert.match(avi.url, /[?&]v=enc/);
    await save(`${avi.url}&t=1`);
    assert.equal(probe('-show_entries', 'stream=width,height', '-select_streams', 'v:0').replace(',', 'x'), '1280x720');
    const start = Number(probe('-show_entries', 'packet=pts_time', '-select_streams', 'v:0', '-read_intervals', '%+#1'));
    assert.ok(Math.abs(start - 1) < 0.1, `рівно з 1 с: ${start}`);

    // MP4, який браузер відтворює й сам, — просто з файлу
    const mp4 = await play(films, 'Мультики/Ведмедик 1.mp4');
    assert.equal(mp4.mode, 'stream');
    assert.match(mp4.direct, /^\/library\/file\//);
  } finally {
    await owner.del(`/device/library/${shows.id}`);
  }
});

test('обкладинка відео: JPEG, зроблений один раз; браузер, що вже має її, чує «не змінилася»', { skip: noFfmpeg }, async () => {
  const sub = (await olena.get(`/library/${films.id}/browse`, { path: 'Мультики' })).body;
  const a = await fetchUrl(sub.files[0].thumb);
  assert.equal(a.status, 200);
  assert.equal(a.headers.get('content-type'), 'image/jpeg');
  await new Promise((r) => setTimeout(r, 1100)); // Last-Modified — з точністю до секунди
  const b = await fetchUrl(sub.files[0].thumb);
  assert.equal(b.headers.get('last-modified'), a.headers.get('last-modified'), 'та сама, а не зроблена знову');
  // fetch до умовного запиту сам додає Cache-Control: no-cache — тому як браузер, через http.get
  const again = await new Promise((resolve) => http.get(srv.base + sub.files[0].thumb, { headers: { 'if-modified-since': a.headers.get('last-modified') } }, (x) => { x.resume(); resolve(x.statusCode); }));
  assert.equal(again, 304);
});

test('«Додати до моїх відео»: своя копія в 360p, двічі не додається, після видалення можна знову', { skip: noFfmpeg }, async () => {
  const add = (p) => olena.post(`/library/${films.id}/to-videos`, { path: p });
  assert.match((await olena.post(`/library/${music.id}/to-videos`, { path: 'Океан Ельзи/01 - Обійми.wav' })).body.error, /музикою/);
  assert.equal((await add('../секрет.mp4')).status, 404, 'за межі папки не вийти');
  assert.equal((await add('посилання.mp4')).status, 404);
  assert.equal((await add('Мультики/опис.txt')).status, 404);

  const r = await add('Старе.avi');
  assert.equal(r.status, 201);
  assert.equal(r.body.status, 'importing');
  assert.equal(r.body.title, 'Старе');
  assert.equal(r.body.owner_id, olena.user.id);
  // поки готується — уже в списку, а сторінка фільму на диску знає, що його додано
  const mine = (await olena.get('/videos', { user_id: olena.user.id })).body.items;
  assert.deepEqual(mine.map((v) => [v.id, v.status]), [[r.body.id, 'importing']]);
  assert.deepEqual((await olena.post(`/library/${films.id}/play`, { path: 'Старе.avi' })).body.mine, { id: r.body.id, status: 'importing' });
  assert.equal((await owner.post(`/library/${films.id}/play`, { path: 'Старе.avi' })).body.mine, null, 'в інших — своє');
  // вдруге — те саме відео
  const again = await add('Старе.avi');
  assert.equal(again.status, 200);
  assert.equal(again.body.id, r.body.id);

  const done = await waitFor(async () => {
    const v = (await olena.get(`/videos/${r.body.id}`)).body;
    return v.status !== 'importing' && v;
  }, { timeout: 60000 });
  assert.equal(done.status, 'ready');
  assert.match(done.url, /^\/media\/videos\/.+\.mp4$/);
  assert.ok(done.thumb, 'обкладинка');
  assert.ok(done.duration > 0);
  assert.equal(dims(srv.mediaPath(done.url)), '640x360', 'стиснуто, як завантажене відео');
  assert.ok(fs.existsSync(path.join(nas, 'Відео/Старе.avi')), 'оригінал на диску не чіпаємо');

  // компактне H.264 лише копіюється
  const small = await add('Мультики/Ведмедик 1.mp4');
  const smallDone = await waitFor(async () => {
    const v = (await olena.get(`/videos/${small.body.id}`)).body;
    return v.status !== 'importing' && v;
  }, { timeout: 60000 });
  assert.equal(smallDone.status, 'ready');
  assert.equal(smallDone.title, 'Ведмедик 1');

  // видалили — можна додати знову
  assert.equal((await olena.del(`/videos/${r.body.id}`)).status, 200);
  assert.equal((await olena.post(`/library/${films.id}/play`, { path: 'Старе.avi' })).body.mine, null);
  const fresh = await add('Старе.avi');
  assert.equal(fresh.status, 201);
  assert.notEqual(fresh.body.id, r.body.id);
  await waitFor(async () => (await olena.get(`/videos/${fresh.body.id}`)).body.status === 'ready', { timeout: 60000 });

  // видалили посеред імпорту й одразу додали інше: SQLite віддає новому відео той самий id,
  // а старе завдання не має записати свій файл у нове відео. Друге — легке H.264, що копіюється як є,
  // тож у ньому має бути байт у байт його файл
  const lightRel = 'Інше/Легке.mp4';
  put(`Відео/${lightRel}`, await video('l.mp4', ['-vf', 'scale=320:180', '-c:v', 'libx264', '-b:v', '150k', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-b:a', '64k']));
  try {
    assert.equal((await olena.del(`/videos/${fresh.body.id}`)).status, 200);
    const a = await add('Старе.avi');
    assert.equal((await olena.del(`/videos/${a.body.id}`)).status, 200);
    const b = await add(lightRel);
    assert.equal(b.body.id, a.body.id, 'новому відео дістався id видаленого — саме цей випадок');
    const bDone = await waitFor(async () => {
      const v = (await olena.get(`/videos/${b.body.id}`)).body;
      return v.status !== 'importing' && v;
    }, { timeout: 60000 });
    assert.equal(bDone.status, 'ready');
    assert.equal(bDone.title, 'Легке');
    const same = () => fs.readFileSync(srv.mediaPath(bDone.url)).equals(fs.readFileSync(path.join(nas, 'Відео', lightRel)));
    assert.ok(same(), 'у відео «Легке» — саме його файл, а не «Старе»');
    await new Promise((res) => setTimeout(res, 1500)); // старе завдання вже точно скінчилося — і нічого не переписало
    assert.equal((await olena.get(`/videos/${b.body.id}`)).body.url, bDone.url);
    assert.ok(same());
  } finally {
    fs.rmSync(path.join(nas, 'Відео/Інше'), { recursive: true, force: true });
  }
});

test('історія перегляду: місце у файлі, переглянуте в папці, «Продовжити перегляд» з наступним у папці; в кожного своя', async () => {
  const save = (who, p, position, duration, next) => who.post(`/library/${films.id}/progress`, { path: p, position, duration, next });
  const cont = async () => (await olena.get('/library/continue')).body.items.map((i) => [i.path, Math.round(i.position), i.after]);
  const b1 = 'Мультики/Ведмедик 1.mp4';
  const b2 = 'Мультики/Ведмедик 2.mp4';
  assert.equal((await save(olena, b1, 2, 100, b2)).body.watch, null, 'перші секунди — ще не перегляд');
  assert.deepEqual(await cont(), []);

  const w = (await save(olena, b1, 40, 100, b2)).body.watch;
  assert.equal(w.position, 40);
  assert.equal(w.done, false);
  // сторінка фільму знає місце; в іншої людини — своя історія
  assert.equal((await olena.post(`/library/${films.id}/play`, { path: b1 })).body.watch.position, 40);
  assert.equal((await owner.post(`/library/${films.id}/play`, { path: b1 })).body.watch, null);
  assert.deepEqual((await owner.get('/library/continue')).body.items, []);
  const seen = async () => Object.fromEntries((await olena.get(`/library/${films.id}/browse`, { path: 'Мультики' })).body.files.map((f) => [f.name, f.watch && [f.watch.position, f.watch.done]]));
  assert.deepEqual(await seen(), { 'Ведмедик 1.mp4': [40, false], 'Ведмедик 2.mp4': null, 'Ведмедик 10.mp4': null });
  const first = (await olena.get('/library/continue')).body.items[0];
  assert.equal(first.dir, 'Мультики');
  assert.equal(first.title, 'Ведмедик 1');
  assert.deepEqual(await cont(), [[b1, 40, null]]);

  // досмотрела — далі пропонується наступний файл у папці
  await save(olena, b1, 97, 100, b2);
  assert.deepEqual(await cont(), [[b2, 0, 'Ведмедик 1']]);
  assert.deepEqual((await seen())['Ведмедик 1.mp4'], [97, true]);
  // позначка «переглянуто» тримається 30 днів: досмотрене місяць тому в папці вже без неї
  const mark = async () => (await olena.get(`/library/${films.id}/browse`, { path: 'Мультики' })).body.files.find((f) => f.name === 'Ведмедик 1.mp4').watch.seen;
  assert.equal(await mark(), true);
  const { q } = await import('../src/db.js');
  q.run('UPDATE disk_watch SET updated_at = updated_at - 31 * 86400 WHERE folder_id = ? AND path = ?', films.id, b1);
  assert.equal(await mark(), false);
  assert.equal((await olena.post(`/library/${films.id}/play`, { path: b1 })).body.watch.seen, false);
  q.run('UPDATE disk_watch SET updated_at = updated_at + 31 * 86400 WHERE folder_id = ? AND path = ?', films.id, b1);
  // почала наступний — він і в списку, з місцем
  await save(olena, b2, 30, 100, 'Мультики/Ведмедик 10.mp4');
  assert.deepEqual(await cont(), [[b2, 30, null]]);
  // прибрала його — список порожній, і «наступний після Ведмедика 1» не повертається
  assert.equal((await olena.del(`/library/${films.id}/progress`, { path: b2 })).status, 200);
  assert.deepEqual(await cont(), []);
  // почала другу серію, а потім додивилася першу — друга лишається в списку, зі своїм місцем
  await save(olena, b2, 30, 100, 'Мультики/Ведмедик 10.mp4');
  await new Promise((r) => setTimeout(r, 1100)); // історія впорядкована за часом (секунди)
  await save(olena, b1, 99, 100, b2);
  assert.deepEqual(await cont(), [[b2, 30, null]]);

  assert.equal((await save(olena, '../секрет.mp4', 50, 100)).status, 404);
  assert.equal((await save(olena, 'Мультики/опис.txt', 50, 100)).status, 404);
  assert.match((await olena.post(`/library/${music.id}/progress`, { path: 'Океан Ельзи/01 - Обійми.wav', position: 50, duration: 100 })).body.error, /музикою/);
});

test('«Продовжити дивитися» в папці: серія, на якій зупинилися, наступна після досмотреної, наступний сезон', async () => {
  const { q } = await import('../src/db.js');
  const file = (s, e) => `Детектив/Сезон ${s}/Серія ${e}.mp4`;
  const write = (rel) => {
    const full = path.join(nas, 'Відео', rel);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, 'серія');
  };
  for (const [s, e] of [[1, 1], [1, 2], [2, 1], [10, 1]]) write(file(s, e));
  write('Детектив/Додатки/Зйомки.mp4');
  let clock = 0;
  const watch = async (rel, position, next) => {
    assert.equal((await olena.post(`/library/${films.id}/progress`, { path: rel, position, duration: 100, next })).status, 200);
    // історія впорядкована за часом у секундах — кожен наступний перегляд пізніший
    q.run('UPDATE disk_watch SET updated_at = updated_at + ? WHERE folder_id = ? AND path = ?', ++clock, films.id, rel);
  };
  const go = async (dir, who = olena) => {
    const c = (await who.get(`/library/${films.id}/browse`, { path: dir })).body.continue;
    return c && [c.path, c.position, c.after];
  };
  try {
    assert.equal(await go('Детектив'), null, 'ще нічого не дивилася');
    await watch(file(1, 1), 40, file(1, 2));
    assert.deepEqual(await go('Детектив/Сезон 1'), [file(1, 1), 40, null]);
    assert.deepEqual(await go('Детектив'), [file(1, 1), 40, null], 'видно й з папки вище');
    assert.deepEqual(await go(''), [file(1, 1), 40, null]);
    assert.equal(await go('Детектив/Сезон 2'), null, 'в іншій папці продовжувати нічого');
    assert.equal(await go('Детектив', owner), null, 'історія своя в кожної людини');

    await watch(file(1, 1), 98, file(1, 2));
    assert.deepEqual(await go('Детектив/Сезон 1'), [file(1, 2), 0, 'Серія 1']);
    // перший сезон додивилися: далі другий (а не десятий чи «Додатки»), але лише для папки над ними
    await watch(file(1, 2), 100);
    assert.deepEqual(await go('Детектив'), [file(2, 1), 0, 'Серія 2']);
    assert.equal(await go('Детектив/Сезон 1'), null);
    // у папці з’явилася нова серія — її й пропонуємо
    write(file(1, 3));
    assert.deepEqual(await go('Детектив/Сезон 1'), [file(1, 3), 0, 'Серія 2']);
    // переглянуте за останні 30 днів пропускається, почате відкривається зі свого місця
    await watch(file(1, 3), 100);
    await watch(file(2, 1), 30);
    await watch(file(1, 2), 100, file(1, 3));
    assert.deepEqual(await go('Детектив'), [file(2, 1), 30, 'Серія 3']);
    // файл, на якому зупинилися, стерли — продовжуємо з попереднього запису
    await watch(file(2, 1), 35);
    fs.rmSync(path.join(nas, 'Відео', file(2, 1)));
    assert.equal(await go('Детектив/Сезон 2'), null);
  } finally {
    fs.rmSync(path.join(nas, 'Відео/Детектив'), { recursive: true, force: true });
    q.run("DELETE FROM disk_watch WHERE path LIKE 'Детектив/%'");
  }
});

test('музика: виконавець і назва з імені файлу чи папки; WAV — як є, WMA — у M4A', async () => {
  const root = (await olena.get(`/library/${music.id}/browse`)).body;
  assert.deepEqual(root.dirs.map((d) => d.name), ['Збірка', 'Океан Ельзи']);
  const oe = (await olena.get(`/library/${music.id}/browse`, { path: 'Океан Ельзи' })).body;
  assert.deepEqual(oe.files.map((f) => [f.artist, f.title]), [['Океан Ельзи', 'Обійми'], ['Океан Ельзи', 'Без бою']]);
  assert.match(oe.files[0].url, /^\/library\/file\//);
  assert.equal(oe.files[0].id, `l${music.id}:Океан Ельзи/01 - Обійми.wav`);
  assert.equal((await fetchUrl(oe.files[0].url)).status, 200);

  const mix = (await olena.get(`/library/${music.id}/browse`, { path: 'Збірка' })).body;
  assert.deepEqual(mix.files.map((f) => [f.artist, f.title]), [['Гурт', 'Пісня']]);
  assert.match(mix.files[0].url, /^\/library\/play\//);
  if (!hasFfmpeg) return;
  const r = await fetchUrl(mix.files[0].url);
  assert.equal(r.status, 200);
  assert.equal(r.headers.get('content-type'), 'audio/mp4');
  assert.equal((await olena.post(`/library/${music.id}/play`, { path: 'Збірка/Гурт - Пісня.wma' })).status, 400, 'play — лише для відео');
});

test('«Додати до моєї музики»: пісня з диска стає треком у своїй музиці; одна копія на файл; WMA — у M4A', async () => {
  const song = 'Океан Ельзи/01 - Обійми.wav';
  const add = (u, p) => u.post(`/library/${music.id}/to-music`, { path: p });
  const browseMine = async (u) => (await u.get(`/library/${music.id}/browse`, { path: 'Океан Ельзи' })).body.files.map((f) => f.mine);
  assert.deepEqual(await browseMine(olena), [false, false]);

  const r = await add(olena, song);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.artist, 'Океан Ельзи');
  assert.equal(r.body.title, 'Обійми');
  assert.equal(r.body.added, true);
  assert.equal(r.body.owner_id, olena.user.id);
  assert.match(r.body.url, /^\/media\/audio\/[0-9a-f]+\.wav$/);
  assert.ok(fs.existsSync(path.join(srv.dataDir, 'uploads', r.body.url.replace('/media/', ''))), 'своя копія в завантаженнях');
  assert.ok((await olena.get('/audio')).body.items.some((a) => a.id === r.body.id), 'у «Моїй музиці»');
  assert.deepEqual(await browseMine(olena), [true, false], 'на «Диску» — позначка');
  const tracks = (await olena.get('/library/tracks', { q: 'Обійми' })).body.items;
  if (tracks.length) assert.equal(tracks[0].mine, true);

  const again = await add(olena, song);
  assert.equal(again.status, 200, 'двічі не додається');
  assert.equal(again.body.id, r.body.id);
  // інший отримує той самий трек, а не ще одну копію
  assert.deepEqual(await browseMine(owner), [false, false], 'в інших — своє');
  const other = await add(owner, song);
  assert.equal(other.status, 200);
  assert.equal(other.body.id, r.body.id);
  assert.ok((await owner.get('/audio')).body.items.some((a) => a.id === r.body.id));
  // прибрала зі своєї музики — можна додати знову, той самий трек
  await olena.del(`/audio/${r.body.id}/add`);
  assert.deepEqual(await browseMine(olena), [false, false]);
  assert.equal((await add(olena, song)).body.id, r.body.id);

  assert.equal((await olena.post(`/library/${films.id}/to-music`, { path: 'Кіно.mkv' })).status, 400, 'папка з відео');
  assert.equal((await add(olena, '../секрет.mp4')).status, 404);
  assert.equal((await add(olena, 'Океан Ельзи/немає.wav')).status, 404);
  assert.ok(fs.existsSync(path.join(nas, 'Музика', song)), 'оригінал на диску не чіпаємо');

  if (!hasFfmpeg) return;
  const wma = await add(olena, 'Збірка/Гурт - Пісня.wma');
  assert.equal(wma.status, 201);
  assert.deepEqual([wma.body.artist, wma.body.title], ['Гурт', 'Пісня']);
  assert.match(wma.body.url, /\.m4a$/, 'браузер WMA не грає — у M4A');
});

test('папку прибрали й підключили іншу з тим самим номером: «Додати» бере пісню з нової папки, а не стару копію', async () => {
  put('Інше/Перша/intro.wav', wav(1, 440));
  put('Інше/Друга/intro.wav', wav(2, 880));
  const first = (await addFolder('Перша', 'Інше/Перша', 'audio')).body;
  const a1 = (await olena.post(`/library/${first.id}/to-music`, { path: 'intro.wav' })).body;
  assert.ok(a1.id);
  // версія файлу, з якою застосунок звіряє збережене на комп’ютері (ключ l<папка>:<шлях> той самий)
  const verOf = async (id) => (await olena.get(`/library/${id}/browse`)).body.files.find((f) => f.path === 'intro.wav').ver;
  const v1 = await verOf(first.id);
  assert.match(v1, /^\d+:\d+:\d+$/);
  assert.equal((await owner.del(`/device/library/${first.id}`)).status, 200);
  const second = (await addFolder('Друга', 'Інше/Друга', 'audio')).body;
  assert.equal(second.id, first.id, 'номер прибраної папки дістався новій — саме цей випадок');
  assert.notEqual(await verOf(second.id), v1, 'у файлу з нової папки — інша версія: стара збережена копія йому не годиться');
  const a2 = await olena.post(`/library/${second.id}/to-music`, { path: 'intro.wav' });
  assert.equal(a2.status, 201, 'нова копія, а не стара пісня');
  assert.notEqual(a2.body.id, a1.id);
  const size = (a) => fs.statSync(srv.mediaPath(a.url)).size;
  assert.ok(size(a2.body) > size(a1), 'файл — з другої папки (вдвічі довший)');
  assert.ok((await olena.get('/audio')).body.items.some((a) => a.id === a1.id), 'додана раніше пісня лишається в «Моїй музиці»');
  await owner.del(`/device/library/${second.id}`);
});

test('«Додати до моїх відео»: компактне H.264 у 4:4:4 перекодовується, а не копіюється як є', { skip: noFfmpeg }, async () => {
  put('Інше/Формати/Яскраве.mp4', await video('y.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv444p', '-crf', '40', '-c:a', 'aac', '-b:a', '64k']));
  const dir = (await addFolder('Формати', 'Інше/Формати', 'video')).body;
  const r = await olena.post(`/library/${dir.id}/to-videos`, { path: 'Яскраве.mp4' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const done = await waitFor(async () => {
    const v = (await olena.get(`/videos/${r.body.id}`)).body;
    return v.status !== 'importing' && v;
  }, { timeout: 60000 });
  assert.equal(done.status, 'ready');
  const pix = spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=pix_fmt', '-of', 'csv=p=0', srv.mediaPath(done.url)], { encoding: 'utf8' }).stdout.trim();
  assert.equal(pix, 'yuv420p', 'формат, який відтворює будь-який пристрій');
  await owner.del(`/device/library/${dir.id}`);
});

test('диск відключили: зрозуміла помилка, а не падіння', async () => {
  const gone = (await addFolder('Тимчасова', 'Музика/Збірка', 'audio')).body;
  fs.renameSync(path.join(nas, 'Музика/Збірка'), path.join(nas, 'Музика/Збірка-відключено'));
  try {
    const r = await olena.get(`/library/${gone.id}/browse`);
    assert.equal(r.status, 503);
    assert.match(r.body.error, /недоступний/);
    const list = await owner.get('/device/library');
    assert.match(list.body.items.find((f) => f.id === gone.id).error, /не знайдено/);
  } finally {
    fs.renameSync(path.join(nas, 'Музика/Збірка-відключено'), path.join(nas, 'Музика/Збірка'));
  }
  assert.equal((await owner.del(`/device/library/${gone.id}`)).status, 200);
  assert.equal((await olena.get(`/library/${gone.id}/browse`)).status, 404);
});

/* ---------- Уся музика з диска одним списком ---------- */

const hasMp3 = hasFfmpeg && String(spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout).includes('libmp3lame');

/** Старий тег ID3v1 у cp1251 — так підписані тисячі MP3 з української музики. */
function id3v1({ title, artist, album }) {
  const extra = { І: 0xb2, і: 0xb3, Ї: 0xaf, ї: 0xbf, Є: 0xaa, є: 0xba, Ґ: 0xa5, ґ: 0xb4 };
  const cp1251 = (s) => Buffer.from([...s].map((c) => {
    const u = c.codePointAt(0);
    if (u < 128) return u;
    if (u >= 0x410 && u <= 0x44f) return u - 0x350;
    return extra[c] ?? 0x3f;
  }));
  const b = Buffer.alloc(128);
  b.write('TAG', 0, 'latin1');
  cp1251(title).copy(b, 3, 0, 30);
  cp1251(artist).copy(b, 33, 0, 30);
  cp1251(album).copy(b, 63, 0, 30);
  b[127] = 255;
  return b;
}

const tracks = (query) => olena.get('/library/tracks', query).then((r) => r.body);
const names = (list) => list.items.map((t) => [t.artist, t.title]);
const rescan = async () => {
  assert.equal((await owner.post('/device/library/rescan')).status, 200);
  await srv.idle();
};

test('уся музика з диска одним списком: теги, порядок за виконавцем, пошук, сторінки, випадкові', async () => {
  if (hasFfmpeg) {
    put('Музика/Різне/track07.flac', await video('t.flac', ['-vn', '-c:a', 'flac', '-metadata', 'artist=Скрябін', '-metadata', 'title=Мовчати',
      '-metadata', 'album=Танець пінгвіна', '-metadata', 'track=7']));
  }
  if (hasMp3) {
    const mp3 = await video('o.mp3', ['-vn', '-c:a', 'libmp3lame', '-map_metadata', '-1', '-id3v2_version', '0']);
    put('Музика/Різне/невідомий.mp3', Buffer.concat([mp3, id3v1({ title: 'Відпусти', artist: 'Океан Ельзи', album: 'Земля' })]));
  }
  await rescan();

  const all = await tracks();
  const want = [['Гурт', 'Пісня']];
  if (hasMp3) want.push(['Океан Ельзи', 'Відпусти']); // альбом «Земля» — раніше за «Океан Ельзи» (назву папки)
  want.push(['Океан Ельзи', 'Без бою'], ['Океан Ельзи', 'Обійми']);
  if (hasFfmpeg) want.push(['Скрябін', 'Мовчати']);
  assert.deepEqual(names(all), want);
  assert.equal(all.total, want.length);
  assert.equal(all.count, want.length);
  assert.equal(all.scan.running, false);

  const oe = all.items.find((t) => t.title === 'Обійми');
  assert.equal(oe.id, `l${music.id}:Океан Ельзи/01 - Обійми.wav`, 'той самий id, що й у перегляді папки — плеєр підсвічує рядок');
  assert.equal(oe.album, 'Океан Ельзи');
  assert.equal((await fetchUrl(oe.url)).status, 200);
  if (hasFfmpeg) {
    const s = all.items.find((t) => t.title === 'Мовчати');
    assert.equal(s.album, 'Танець пінгвіна');
    assert.ok(s.duration > 1.5 && s.duration < 2.5, `тривалість з файлу: ${s.duration}`);
    assert.deepEqual(names(await tracks({ q: 'пінгвіна' })), [['Скрябін', 'Мовчати']], 'пошук за альбомом');
  }

  assert.deepEqual(names(await tracks({ q: 'ОКЕАН обійми' })), [['Океан Ельзи', 'Обійми']], 'усі слова, без різниці великих і малих літер');
  assert.deepEqual(names(await tracks({ q: 'збірка' })), [['Гурт', 'Пісня']], 'пошук і за шляхом');
  assert.equal((await tracks({ q: 'такого немає' })).count, 0);

  const page = await tracks({ offset: 1, limit: 2 });
  assert.deepEqual(names(page), want.slice(1, 3));
  assert.equal(page.count, want.length);
  const none = await tracks({ limit: 0 });
  assert.deepEqual([none.items.length, none.count], [0, want.length], 'limit=0 — лише кількість і стан');

  const mixed = await tracks({ shuffle: 1, limit: 100 });
  assert.deepEqual(mixed.items.map((t) => t.id).sort(), all.items.map((t) => t.id).sort(), 'перемішані — ті самі треки');
  assert.equal((await srv.anon.get('/library/tracks')).status, 401);
});

test('список оновлюється: нові й зниклі файли; від’єднаний диск його не стирає; прибрана папка зникає', async () => {
  const before = (await tracks()).total;
  put('Музика/Нове/Гурт - Нова пісня.wav', wav(1));
  await rescan();
  assert.ok(names(await tracks()).some(([, t]) => t === 'Нова пісня'));
  fs.rmSync(path.join(nas, 'Музика/Нове'), { recursive: true });
  await rescan();
  assert.equal((await tracks()).total, before);

  fs.renameSync(path.join(nas, 'Музика'), path.join(nas, 'Музика-відключено'));
  try {
    await rescan();
    assert.equal((await tracks()).total, before, 'диск від’єднано — список лишився');
  } finally {
    fs.renameSync(path.join(nas, 'Музика-відключено'), path.join(nas, 'Музика'));
  }

  const extra = (await addFolder('Збірка окремо', 'Музика/Збірка', 'audio')).body;
  await srv.idle();
  assert.equal((await tracks()).total, before + 1, 'нова папка — у списку за мить');
  const adm = (await owner.get('/device/library')).body;
  assert.equal(adm.music.tracks, before + 1);
  assert.equal(adm.items.find((f) => f.id === extra.id).tracks, 1);
  assert.equal(adm.items.find((f) => f.id === films.id).tracks, undefined, 'у відео лічильника треків немає');
  await owner.del(`/device/library/${extra.id}`);
  assert.equal((await tracks()).total, before);
  assert.equal((await olena.post('/device/library/rescan')).status, 403);
});

test('перегляд папки з музикою: розмір і дату пісень бере зі списку сканера, а не питає диск про кожну; нових файлів — з диска', async () => {
  // на NAS, підключеному в системі, кожне питання диску — мілісекунди мережі: 740 пісень по черзі відкривалися 9 секунд
  put('Музика/Альбом/01 - Гурт - Перша.wav', wav(1));
  put('Музика/Альбом/02 - Гурт - Друга.wav', wav(2));
  await rescan();
  put('Музика/Альбом/03 - Гурт - Нова.wav', wav(3)); // сканер її ще не бачив
  const disk = (name) => fs.statSync(path.join(nas, 'Музика/Альбом', name));
  const browse = async () => Object.fromEntries((await olena.get(`/library/${music.id}/browse`, { path: 'Альбом' })).body.files.map((f) => [f.name, f]));

  let files = await browse();
  for (const name of ['01 - Гурт - Перша.wav', '02 - Гурт - Друга.wav', '03 - Гурт - Нова.wav']) {
    assert.equal(files[name].size, disk(name).size, name);
    assert.equal(files[name].mtime, Math.floor(disk(name).mtimeMs / 1000), name);
  }
  assert.equal(files['02 - Гурт - Друга.wav'].ver, `${music.created_at}:${files['02 - Гурт - Друга.wav'].mtime}:${disk('02 - Гурт - Друга.wav').size}`);

  // те, що знає сканер, і показується (диск про ці файли не питали)
  const { q } = await import('../src/db.js');
  q.run('UPDATE library_tracks SET size = 12345 WHERE folder_id = ? AND path = ?', music.id, 'Альбом/01 - Гурт - Перша.wav');
  files = await browse();
  assert.equal(files['01 - Гурт - Перша.wav'].size, 12345);
  assert.equal(files['03 - Гурт - Нова.wav'].size, disk('03 - Гурт - Нова.wav').size);

  await rescan(); // наступне оновлення списку бачить справжній розмір
  assert.equal((await browse())['01 - Гурт - Перша.wav'].size, disk('01 - Гурт - Перша.wav').size);
  fs.rmSync(path.join(nas, 'Музика/Альбом'), { recursive: true });
  await rescan();
});

test('NAS відповідає повільно: папку з музикою показуємо за списком сканера — те саме, що й з диска', async () => {
  put('Музика/Повільний/01 - Гурт - Перша.wav', wav(1));
  put('Музика/Повільний/Диск 2/02 - Гурт - Друга.wav', wav(2));
  put('Музика/Повільний/обкладинка.jpg', 'не пісня');
  await rescan();
  const { indexListing, getFolder } = await import('../src/library.js');
  const folder = getFolder(music.id);
  const strip = (d) => ({ ...d, files: d.files.map((f) => ({ ...f, url: f.url.split('?')[0] })) });
  for (const rel of ['Повільний', 'Повільний/Диск 2']) {
    const disk = (await olena.get(`/library/${music.id}/browse`, { path: rel })).body;
    const index = indexListing(folder, rel);
    assert.deepEqual(strip({ ...index, files: index.files.map(({ mine, ...f }) => f) }), strip({ ...disk, files: disk.files.map(({ mine, ...f }) => f) }), rel);
  }
  assert.deepEqual(indexListing(folder, 'Повільний').dirs.map((d) => d.name), ['Диск 2']);
  assert.equal(indexListing(folder, 'Такої немає'), null, 'сканер не бачив — чекаємо на диск');
  assert.ok(indexListing(folder, '').dirs.some((d) => d.name === 'Повільний'));
  fs.rmSync(path.join(nas, 'Музика/Повільний'), { recursive: true });
  await rescan();
});

test('людина першою: поки хтось відкриває папку чи файл, фоновий обхід музики чекає', async () => {
  const { forPerson, diskTurn } = await import('../src/library.js');
  assert.equal(diskTurn(), null, 'нікого — обхід іде одразу');
  let release;
  const person = forPerson(() => new Promise((r) => { release = r; }));
  const turn = diskTurn();
  assert.ok(turn instanceof Promise, 'хтось відкриває — обхід чекає');
  let scannerWent = false;
  turn.then(() => { scannerWent = true; });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(scannerWent, false);
  release('готово');
  assert.equal(await person, 'готово');
  await turn;
  assert.equal(scannerWent, true);
  assert.equal(diskTurn(), null);
  // помилка в запиті людини теж відпускає обхід
  await assert.rejects(forPerson(async () => { throw new Error('немає файлу'); }), /немає файлу/);
  assert.equal(diskTurn(), null);
});

test('теги: cp1251, прочитаний як Latin-1, стає кирилицею; звичайні латинські назви не змінюються', async () => {
  const { fixText } = await import('../src/music.js');
  assert.equal(fixText('Îêåàí Åëüçè'), 'Океан Ельзи');
  assert.equal(fixText('Ìàð³÷êà'), 'Марічка');
  for (const s of ['Größe', 'Café del Mar', 'Sigur Rós', 'Ő még csak most', 'Океан Ельзи', 'ABBA']) assert.equal(fixText(s), s);
});

/* ---------- Фото з диска ---------- */

/** Ширина й висота знімка з відповіді сервера, наприклад '200x400'. */
function sizeOf(buf) {
  const f = path.join(os.tmpdir(), `zdybanka-probe-${process.pid}.img`);
  fs.writeFileSync(f, buf);
  try {
    return dims(f);
  } finally {
    fs.rmSync(f, { force: true });
  }
}

test('фото з диска: лише знімки; мініатюри (повернуті за EXIF); TIFF і завеликі — JPEG для перегляду, оригінал як є', { skip: noFfmpeg }, async () => {
  const sideways = withOrientation(still('b.jpg', 'testsrc2=size=400x200'), 6);
  put('Фото/Літо/Море.jpg', still('m.jpg', 'testsrc2=size=1200x800'));
  put('Фото/Боком.jpg', sideways);
  put('Фото/кадр.png', png(300, 200));
  put('Фото/скан.tif', still('s.tif', 'smptebars=size=800x600'));
  put('Фото/рух.gif', still('r.gif', 'testsrc=size=160x120'));
  put('Фото/Великий.png', png(1800, 1200, () => [Math.random() * 256, Math.random() * 256, Math.random() * 256].map(Math.floor)));
  put('Фото/опис.txt', 'не фото');
  put('Фото/._Боком.jpg', 'службовий файл macOS');

  const a = await addFolder('Фото', 'Фото', 'photo');
  assert.equal(a.status, 201, JSON.stringify(a.body));
  const photos = a.body;
  assert.equal(photos.kind, 'photo');
  assert.deepEqual((await olena.get('/library', { kind: 'photo' })).body.items, [{ id: photos.id, name: 'Фото', kind: 'photo' }]);

  const list = (await olena.get(`/library/${photos.id}/browse`)).body;
  assert.deepEqual(list.dirs.map((d) => d.name), ['Літо']);
  const by = Object.fromEntries(list.files.map((f) => [f.name, f]));
  assert.deepEqual(list.files.map((f) => f.name), ['Боком.jpg', 'Великий.png', 'кадр.png', 'рух.gif', 'скан.tif']);
  const kindOf = (url) => url.split('/')[2];
  // для перегляду: невеликі JPEG, PNG і GIF (анімація!) — як є; TIFF (браузер не покаже) і завеликий — JPEG від сервера
  assert.deepEqual(list.files.map((f) => [f.name, kindOf(f.url), kindOf(f.orig), kindOf(f.thumb)]), [
    ['Боком.jpg', 'file', 'file', 'thumb'], ['Великий.png', 'play', 'file', 'thumb'], ['кадр.png', 'file', 'file', 'thumb'],
    ['рух.gif', 'file', 'file', 'thumb'], ['скан.tif', 'play', 'file', 'thumb'],
  ]);

  // мініатюра телефонного знімка, знятого боком, — уже повернута; оригінал — байт у байт (браузер поверне сам)
  const thumb = await fetchUrl(by['Боком.jpg'].thumb);
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
  assert.equal(sizeOf(Buffer.from(await thumb.arrayBuffer())), '200x400');
  assert.deepEqual(Buffer.from(await (await fetchUrl(by['Боком.jpg'].orig)).arrayBuffer()), sideways);
  // великі мініатюри — не більші за 512 пкс
  assert.equal(sizeOf(Buffer.from(await (await fetchUrl(by['Великий.png'].thumb)).arrayBuffer())), '512x342');
  // TIFF для перегляду — JPEG того ж розміру; завеликий PNG — JPEG, менший за оригінал (шум і JPEG тисне погано)
  const tif = await fetchUrl(by['скан.tif'].url);
  assert.equal(tif.headers.get('content-type'), 'image/jpeg');
  assert.equal(sizeOf(Buffer.from(await tif.arrayBuffer())), '800x600');
  const bigView = Buffer.from(await (await fetchUrl(by['Великий.png'].url)).arrayBuffer());
  assert.equal(sizeOf(bigView), '1800x1200');
  assert.ok(bigView.length < by['Великий.png'].size, `${bigView.length} з ${by['Великий.png'].size}`);
  assert.equal(bigView.subarray(0, 2).toString('hex'), 'ffd8', 'JPEG');
  assert.equal((await fetchUrl(by['рух.gif'].url)).headers.get('content-type'), 'image/gif');

  // вкладена папка й те, що з фото робити не можна
  assert.deepEqual((await olena.get(`/library/${photos.id}/browse`, { path: 'Літо' })).body.files.map((f) => f.name), ['Море.jpg']);
  assert.match((await olena.post(`/library/${photos.id}/play`, { path: 'Боком.jpg' })).body.error, /папка з фото/);
  assert.equal((await olena.post(`/library/${photos.id}/to-music`, { path: 'Боком.jpg' })).status, 400);
  assert.equal((await olena.post(`/library/${photos.id}/to-videos`, { path: 'Боком.jpg' })).status, 400);
  assert.match((await olena.post('/offline/options', { folder: photos.id, path: 'Боком.jpg' })).body.error, /офлайн не зберігаються/);
  // у папці з фото відео не видно, і навпаки
  assert.ok(!(await olena.get(`/library/${films.id}/browse`)).body.files.some((f) => f.ext === 'jpg'));
  assert.equal((await owner.get('/device/library')).body.items.find((f) => f.id === photos.id).error, '');
  assert.equal((await owner.del(`/device/library/${photos.id}`)).status, 200);
});
