import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, client } from './helpers.js';

let srv;
before(async () => {
  srv = await startServer();
});
after(() => srv.close());

test('server-info до першої реєстрації: реєстрація відкрита, людей немає', async () => {
  const r = await srv.anon.get('/server-info');
  assert.equal(r.status, 200);
  assert.equal(r.body.app, 'zdybanka');
  assert.equal(r.body.has_users, false);
  assert.equal(r.body.registration_open, true);
  assert.equal(r.body.news, false);
  assert.ok(r.body.limits.photo_mb > 0);
});

test('реєстрація перевіряє логін, пароль та ім’я', async () => {
  const reg = (body) => srv.anon.post('/auth/register', { login: 'taras', password: 'secret123', first_name: 'Тарас', ...body });
  assert.equal((await reg({ login: 'ab' })).status, 400, 'логін закороткий');
  assert.equal((await reg({ login: 'з пробілом' })).status, 400, 'пробіл у логіні');
  assert.equal((await reg({ password: '12345' })).status, 400, 'пароль закороткий');
  assert.equal((await reg({ first_name: '   ' })).status, 400, 'порожнє ім’я');
});

test('хто зареєструвався — власник пристрою; дату народження вказувати не обов’язково', async () => {
  const owner = await srv.register('oleksii', 'Олексій', 'Поляков');
  assert.equal(owner.user.is_owner, true);
  assert.equal(owner.user.name, 'Олексій Поляков');
  const olena = await srv.register('olena', 'Олена', 'Коваль');
  assert.equal(olena.user.is_owner, false);
  const info = await srv.anon.get('/server-info');
  assert.equal(info.body.has_users, true);
  assert.equal(info.body.registration_open, false, 'один пристрій — одна людина');
  const me = async () => (await owner.get(`/users/${owner.user.id}`)).body;
  assert.equal((await me()).birthday, '');
  assert.equal((await owner.patch('/me', { birthday: '1990-04-12' })).status, 200);
  assert.equal((await me()).birthday, '1990-04-12');
  assert.equal((await owner.patch('/me', { birthday: '' })).status, 200, 'дату можна й прибрати');
  assert.equal((await me()).birthday, '');
});

test('вхід: правильний пароль дає токен, неправильний — 401 українською', async () => {
  const ok = await srv.anon.post('/auth/login', { login: 'olena', password: 'secret123' });
  assert.equal(ok.status, 200);
  assert.ok(ok.body.token);
  const bad = await srv.anon.post('/auth/login', { login: 'olena', password: 'wrong-pass' });
  assert.equal(bad.status, 401);
  assert.equal(bad.body.error, 'Неправильний логін або пароль');
  const nobody = await srv.anon.post('/auth/login', { login: 'nobody', password: 'secret123' });
  assert.equal(nobody.status, 401);
});

test('без токена закриті маршрути відповідають 401, з чужим токеном — теж', async () => {
  for (const url of ['/me', '/feed', '/dialogs', '/notifications', '/news']) {
    assert.equal((await srv.anon.get(url)).status, 401, url);
  }
  assert.equal((await client(srv.base, 'not-a-token').get('/me')).status, 401);
});

test('невідомий метод API — 404 з JSON (без входу — 401), кривий JSON — 400', async () => {
  assert.equal((await srv.anon.get('/no-such-thing')).status, 401);
  const r = await (await srv.login('olena')).get('/no-such-thing');
  assert.equal(r.status, 404);
  assert.ok(r.body.error);
  const res = await fetch(`${srv.base}/api/auth/login`, { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{oops' });
  assert.equal(res.status, 400);
  assert.equal((await res.json()).error, 'Некоректний JSON');
});

test('/me і /counters повертають поточну людину', async () => {
  const me = await srv.login('olena');
  const r = await me.get('/me');
  assert.equal(r.status, 200);
  assert.equal(r.body.user.login, 'olena');
  assert.deepEqual(Object.keys(r.body.counters).sort(), ['friends', 'messages', 'notifications']);
  assert.equal((await me.get('/counters')).status, 200);
});

test('вихід робить токен недійсним', async () => {
  const me = await srv.login('olena');
  assert.equal((await me.post('/auth/logout')).status, 200);
  assert.equal((await me.get('/me')).status, 401);
});

test('зміна пароля: старий пароль перевіряється, інші сеанси можна закрити', async () => {
  const a = await srv.login('olena');
  const b = await srv.login('olena');
  assert.equal((await a.post('/me/password', { old_password: 'wrong', new_password: 'newsecret' })).status, 400);
  assert.equal((await a.post('/me/password', { old_password: 'secret123', new_password: '123' })).status, 400);
  const sessions = await a.get('/me/sessions');
  assert.ok(sessions.body.items.length >= 2);
  assert.equal(sessions.body.items.filter((s) => s.current).length, 1);
  assert.ok(sessions.body.items.every((s) => !('token_hash' in s)), 'хеші токенів не віддаються');

  assert.equal((await a.post('/me/password', { old_password: 'secret123', new_password: 'newsecret', logout_others: true })).status, 200);
  assert.equal((await a.get('/me')).status, 200, 'поточний сеанс лишається');
  assert.equal((await b.get('/me')).status, 401, 'інший сеанс закрито');
  assert.equal((await srv.anon.post('/auth/login', { login: 'olena', password: 'secret123' })).status, 401);
  assert.equal((await srv.anon.post('/auth/login', { login: 'olena', password: 'newsecret' })).status, 200);
});

test('завершення вибраного сеансу зберігає поточний та інші входи', async () => {
  const owner = await srv.register('session_owner');
  const tablet = await srv.login('session_owner');
  const phone = await srv.login('session_owner');
  const other = await srv.register('session_neighbor');
  const currentId = async (c) => (await c.get('/me/sessions')).body.items.find((s) => s.current).id;
  const target = '/me/sessions/' + await currentId(tablet);
  assert.equal((await other.del(target)).status, 404);
  assert.equal((await tablet.del(target)).status, 400);
  assert.equal((await srv.anon.del(target)).status, 401);
  assert.equal((await owner.del(target)).status, 200);
  assert.equal((await owner.del(target)).status, 404);
  assert.equal((await tablet.get('/me')).status, 401);
  assert.equal((await phone.get('/me')).status, 200);
  assert.equal((await owner.get('/me/sessions')).body.items.length, 2);
  assert.equal((await other.get('/me')).status, 200);
});

test('після 10 невдалих спроб вхід тимчасово блокується', async () => {
  await srv.register('brute', 'Перевірка');
  let last;
  for (let i = 0; i < 11; i++) last = await srv.anon.post('/auth/login', { login: 'brute', password: `wrong${i}` });
  assert.equal(last.status, 429);
  const right = await srv.anon.post('/auth/login', { login: 'brute', password: 'secret123' });
  assert.equal(right.status, 429, 'навіть правильний пароль чекає');
});
