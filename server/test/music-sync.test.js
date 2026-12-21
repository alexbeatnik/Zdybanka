import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, form, file } from './helpers.js';
import { wav } from './fixtures.js';

let server, host, other, guest, second, a, b;
before(async () => {
  server = await startServer({ P2P: '0' });
  host = await server.register('olena');
  second = await server.login('olena');
  guest = await server.register('taras');
  other = await server.register('lilia');
  await host.post('/friends/' + guest.user.id);
  await guest.post('/friends/' + host.user.id);
  const upload = async (title) => (await host.post('/audio', form({
    audio: file('song.wav', wav(1), 'audio/wav'), title, duration: 60,
  }))).body.id;
  a = await upload('Дощ');
  b = await upload('Сонце');
});
after(() => server.close());

test('Плейлист доступний після прийняття запрошення, учасники впорядковують треки, власник керує доступом', async () => {
  const path = '/audio/playlists';
  const { id } = (await host.post(path, { title: 'Дорога', audio_id: a })).body;
  const url = path + '/' + id;
  const read = (user) => user.get('/audio/library', { view: 'playlist', id });
  const invite = () => host.post(url + '/invite', { members: [guest.user.id] });
  const join = () => guest.post(url + '/join');
  const leave = url + '/members/' + guest.user.id;
  assert.equal((await host.post(url + '/invite', { members: [guest.user.id, other.user.id] })).status, 403);
  assert.equal((await join()).status, 404);
  assert.equal((await invite()).status, 200);
  assert.equal((await invite()).status, 200);
  assert.equal((await guest.get(path)).body.invites.length, 1);
  assert.equal((await guest.get(path)).body.items.length, 0);
  assert.equal((await read(guest)).status, 404);
  assert.equal((await guest.put(url + '/' + b, {})).status, 404);
  assert.equal((await other.post(url + '/join')).status, 404);
  assert.equal((await guest.del(leave)).status, 200);
  assert.equal((await join()).status, 404);
  await invite();
  assert.equal((await join()).status, 200);
  assert.equal((await guest.get(path)).body.invites.length, 0);
  assert.equal((await guest.get(path)).body.items[0].members, 1);
  assert.equal((await guest.get('/audio/search', { exclude_playlist: id })).body.count, 1);
  assert.equal((await guest.put(url + '/' + b, {})).status, 200);
  await guest.patch(url + '/' + b, { direction: 'up' });
  assert.deepEqual((await read(host)).body.items.map((x) => x.id), [b, a]);
  assert.equal((await guest.del(url + '/' + a)).status, 200);
  assert.equal((await guest.patch(url, { title: 'Зміна' })).status, 404);
  assert.equal((await guest.post(url + '/invite', { members: [other.user.id] })).status, 404);
  assert.equal((await guest.del(url)).status, 404);
  assert.equal((await host.del(leave)).status, 200);
  assert.equal((await read(guest)).status, 404);
  await invite();
  await join();
  await host.del('/friends/' + guest.user.id);
  assert.equal((await read(guest)).status, 404);
});

test('Текст приватний, зміна зі старою версією відхиляється, видалення не відновлює стару копію', async () => {
  const path = '/audio/' + a + '/lyrics';
  const text = '[00:10.500]Рядок';
  assert.equal((await server.anon.get(path)).status, 401);
  assert.equal((await host.put(path, { rev: '', text: 'Без мітки' })).status, 400);
  const { rev } = (await host.put(path, { rev: '', text })).body;
  assert.ok(rev);
  assert.deepEqual((await second.get(path)).body, { text, rev });
  assert.equal((await guest.get(path, { user_id: host.user.id })).body.text, '');
  assert.equal((await second.put(path, { rev: '', text })).status, 409);
  assert.equal((await second.put(path, { rev, text: '' })).status, 200);
  assert.equal((await host.put(path, { rev, text })).status, 409);
  assert.equal((await host.get(path)).body.text, '');
});

