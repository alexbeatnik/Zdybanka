import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { WebSocket } from 'ws';
import { startServer, waitFor } from './helpers.js';

let srv, owner, one, two, other;
before(async () => {
  srv = await startServer({ P2P: '0' });
  owner = await srv.register('olena', 'Олена', 'Коваль');
  one = await srv.register('taras', 'Тарас', 'Сірко');
  two = await srv.register('maria', 'Марія', 'Лісова');
  other = await srv.register('oleksa', 'Олекса', 'Мирний');
  for (const u of [one, two]) {
    await owner.post('/friends/' + u.user.id);
    await u.post('/friends/' + owner.user.id);
  }
});
after(() => srv.close());

const create = (members) => owner.post('/chats', { title: 'Гори', members: members.map((u) => u.user.id) });

test('запрошення лише друзям, список і текст доступні тільки учасникам', async () => {
  assert.equal((await srv.anon.get('/chats')).status, 401);
  assert.equal((await create([one, other])).status, 403);
  assert.deepEqual((await one.get('/chats')).body.items, []);
  const created = await create([one]);
  assert.equal(created.status, 201);
  const path = '/chats/' + created.body.id;
  assert.equal((await other.get(path)).status, 404);
  assert.equal((await other.post(path + '/join')).status, 404);
  assert.equal((await one.post(path + '/messages', { text: 'ще рано' })).status, 403);
  await owner.post(path + '/messages', { text: 'старе' });
  const invite = (await one.get(path)).body;
  assert.equal(invite.state, 'invited');
  assert.deepEqual(invite.items, []);
  assert.equal(invite.last, null);
  assert.equal(invite.members, undefined);
  assert.equal((await one.get('/counters')).body.messages, 1);
  assert.equal((await one.post(path + '/join')).status, 200);
  assert.equal((await one.get('/counters')).body.messages, 0);
  assert.equal((await one.post(path + '/invite', { members: [two.user.id] })).status, 403);
  assert.equal((await owner.post(path + '/invite', { members: [two.user.id] })).status, 200);
  await two.post(path + '/join');
  await one.post(path + '/messages', { text: 'Привіт' });
  const page = (await two.get(path)).body;
  assert.deepEqual(page.items.map((m) => m.text), ['Привіт']);
  assert.equal(page.items[0].name, 'Тарас Сірко');
  assert.equal(page.unread, 1);
  assert.equal((await two.get('/counters')).body.messages, 1);
  await two.post(path + '/read', { through: page.items[0].id });
  assert.equal((await two.get('/counters')).body.messages, 0);
  assert.equal((await one.post(path + '/remove', { token: page.self })).status, 403);
  assert.equal((await owner.post(path + '/remove', { token: page.self })).status, 200);
  assert.equal((await two.get(path)).status, 404);
  assert.equal((await two.post(path + '/messages', { text: 'після' })).status, 404);
  assert.equal((await two.post(path + '/join')).status, 404);
  await owner.post(path + '/invite', { members: [two.user.id] });
  await two.post(path + '/join');
  assert.deepEqual((await two.get(path)).body.items, []);
  assert.equal((await owner.post(path + '/leave')).status, 400);
  assert.equal((await one.post(path + '/leave')).status, 200);
  assert.equal((await one.get(path)).status, 404);
});

test('сигнал у групі отримують лише активні учасники, окрім автора', async (t) => {
  const { id } = (await create([one, two])).body;
  const path = '/chats/' + id;
  const [author, recipient, invited] = await Promise.all([owner, one, two].map(async (u) => {
    const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws?token=${u.token}`);
    t.after(() => ws.terminate());
    const events = [];
    ws.on('message', (raw) => events.push(JSON.parse(raw)));
    await waitFor(() => events.some((e) => e.type === 'hello'));
    return () => events.filter((e) => e.type === 'group_changed' && e.data.id === id).map((e) => e.data);
  }));
  await one.post(path + '/join');
  await owner.post(path + '/messages', { text: 'Вітаю' });
  await waitFor(() => [author, recipient, invited].every((events) => events().length >= 2));
  assert.deepEqual(recipient(), [{ id }, { id, incoming: true }]);
  assert.deepEqual(author(), [{ id }, { id }]);
  assert.deepEqual(invited(), [{ id }, { id }]);
  await owner.post(path + '/close');
});

test('пагінація, межа прочитаного й відмова від запрошення', async () => {
  const path = '/chats/' + (await create([one, two])).body.id;
  await one.post(path + '/join');
  await two.post(path + '/leave');
  assert.equal((await two.get(path)).status, 404);
  for (let i = 1; i <= 53; i++) await owner.post(path + '/messages', { text: 'Запис ' + i });
  const last = (await one.get(path)).body;
  assert.equal(last.has_more, true);
  assert.equal(last.items[0].text, 'Запис 4');
  const first = (await one.get(path + '?before_id=' + last.items[0].id)).body;
  assert.deepEqual(first.items.map((m) => m.text), ['Запис 1', 'Запис 2', 'Запис 3']);
  await one.post(path + '/read', { through: last.items.at(-2).id });
  assert.equal((await one.get(path)).body.unread, 1);
  assert.equal((await one.post(path + '/messages', { text: ' ' })).status, 400);
});

test('тільки засновник може закрити групу для учасників і запрошених', async () => {
  const path = '/chats/' + (await create([one, two])).body.id;
  await one.post(path + '/join');
  await owner.post(path + '/messages', { text: 'Вітаю' });
  assert.equal((await one.post(path + '/close')).status, 403);
  assert.equal((await two.post(path + '/close')).status, 403);
  assert.equal((await owner.post(path + '/close')).status, 200);
  for (const u of [owner, one, two]) {
    assert.equal((await u.get(path)).status, 404);
    assert.equal((await u.post(path + '/join')).status, 404);
    assert.equal((await u.post(path + '/messages', { text: 'Спроба' })).status, 404);
  }
});

test('налаштування групи бачить лише їхній власник, вихід прибирає їх', async () => {
  const { id } = (await create([two])).body;
  const key = 'group/' + id;
  const path = '/dialogs/' + key;
  const prefs = async (u) => (await u.get('/dialogs')).body.settings[key];
  assert.equal((await other.patch(path, { pinned: true })).status, 404);
  assert.equal((await two.patch(path, { pinned: true, color: 'coral' })).status, 200);
  assert.equal(await prefs(owner), undefined);
  await two.post('/chats/' + id + '/join');
  assert.equal((await prefs(two)).pinned, true);
  await two.post('/chats/' + id + '/leave');
  assert.equal(await prefs(two), undefined);
  assert.equal((await two.patch(path, { archived: true })).status, 404);
});
