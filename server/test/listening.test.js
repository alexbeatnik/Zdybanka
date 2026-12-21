import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, form, file, waitFor } from './helpers.js';
import { wav } from './fixtures.js';

let srv, host, guest, other;
const tracks = [];
before(async () => {
  srv = await startServer({ P2P: '0' });
  host = await srv.register('olena', 'Олена');
  guest = await srv.register('taras', 'Тарас');
  other = await srv.register('lilia', 'Лілія');
  await host.post('/friends/' + guest.user.id);
  await guest.post('/friends/' + host.user.id);
  for (const title of ['Літо', 'Зима', 'Весна']) {
    const res = await host.post('/audio', form({ title, duration: 60, audio: file('test.wav', wav(1), 'audio/wav') }));
    assert.equal(res.status, 201);
    tracks.push(res.body.id);
  }
});
after(() => srv.close());

test('сеанс доступний лише запрошеним друзям, запрошення можна відхилити', async () => {
  assert.equal((await srv.anon.get('/listening')).status, 401);
  assert.equal((await host.post('/listening', { members: [guest.user.id, other.user.id] })).status, 403);
  assert.deepEqual((await guest.get('/listening')).body.items, []);
  const start = await host.post('/listening', { members: [guest.user.id] });
  assert.equal(start.status, 201);
  const path = '/listening/' + start.body.id;
  assert.equal((await host.post('/listening')).status, 409);
  assert.equal((await guest.get('/listening')).body.items[0].host, 'Олена');
  assert.equal((await guest.get(path)).status, 404);
  assert.equal((await other.post(path + '/join')).status, 404);
  assert.equal((await guest.post(path + '/leave')).status, 200);
  assert.equal((await guest.post(path + '/join')).status, 404);
  await host.post(path + '/invite', { members: [guest.user.id] });
  assert.equal((await guest.post(path + '/join')).body.members.length, 2);
  assert.equal((await guest.post(path + '/invite', { members: [other.user.id] })).status, 403);
  assert.equal((await guest.post(path + '/add', { audio_id: 'l1:track' })).status, 400);
  await host.post(path + '/leave');
  assert.equal((await guest.get(path)).status, 404);
});

test('черга, стабільний порядок за голосами, захист від повторного пропуску й керування гостем', async () => {
  const start = (await host.post('/listening', { members: [guest.user.id], audio_id: tracks[0] })).body;
  const path = '/listening/' + start.id;
  const { key } = start.current;
  const control = (action, position) => host.post(path + '/control', { key, action, position });
  await guest.post(path + '/join');
  assert.equal((await guest.post(path + '/control', { key, action: 'pause' })).status, 403);
  assert.equal((await control('pause')).body.playing, false);
  assert.equal((await control('seek', -1)).status, 400);
  await control('seek', 12);
  const paused = (await guest.get(path)).body;
  assert.equal(paused.position, 12);
  assert.deepEqual((await guest.get(path, { rev: paused.rev })).body, { unchanged: true, rev: paused.rev, position: 12 });
  await host.post(path + '/add', { audio_id: tracks[1] });
  const queue = (await guest.post(path + '/add', { audio_id: tracks[2] })).body.queue;
  assert.equal((await guest.post(path + '/add', { audio_id: tracks[2] })).status, 409);
  assert.equal((await guest.post(path + '/remove', { key: queue[0].key })).status, 403);
  const vote = (u, entry, voted) => u.post(path + '/vote', { key: entry.key, voted });
  await vote(guest, queue[1], true);
  const top = (await vote(guest, queue[1], true)).body.queue[0];
  assert.equal(top.votes, 1);
  assert.equal(top.audio.id, tracks[2]);
  assert.equal((await vote(host, queue[0], true)).body.queue[0].audio.id, tracks[1]);
  await vote(host, queue[0], false);
  assert.equal((await control('next')).body.current.audio.id, tracks[2]);
  assert.equal((await control('next')).status, 409);
  assert.equal((await guest.get(path)).body.current.audio.id, tracks[2]);
  await vote(guest, queue[0], true);
  await guest.post(path + '/leave');
  assert.equal((await guest.get(path)).status, 404);
  assert.equal((await host.get(path)).body.queue[0].votes, 0);
  assert.equal((await host.post(path + '/remove', { key: queue[0].key })).body.queue.length, 0);
  await host.post(path + '/leave');
});

test('спільний годинник, перехід до наступного треку та завершення черги', async () => {
  const room = (await host.post('/listening')).body;
  const path = '/listening/' + room.id;
  const current = (await host.post(path + '/add', { audio_id: tracks[0] })).body.current;
  await host.post(path + '/add', { audio_id: tracks[1] });
  await host.post(path + '/control', { key: current.key, action: 'seek', position: 59.85 });
  const next = await waitFor(async () => {
    const state = (await host.get(path)).body;
    return state.current?.audio.id === tracks[1] && state.position > 0 && state;
  });
  const end = (await host.post(path + '/control', { key: next.current.key, action: 'next' })).body;
  assert.equal(end.current, null);
  assert.equal(end.playing, false);
  await host.post(path + '/leave');
});