test('Позиція належить профілю та останньому запуску, очищення історії прибирає продовження', async () => {
  const path = '/audio/resume';
  const first = { id: a, playback: 'first-device', seq: 0, position: 12, duration: 60 };
  assert.equal((await host.put(path, { ...first, position: 70 })).status, 400);
  const { rev } = (await host.put(path, first)).body;
  assert.equal((await second.get(path)).body.item.position, 12);
  assert.equal((await guest.get(path)).body.item, null);
  assert.equal((await host.put(path, { ...first, seq: 2, position: 18 })).status, 200);
  assert.equal((await host.put(path, { ...first, seq: 1 })).status, 409);
  assert.equal((await second.put(path, { ...first, id: b, playback: 'second-device' })).status, 200);
  assert.equal((await host.put(path, { ...first, seq: 3 })).status, 409);
  assert.equal((await host.del(path, { rev })).status, 409);
  assert.equal((await host.get(path)).body.item.track.id, b);
  await host.del('/audio/history');
  assert.equal((await second.get(path)).body.item, null);
});

test('Черга з повторами зберігає точний індекс, режими й пропускає недоступні треки', async () => {
  const path = '/audio/resume';
  const run = { id: b, playback: 'queue-test', seq: 0, position: 18, duration: 60 };
  const queue = { ids: [b, a, b], index: 2, repeat: true, shuffle: false };
  for (const index of [-1, 1, 4, '2']) {
    assert.equal((await host.put(path, { ...run, queue: { ...queue, index } })).status, 400);
  }
  assert.equal((await host.put(path, { ...run, queue })).status, 200);
  await host.put(path, { ...run, seq: 1, position: 25 });
  const item = (await second.get(path)).body.item;
  assert.equal(item.position, 25);
  assert.equal(item.queue.index, 2);
  assert.equal(item.queue.repeat, true);
  assert.deepEqual(item.queue.items.map((t) => t.id), [b, a, b]);
  const { q } = await import('../src/db.js');
  q.run("UPDATE audios SET status = 'fetch' WHERE id = ?", a);
  try {
    const partial = (await second.get(path)).body.item.queue;
    assert.deepEqual(partial.items.map((t) => t.id), [b, b]);
    assert.equal(partial.index, 1);
    assert.equal(partial.total, 3);
  } finally {
    q.run("UPDATE audios SET status = 'ready' WHERE id = ?", a);
  }
  assert.equal((await guest.get(path)).body.item, null);
});

test('Лист із колекціями може випередити трек, давній лист не відновлює видалене', async () => {
  const { events } = await import('../src/p2p/store.js');
  const { q } = await import('../src/db.js');
  const uid = other.user.id;
  const ref = 'a'.repeat(43) + ':123';
  const rev = Date.now() + '-aaaaaaaa-1111-4444-8888-000000000001';
  const items = [{ key: ref, rev, deleted: false }, { key: 'a'.repeat(24), rev, deleted: false, title: 'Ранок', refs: [ref] }];
  const send = (items) => events.emit('own_collections', { userId: uid, items });
  send(items);
  const { id } = (await other.get('/audio/playlists')).body.items[0];
  const read = async () => (await other.get('/audio/library', { view: 'playlist', id })).body;
  assert.equal((await read()).list.missing, 1);
  q.run(`INSERT INTO audios(owner_id, artist, title, file, created_at, gid)
    SELECT owner_id, artist, title, file, created_at, ? FROM audios WHERE id = ?`, ref, b);
  assert.equal((await read()).items[0].favorite, true);
  send(items.map((it) => ({ ...it, rev: rev.slice(0, -1) + '2', deleted: true })));
  send(items);
  assert.deepEqual((await other.get('/audio/playlists')).body.items, []);
  assert.deepEqual((await other.get('/audio/library', { view: 'favorites' })).body.items, []);
});
