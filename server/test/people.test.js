import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, form, file } from './helpers.js';
import { png } from './fixtures.js';

let srv;
let oleksii;
let olena;
let taras;
before(async () => {
  srv = await startServer();
  oleksii = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль', { sex: 1 });
  taras = await srv.register('taras', 'Тарас', 'Шевчук', { sex: 2 });
});
after(() => srv.close());

test('анкета: зміни зберігаються, порожнє ім’я не приймається, сімейного стану немає', async () => {
  const r = await olena.patch('/me', { city: 'Київ', about: 'Люблю каву', job: 'Дизайнерка', relation: 3 });
  assert.equal(r.status, 200);
  const p = await taras.get(`/users/${olena.user.id}`);
  assert.equal(p.status, 200);
  assert.equal(p.body.city, 'Київ');
  assert.equal(p.body.about, 'Люблю каву');
  assert.ok(!('relation' in p.body), 'поля «сімейний стан» більше немає');
  assert.equal((await olena.patch('/me', { first_name: '' })).status, 400);
  // довше за 50 — не обрізається мовчки, а не приймається: інакше форма казала б «збережено», а ім’я було б інше
  const long = await olena.patch('/me', { first_name: 'Олена'.repeat(20) });
  assert.equal(long.status, 400);
  assert.match(long.body.error, /50 символів/);
  assert.equal((await olena.get(`/users/${olena.user.id}`)).body.first_name, 'Олена', 'ім’я лишилося');
  assert.equal((await olena.patch('/me', { first_name: 'О'.repeat(50) })).body.user.first_name.length, 50, 'рівно 50 — можна');
  await olena.patch('/me', { first_name: 'Олена' });
});

test('статус: один рядок до 160 символів', async () => {
  const r = await olena.put('/me/status', { status: 'перший\nдругий' });
  assert.equal(r.body.status, 'перший другий');
  assert.equal((await olena.put('/me/status', { status: 'x'.repeat(500) })).body.status.length, 160);
  const me = await olena.get('/me');
  assert.equal(me.body.user.status.length, 160);
});

test('налаштування: тема, колір і логін перевіряються', async () => {
  assert.equal((await olena.patch('/me/settings', { theme: 'neon' })).status, 400);
  assert.equal((await olena.patch('/me/settings', { accent: 'gold' })).status, 400);
  assert.equal((await olena.patch('/me/settings', { login: 'taras' })).status, 409);
  const r = await olena.patch('/me/settings', { theme: 'dark', accent: 'violet' });
  assert.equal(r.body.user.theme, 'dark');
  assert.equal(r.body.user.accent, 'violet');
});

test('пошук людей: за ім’ям, прізвищем навпаки, логіном і містом, без урахування регістру', async () => {
  const names = async (q) => (await taras.get(`/users?q=${encodeURIComponent(q)}`)).body.items.map((u) => u.name);
  assert.deepEqual(await names('олена'), ['Олена Коваль']);
  assert.deepEqual(await names('Коваль Олена'), ['Олена Коваль']);
  assert.deepEqual(await names('OLENA'), ['Олена Коваль']);
  assert.deepEqual(await names('київ'), ['Олена Коваль']);
  assert.deepEqual(await names('нікого-такого'), []);
});

test('профіль неіснуючої людини — 404', async () => {
  assert.equal((await taras.get('/users/99999')).status, 404);
});

test('аватар: завантаження фото, потім прибрати', async () => {
  const up = await olena.post('/me/avatar', form({ photo: file('me.png', png(64, 64), 'image/png'), width: 64, height: 64 }));
  assert.equal(up.status, 200);
  assert.match(up.body.user.avatar, /^\/media\/photos\/[0-9a-f]{32}\.png$/);
  const img = await fetch(srv.base + up.body.user.avatar);
  assert.equal(img.status, 200);
  assert.equal(img.headers.get('content-type'), 'image/png');
  const rm = await olena.del('/me/avatar');
  assert.equal(rm.body.user.avatar, null);
});

