import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { WebSocket } from 'ws';
import fs from 'node:fs';
import { startServer, form, file, gone } from './helpers.js';
import { png } from './fixtures.js';

let srv;
let admin;
let olena;
before(async () => {
  srv = await startServer();
  admin = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
});
after(() => srv.close());

test('звичайна людина не має доступу до /admin', async () => {
  for (const url of ['/admin/stats', '/admin/settings', '/admin/users', '/admin/telegram']) {
    const r = await olena.get(url);
    assert.equal(r.status, 403, url);
  }
  assert.equal((await olena.post('/admin/users', { login: 'hacker', password: 'secret123', first_name: 'X' })).status, 403);
});

test('статистика: кількості й місце на диску', async () => {
  const r = await admin.get('/admin/stats');
  assert.equal(r.status, 200);
  assert.equal(r.body.users, 2);
  assert.equal(typeof r.body.disk_bytes, 'number');
  assert.equal(typeof r.body.channels, 'number');
  assert.ok('queue' in r.body.media);
});

test('закрита реєстрація: самі зареєструватися не можна, адміністратор додає людей', async () => {
  assert.equal((await admin.patch('/admin/settings', { registration: 'maybe' })).status, 400);
  assert.equal((await admin.patch('/admin/settings', { registration: 'closed', site_name: 'Наш дім' })).body.registration, 'closed');
  const info = await srv.anon.get('/server-info');
  assert.equal(info.body.registration_open, false);
  assert.equal(info.body.name, 'Наш дім');
  const reg = await srv.anon.post('/auth/register', { login: 'taras', password: 'secret123', first_name: 'Тарас' });
  assert.equal(reg.status, 403);

  const add = await admin.post('/admin/users', { login: 'taras', password: 'taras123', first_name: 'Тарас', last_name: 'Шевчук' });
  assert.equal(add.status, 201);
  assert.equal((await admin.post('/admin/users', { login: 'taras', password: 'taras123', first_name: 'Тарас' })).status, 409);
  assert.equal((await admin.post('/admin/users', { login: 'x', password: 'taras123', first_name: 'Тарас' })).status, 400);
  const taras = await srv.login('taras', 'taras123');
  assert.equal(taras.user.is_admin, false);
  await admin.patch('/admin/settings', { registration: 'open' });
});

test('скинути пароль: старі сеанси закриваються', async () => {
  const taras = await srv.login('taras', 'taras123');
  const id = taras.user.id;
  assert.equal((await admin.post(`/admin/users/${id}/password`, { password: '123' })).status, 400);
  assert.equal((await admin.post(`/admin/users/${id}/password`, { password: 'reset-123' })).status, 200);
  assert.equal((await taras.get('/me')).status, 401);
  await srv.login('taras', 'reset-123');
});

test('скинути пароль: відкрите з’єднання закривається одразу', async () => {
  const taras = await srv.login('taras', 'reset-123');
  const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws?token=${taras.token}`);
  await once(ws, 'message');
  const closed = once(ws, 'close', { signal: AbortSignal.timeout(3000) });
  assert.equal((await admin.post(`/admin/users/${taras.user.id}/password`, { password: 'reset-123' })).status, 200);
  assert.equal((await closed)[0], 4001);
});

test('канал чи друг з іншого вузла — не обліковий запис: пароля, прав і видалення для них немає', async () => {
  const { q } = await import('../src/db.js');
  for (const flag of ['is_bot', 'is_remote']) {
    const { id } = q.run(`INSERT INTO users(login, password_hash, first_name, ${flag}, created_at) VALUES (?, '', 'Хтось', 1, 0)`, flag);
    assert.equal((await admin.post(`/admin/users/${id}/password`, { password: 'secret123' })).status, 404);
    assert.equal((await admin.post(`/admin/users/${id}/admin`, { is_admin: true })).status, 404);
    assert.equal((await admin.del(`/admin/users/${id}`)).status, 404);
    assert.deepEqual({ ...q.get('SELECT password_hash, is_admin FROM users WHERE id = ?', id) }, { password_hash: '', is_admin: 0 });
    q.run('DELETE FROM users WHERE id = ?', id);
  }
});

test('права адміністратора: видати іншому, зняти з себе не можна', async () => {
  const taras = await srv.login('taras', 'reset-123');
  assert.equal((await admin.post(`/admin/users/${taras.user.id}/admin`, { is_admin: true })).status, 200);
  assert.equal((await taras.get('/admin/stats')).status, 200);
  assert.equal((await admin.post(`/admin/users/${admin.user.id}/admin`, { is_admin: false })).status, 400);
  await admin.post(`/admin/users/${taras.user.id}/admin`, { is_admin: false });
  assert.equal((await taras.get('/admin/stats')).status, 403);
});

test('видалити людину: зникають її дописи, фото, повідомлення', async () => {
  const ivan = await srv.register('ivan', 'Іван', 'Сірко');
  const post = (await ivan.post('/wall', form({ text: 'Мій допис', photo: file('p.png', png(20, 20), 'image/png') }))).body;
  const photoDisk = srv.mediaPath(post.photo.url);
  const msg = (await ivan.post(`/messages/${olena.user.id}`, form({ photo: file('m.png', png(20, 20), 'image/png') }))).body;
  const msgDisk = srv.mediaPath(msg.photo);

  assert.equal((await admin.del(`/admin/users/${admin.user.id}`)).status, 400, 'себе не видалити');
  assert.equal((await admin.del(`/admin/users/${ivan.user.id}`)).status, 200);

  assert.equal((await ivan.get('/me')).status, 401);
  assert.equal((await olena.get(`/users/${ivan.user.id}`)).status, 404);
  assert.equal((await olena.get(`/posts/${post.id}`)).status, 404);
  assert.ok(await gone(photoDisk), 'фото з диска прибрано');
  assert.ok(await gone(msgDisk), 'файл із повідомлення прибрано');
  const dialogs = await olena.get('/dialogs');
  assert.ok(!dialogs.body.items.some((d) => d.peer.id === ivan.user.id), 'розмова з видаленою людиною зникла');
});

test('список людей в адмінці', async () => {
  const r = await admin.get('/admin/users');
  assert.deepEqual(r.body.items.map((u) => u.login), ['oleksii', 'olena', 'taras']);
  assert.equal(r.body.items[0].is_admin, true);
});

test('з TELEGRAM=0 канал можна додати до списку, але сервер у Telegram не ходить', async () => {
  const realFetch = globalThis.fetch;
  const calls = [];
  globalThis.fetch = (url, opts) => {
    if (/t\.me|telesco\.pe|telegram\.org/.test(String(url))) calls.push(String(url));
    return realFetch(url, opts);
  };
  try {
    const add = await admin.post('/admin/telegram', { username: '@some_channel' });
    assert.equal(add.status, 201);
    assert.equal(add.body.enabled, false, 'адмінка бачить, що новини вимкнено');
    const refresh = await admin.post('/admin/telegram/refresh');
    assert.equal(refresh.status, 400);
    assert.match(refresh.body.error, /TELEGRAM=0/);
    await new Promise((r) => setTimeout(r, 200));
    assert.deepEqual(calls, []);
    assert.equal((await srv.anon.get('/server-info')).body.news, false);
  } finally {
    globalThis.fetch = realFetch;
  }
});
