import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, form, file } from './helpers.js';
import { wav } from './fixtures.js';

let server, owner, guest, a, b, c;
async function add(artist, title, album, track_no) {
  const r = await owner.post('/audio', form({ audio: file('song.wav', wav(1), 'audio/wav'), artist, title, album, track_no }));
  assert.equal(r.status, 201);
  return r.body.id;
}
before(async () => {
  server = await startServer({ P2P: '0' });
  owner = await server.register('olena');
  guest = await server.register('taras');
  a = await add('Гурт', 'Вечір', 'Доба', 2);
  b = await add('ГУРТ', 'Ранок', 'доба', 1);
  c = await add('Дует', 'Пісня', 'Доба', 1);
});
after(() => server.close());
const read = async (user, view, args = {}) => {
  const result = await user.get('/audio/library', { view, ...args });
  assert.equal(result.status, 200);
  return result.body.items.map((i) => i.id);
};

test('альбоми розрізняються за виконавцем, треки відсортовані за номером', async () => {
  const groups = (await owner.get('/audio/groups', { by: 'albums' })).body.items;
  assert.deepEqual(groups.map((g) => g.count), [2, 1]);
  assert.deepEqual(await read(owner, 'album', { artist: 'гурт', album: 'дОба' }), [b, a]);
  assert.deepEqual(await read(owner, 'artist', { artist: 'Гурт', q: 'РАН' }), [b]);
  assert.deepEqual(await read(guest, 'artist', { user_id: owner.user.id, artist: 'Гурт' }), []);
  assert.equal((await guest.patch('/audio/' + c, { album: '' })).status, 403);
  await owner.patch('/audio/' + c, { album: '' });
  assert.deepEqual(await read(owner, 'album', { artist: 'Дует' }), [c]);
  assert.equal((await owner.get('/audio/search', { q: 'ДОБА' })).body.count, 2);
});

test('плейлист приватний, впорядкований, без дублікатів і не додає трек у відкриту музику', async () => {
  const path = '/audio/playlists';
  assert.equal((await guest.post(path, { title: ' ' })).status, 400);
  const { id } = (await guest.post(path, { title: 'Вечір', audio_id: a })).body;
  const url = path + '/' + id;
  assert.deepEqual((await owner.get(path)).body.items, []);
  assert.equal((await owner.get('/audio/library', { view: 'playlist', id })).status, 404);
  assert.equal((await owner.put(url + '/' + b, {})).status, 404);
  assert.equal((await owner.patch(url, { title: 'Х' })).status, 404);
  assert.equal((await owner.del(url)).status, 404);
  assert.equal((await guest.patch(url, { title: 'Ранок' })).body.title, 'Ранок');
  for (const track of [a, b, c]) await guest.put(url + '/' + track, {});
  assert.equal((await guest.get('/audio/search', { exclude_playlist: id })).body.count, 0);
  assert.equal((await owner.get('/audio/search', { exclude_playlist: id })).status, 404);
  assert.equal((await guest.get(path, { audio_id: b })).body.items[0].included, true);
  assert.deepEqual(await read(guest, 'playlist', { id }), [a, b, c]);
  await guest.patch(url + '/' + b, { direction: 'up' });
  assert.deepEqual(await read(guest, 'playlist', { id }), [b, a, c]);
  await guest.del(url + '/' + a);
  await guest.patch(url + '/' + b, { direction: 'down' });
  assert.deepEqual(await read(guest, 'playlist', { id, offset: 1 }), [b]);
  assert.equal((await guest.get('/audio')).body.count, 0);
  await guest.del(url);
  assert.equal((await guest.get('/audio/library', { view: 'playlist', id })).status, 404);
});

test('улюблені та історія окремі для кожного профілю, повторне прослуховування оновлює порядок', async () => {
  const fav = '/audio/' + a + '/favorite';
  await guest.put(fav, { favorite: true });
  assert.deepEqual(await read(guest, 'favorites'), [a]);
  assert.deepEqual(await read(owner, 'favorites', { user_id: guest.user.id }), []);
  assert.equal((await guest.get('/audio/search', { q: 'Вечір' })).body.items[0].favorite, true);
  assert.equal((await owner.get('/audio/search', { q: 'Вечір' })).body.items[0].favorite, false);
  for (const id of [a, b, a]) await guest.put('/audio/' + id + '/played', {});
  assert.deepEqual(await read(guest, 'history'), [a, b]);
  await owner.del('/audio/history');
  assert.deepEqual(await read(owner, 'history'), []);
  await guest.del('/audio/history/' + b);
  assert.deepEqual(await read(guest, 'history'), [a]);
  await guest.del('/audio/history');
  assert.deepEqual(await read(guest, 'history'), []);
  await guest.put(fav, { favorite: false });
  assert.deepEqual(await read(guest, 'favorites'), []);
  await guest.put(fav, { favorite: true });
  await owner.del('/audio/' + a);
  assert.deepEqual(await read(guest, 'favorites'), []);
});