test('завантаження не-картинки як аватара відхиляється українською', async () => {
  const r = await olena.post('/me/avatar', form({ photo: file('virus.exe', Buffer.from('MZ...'), 'application/octet-stream') }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /не схожий на зображення/);
});

test('друзі: заявка → вхідна в іншого → прийняти → друзі в обох', async () => {
  const sent = await olena.post(`/friends/${taras.user.id}`);
  assert.equal(sent.body.status, 'requested');
  assert.equal((await olena.post(`/friends/${taras.user.id}`)).body.status, 'requested', 'повторна заявка нічого не ламає');
  assert.equal((await taras.get('/counters')).body.friends, 1);
  const req = await taras.get('/friends/requests');
  assert.deepEqual(req.body.incoming.map((u) => u.id), [olena.user.id]);
  assert.equal((await taras.get(`/users/${olena.user.id}`)).body.friend_status, 'incoming');

  assert.equal((await taras.post(`/friends/${olena.user.id}`)).body.status, 'friends');
  assert.equal((await taras.get('/counters')).body.friends, 0);
  const list = await olena.get(`/users/${olena.user.id}/friends`);
  assert.deepEqual(list.body.items.map((u) => u.id), [taras.user.id]);
  assert.equal((await olena.get(`/users/${taras.user.id}`)).body.friend_status, 'friends');
  // Олена отримала сповіщення, що заявку прийнято
  const n = await olena.get('/notifications');
  assert.ok(n.body.items.some((x) => x.type === 'friend_accept'));
});

test('спільні друзі', async () => {
  await oleksii.post(`/friends/${taras.user.id}`);
  await taras.post(`/friends/${oleksii.user.id}`);
  const mutual = await oleksii.get(`/users/${olena.user.id}/friends?section=mutual`);
  assert.deepEqual(mutual.body.items.map((u) => u.id), [taras.user.id]);
  assert.equal(mutual.body.items[0].friend_status, 'friends');
});

test('пошук і сортування друзів перед поділом на сторінки', async () => {
  const list = async (query) => (await taras.get(`/users/${taras.user.id}/friends?limit=1&sort=name&${query}`)).body;
  assert.equal((await list('')).count, 2);
  assert.equal((await list('')).items[0].id, oleksii.user.id);
  assert.equal((await list('offset=1')).items[0].id, olena.user.id);
  assert.equal((await list('q=КИЇВ')).items[0].id, olena.user.id);
  assert.equal((await list('q=Коваль%20олена')).count, 1);
  assert.equal((await list('q=Відсутній')).count, 0);
});

test('друзі: не можна додати себе чи неіснуючу людину', async () => {
  assert.equal((await olena.post(`/friends/${olena.user.id}`)).status, 400);
  assert.equal((await olena.post('/friends/99999')).status, 404);
});

test('видалити з друзів — зникає в обох', async () => {
  assert.equal((await oleksii.del(`/friends/${taras.user.id}`)).body.status, 'none');
  const a = await taras.get(`/users/${taras.user.id}/friends`);
  assert.ok(!a.body.items.some((u) => u.id === oleksii.user.id));
});

test('відхилити заявку', async () => {
  await oleksii.post(`/friends/${olena.user.id}`);
  await olena.del(`/friends/${oleksii.user.id}`);
  const r = await oleksii.get('/friends/requests');
  assert.equal(r.body.outgoing.length, 0);
});

test('«помахати»: сповіщення приходить, собі — не можна', async () => {
  assert.equal((await olena.post(`/users/${olena.user.id}/poke`)).status, 400);
  assert.equal((await olena.post(`/users/${oleksii.user.id}/poke`)).status, 200);
  const n = await oleksii.get('/notifications');
  const poke = n.body.items.find((x) => x.type === 'poke');
  assert.ok(poke);
  assert.equal((await oleksii.get('/counters')).body.notifications > 0, true);
  await oleksii.post('/notifications/read');
  assert.equal((await oleksii.get('/counters')).body.notifications, 0);
  await oleksii.del('/notifications');
  assert.equal((await oleksii.get('/notifications')).body.items.length, 0);
});

test('/home: заявки, друзі онлайн і «можливо, ви знайомі»', async () => {
  const r = await taras.get('/home');
  assert.equal(r.status, 200);
  assert.ok(Array.isArray(r.body.suggestions));
  assert.ok(!r.body.suggestions.some((u) => u.id === olena.user.id), 'друзів не пропонує');
});

test('прочитання сторінки сповіщень не зачіпає інших подій та отримувачів', async () => {
  const { q } = await import('../src/db.js');
  const add = (user, type) => q.run('INSERT INTO notifications(user_id,actor_id,type,created_at) VALUES(?,?,?,unixepoch())',
    user.user.id, taras.user.id, type).id;
  const old = add(oleksii, 'poke');
  add(oleksii, 'reply');
  const current = add(oleksii, 'like');
  const other = add(olena, 'like');
  const path = '/notifications?filter=reactions&limit=1';
  const first = (await oleksii.get(path)).body;
  assert.equal(first.items[0].id, current);
  assert.equal(first.has_more, true);
  add(oleksii, 'poke');
  const read = await oleksii.post('/notifications/read', { ids: [current, other] });
  assert.equal(read.body.unread, 3);
  assert.equal((await oleksii.get(path + '&before_id=' + current)).body.items[0].id, old);
  assert.equal((await olena.get(path)).body.items[0].is_read, false);
  assert.equal((await oleksii.get('/notifications?filter=discussions')).body.items[0].is_read, false);
  assert.equal((await oleksii.post('/notifications/read', { ids: [] })).body.unread, 3);
  assert.equal((await oleksii.post('/notifications/read', { ids: [null] })).status, 400);
});
