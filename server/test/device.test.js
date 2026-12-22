import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer, form, file, gone } from './helpers.js';
import { png } from './fixtures.js';

let srv;
let owner;
let olena;
before(async () => {
  srv = await startServer();
  owner = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
});
after(() => srv.close());

test('пристроєм керує лише його власник', async () => {
  for (const url of ['/device/stats', '/device/settings', '/device/telegram', '/device/library']) {
    assert.equal((await olena.get(url)).status, 403, url);
  }
  assert.equal((await owner.get('/me')).body.user.is_owner, true);
  assert.equal((await olena.get('/me')).body.user.is_owner, false);
  // ролі адміністратора більше немає: ні в профілі, ні в адресах
  assert.ok(!('is_admin' in (await olena.get(`/users/${owner.user.id}`)).body));
  assert.equal((await owner.get('/admin/stats')).status, 404);
});

test('статистика: кількості й місце на диску', async () => {
  const r = await owner.get('/device/stats');
  assert.equal(r.status, 200);
  assert.equal(r.body.friends, 0);
  assert.equal(typeof r.body.disk_bytes, 'number');
  assert.equal(typeof r.body.channels, 'number');
  assert.ok('queue' in r.body.media);
});

test('один пристрій — одна людина: другого облікового запису не створити', async () => {
  const info = await srv.anon.get('/server-info');
  assert.equal(info.body.registration_open, false);
  assert.equal(info.body.has_users, true);
  const reg = await srv.anon.post('/auth/register', { login: 'taras', password: 'secret123', first_name: 'Тарас' });
  assert.equal(reg.status, 403);
  assert.match(reg.body.error, /вже є обліковий запис/);
  assert.equal((await owner.post('/device/users', { login: 'taras', password: 'secret123', first_name: 'Тарас' })).status, 404);
});

test('назва мережі', async () => {
  assert.deepEqual((await owner.patch('/device/settings', { site_name: 'Наш дім' })).body, { site_name: 'Наш дім' });
  assert.equal((await srv.anon.get('/server-info')).body.name, 'Наш дім');
});

test('видалити зайвий обліковий запис (npm run device -- delete): зникають дописи, фото, повідомлення', async () => {
  const ivan = await srv.register('ivan', 'Іван', 'Сірко');
  const post = (await ivan.post('/wall', form({ text: 'Мій допис', photo: file('p.png', png(20, 20), 'image/png') }))).body;
  const photoDisk = srv.mediaPath(post.photo.url);
  const msg = (await ivan.post(`/messages/${olena.user.id}`, form({ photo: file('m.png', png(20, 20), 'image/png') }))).body;
  const msgDisk = srv.mediaPath(msg.photo);

  const { deleteUserCompletely } = await import('../src/routes/device.js');
  deleteUserCompletely(ivan.user.id);

  assert.equal((await ivan.get('/me')).status, 401);
  assert.equal((await olena.get(`/users/${ivan.user.id}`)).status, 404);
  assert.equal((await olena.get(`/posts/${post.id}`)).status, 404);
  assert.ok(await gone(photoDisk), 'фото з диска прибрано');
  assert.ok(await gone(msgDisk), 'файл із повідомлення прибрано');
  const dialogs = await olena.get('/dialogs');
  assert.ok(!dialogs.body.items.some((d) => d.peer.id === ivan.user.id), 'розмова з видаленою людиною зникла');
});

test('з TELEGRAM=0 канал можна додати до списку, але сервер у Telegram не ходить', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, opts) => {
    if (/t\.me|telesco\.pe|telegram\.org/.test(String(url))) calls.push(String(url));
    return realFetch(url, opts);
  };
  try {
    const add = await owner.post('/device/telegram', { username: '@some_channel' });
    assert.equal(add.status, 201);
    assert.equal(add.body.enabled, false, 'вкладка бачить, що новини вимкнено');
    const refresh = await owner.post('/device/telegram/refresh');
    assert.equal(refresh.status, 400);
    assert.match(refresh.body.error, /TELEGRAM=0/);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(calls, []);
    assert.equal((await srv.anon.get('/server-info')).body.news, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
