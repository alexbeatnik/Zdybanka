// Збережене офлайн (без Electron): завантаження, ліміт місця, давно не відкрите, перемотування.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { OfflineStore, serveFile } from '../offline-store.js';

const MB = 1024 * 1024;
let server;
let base;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-offline-'));
let n = 0;
const fresh = () => path.join(tmp, `store${++n}`);

/** Тестовий сервер: /file/<розмір> — файл такого розміру; /slow — віддає повільно; /short — коротший, ніж обіцяв. */
before(async () => {
  server = http.createServer((req, res) => {
    const m = /^\/file\/(\d+)/.exec(req.url);
    if (m) {
      const size = Number(m[1]);
      res.writeHead(200, { 'Content-Length': size, 'Content-Type': 'video/mp4' });
      return res.end(Buffer.alloc(size, 7));
    }
    if (req.url === '/thumb') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' });
      return res.end(Buffer.from('jpeg'));
    }
    if (req.url === '/slow') {
      res.writeHead(200, { 'Content-Length': 10 * MB });
      const t = setInterval(() => res.write(Buffer.alloc(64 * 1024)), 20);
      res.on('close', () => clearInterval(t));
      return undefined;
    }
    if (req.url === '/short') {
      res.writeHead(200, { 'Content-Length': 1000 });
      res.write(Buffer.alloc(500));
      return res.destroy();
    }
    res.writeHead(404);
    return res.end();
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  base = `http://127.0.0.1:${server.address().port}`;
});

after(() => {
  server.close();
  fs.rmSync(tmp, { recursive: true, force: true });
});

const job = (key, size, extra = {}) => ({ key, url: `${base}/file/${size}`, ext: 'mp4', meta: { kind: 'video', title: key, quality: '480' }, ...extra });

test('завантаження: файл у теці, запис у списку, обкладинка; після перезапуску все на місці', async () => {
  const dir = fresh();
  const changes = [];
  const s = new OfflineStore(dir, { onChange: (l) => changes.push(l) });
  const item = await s.download(job('v1', 5000, { thumb_url: `${base}/thumb`, meta: { kind: 'video', title: 'Свято', duration: 12.5, quality: '480', source: { video: 1 } } }));
  assert.equal(item.size, 5000);
  assert.equal(item.title, 'Свято');
  assert.deepEqual(item.source, { video: 1 });
  assert.equal(fs.statSync(s.fileFor(item.file)).size, 5000);
  assert.ok(item.thumb && s.fileFor(item.thumb), 'обкладинка збережена');
  assert.equal(s.usage(), 5000 + 4);
  assert.ok(changes.some((l) => l.downloads.length === 1), 'під час завантаження видно в downloads');
  assert.equal(changes.at(-1).downloads.length, 0);

  const again = new OfflineStore(dir);
  assert.equal(again.list().items.length, 1);
  assert.equal(again.list().items[0].key, 'v1');
});

test('та сама річ в іншій якості замінює попередню', async () => {
  const s = new OfflineStore(fresh());
  const a = await s.download(job('v1', 3000));
  const b = await s.download(job('v1', 1000, { meta: { kind: 'video', quality: '360' } }));
  assert.equal(s.list().items.length, 1);
  assert.equal(b.quality, '360');
  assert.equal(s.usage(), 1000);
  assert.equal(a.file, b.file, 'назва файлу — від ключа');
});

test('понад ліміт видаляється те, що найдовше не відкривали', async () => {
  const s = new OfflineStore(fresh());
  s.setSettings({ limit_gb: 1 });
  // ліміт — 1 ГБ; щоб не писати гігабайти, «роздуваємо» розміри в записах
  for (const key of ['a', 'b', 'c']) {
    await s.download(job(key, 100));
    s.state.items[key].size = 400 * MB;
  }
  // a і b — по 400 МБ, c — щойно збережений; разом 1,2 ГБ. Відкрили a — тепер найстаріший b.
  s.state.items.a.used_at = Date.now() + 10;
  s.state.items.b.used_at = Date.now() - 1000;
  const r = s.setSettings({ limit_gb: 1 });
  assert.equal(r.removed, 1);
  assert.deepEqual(s.list().items.map((i) => i.key).sort(), ['a', 'c']);

  // новий файл не видаляється одразу, навіть якщо сам більший за решту
  await s.download(job('d', 100));
  s.state.items.d.size = 900 * MB;
  s.enforceLimit('d');
  assert.deepEqual(s.list().items.map((i) => i.key), ['d']);
});

test('без ліміту нічого не видаляється; неправильні налаштування ігноруються', async () => {
  const s = new OfflineStore(fresh());
  await s.download(job('a', 100));
  s.state.items.a.size = 900 * 1024 * MB;
  assert.equal(s.setSettings({ limit_gb: 0, video_quality: '999', audio_quality: '96', max_age_days: 3 }).removed, 0);
  assert.deepEqual(s.list().settings, { limit_gb: 0, video_quality: '480', audio_quality: '96', max_age_days: 0 });
});

test('давно не відкрите видаляється за вибраним строком — і під час запуску', async () => {
  const dir = fresh();
  const s = new OfflineStore(dir);
  await s.download(job('old', 100));
  await s.download(job('new', 100));
  s.state.items.old.used_at = Date.now() - 40 * 86400e3;
  s.save();
  assert.equal(s.setSettings({ max_age_days: 30 }).removed, 1);
  assert.deepEqual(s.list().items.map((i) => i.key), ['new']);

  s.state.items.new.used_at = Date.now() - 31 * 86400e3;
  s.save();
  assert.equal(new OfflineStore(dir).list().items.length, 0);
});

test('touch робить файл «свіжим»', async () => {
  const s = new OfflineStore(fresh());
  await s.download(job('a', 10));
  s.state.items.a.used_at = 1;
  s.touch('a');
  assert.ok(s.state.items.a.used_at > Date.now() - 1000);
  s.touch('нема');
});

test('видалити одне й усе', async () => {
  const s = new OfflineStore(fresh());
  const a = await s.download(job('a', 10));
  await s.download(job('b', 10, { thumb_url: `${base}/thumb` }));
  assert.equal(s.remove('a'), true);
  assert.equal(s.remove('a'), false);
  assert.equal(s.fileFor(a.file), null);
  s.clear();
  assert.equal(s.list().items.length, 0);
  assert.deepEqual(fs.readdirSync(s.files), []);
});

test('скасування, обрив і помилки не лишають файлів', async () => {
  const s = new OfflineStore(fresh());
  const p = s.download({ key: 'slow', url: `${base}/slow`, ext: 'mp4' });
  await new Promise((r) => setTimeout(r, 100));
  await assert.rejects(s.download({ key: 'slow', url: `${base}/slow`, ext: 'mp4' }), /уже завантажується/);
  s.cancel('slow');
  await assert.rejects(p, (e) => e.cancelled === true);

  await assert.rejects(s.download({ key: 'short', url: `${base}/short`, ext: 'mp4' }));
  await assert.rejects(s.download({ key: 'x', url: `${base}/nope`, ext: 'mp4' }), /404/);
  await assert.rejects(s.download({ key: 'x', url: 'file:///etc/passwd', ext: 'mp4' }), /адреса/);
  await assert.rejects(s.download({ key: 'x', url: `${base}/file/1`, ext: '../x' }), /розширення/);
  await assert.rejects(s.download({ key: '', url: `${base}/file/1`, ext: 'mp4' }), /ключа/);
  assert.deepEqual(fs.readdirSync(s.files), []);
  assert.equal(s.list().downloads.length, 0);
});

test('недокачане після аварійного виходу й записи без файлів прибираються під час запуску', async () => {
  const dir = fresh();
  const s = new OfflineStore(dir);
  const a = await s.download(job('a', 10));
  await s.download(job('b', 10));
  fs.writeFileSync(path.join(s.files, 'abc.mp4.part'), 'x');
  fs.rmSync(path.join(s.files, a.file));
  const again = new OfflineStore(dir);
  assert.deepEqual(again.list().items.map((i) => i.key), ['b']);
  assert.ok(!fs.existsSync(path.join(s.files, 'abc.mp4.part')));
});

test('fileFor не виходить за межі теки', () => {
  const s = new OfflineStore(fresh());
  assert.equal(s.fileFor('../index.json'), null);
  assert.equal(s.fileFor('index.json'), null);
  assert.equal(s.fileFor('0123456789abcdef01234567.mp4'), null, 'такого файлу немає');
});

test('serveFile: увесь файл і шматок для перемотування', async () => {
  const f = path.join(tmp, 'song.m4a');
  fs.writeFileSync(f, Buffer.from('0123456789'));
  const req = (range) => new Request('zdybanka://app/offline/x', { headers: range ? { Range: range } : {} });
  const all = await serveFile(f, req());
  assert.equal(all.status, 200);
  assert.equal(all.headers.get('content-type'), 'audio/mp4');
  assert.equal(await all.text(), '0123456789');

  const part = await serveFile(f, req('bytes=2-5'));
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), 'bytes 2-5/10');
  assert.equal(await part.text(), '2345');
  assert.equal(await (await serveFile(f, req('bytes=7-'))).text(), '789');
  assert.equal(await (await serveFile(f, req('bytes=-3'))).text(), '789');
  assert.equal((await serveFile(f, req('bytes=20-'))).status, 416);
});
