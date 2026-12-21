import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer, form, file } from './helpers.js';
import { png } from './fixtures.js';

let server, owner, friend, guest;
before(async () => {
  server = await startServer({ P2P: '0' });
  owner = await server.register('olena', 'Олена');
  friend = await server.register('taras', 'Тарас');
  guest = await server.register('ivan', 'Іван');
  await owner.post('/friends/' + friend.user.id);
  await friend.post('/friends/' + owner.user.id);
});
after(() => server.close());

async function add(title, user = owner) {
  const r = await user.post('/videos', form({ title, duration: 100, video: file('clip.mp4', Buffer.alloc(64), 'video/mp4') }));
  assert.equal(r.status, 201);
  return r.body.id;
}

test('серіали за автором, сезони, порядок серій, наступна серія та права на постер', async () => {
  const last = await add('Місто S02E01');
  const first = await add('Місто S01E02');
  const before = await add('Початок');
  await add('Місто S01E01', friend);
  const path = '/videos/' + before;
  const info = { series: 'Місто', season: 1, episode: 1 };
  assert.equal((await friend.patch(path, info)).status, 403);
  assert.equal((await owner.patch(path, { ...info, season: 0 })).status, 400);
  assert.equal((await owner.patch(path, info)).status, 200);
  const groups = (await friend.get('/videos/series', { q: 'міс' })).body;
  assert.equal(groups.count, 2);
  const series = (await guest.get('/videos', { series: 'Місто', user_id: owner.user.id, season: 1 })).body;
  assert.deepEqual(series.seasons, [1, 2]);
  assert.deepEqual(series.items.map((v) => v.id), [before, first]);
  assert.equal((await guest.get('/videos/' + first)).body.next.id, last);
  assert.equal((await guest.get('/videos/' + last)).body.next, null);
  const poster = () => form({ thumb: file('cover.png', png(32, 18), 'image/png') });
  assert.equal((await guest.post(path + '/thumb', poster())).status, 403);
  assert.equal((await owner.post(path + '/thumb', poster())).status, 200);
  assert.match((await friend.get(path)).body.thumb, /^\/media\/thumbs\//);
  const posters = (await guest.get('/videos/series')).body.items;
  assert.equal(posters.find((s) => s.owner_id === owner.user.id).thumb, (await guest.get(path)).body.thumb);
  assert.equal(posters.find((s) => s.owner_id === friend.user.id).thumb, null);
  await owner.patch(path, { series: '' });
  assert.equal((await guest.get(path)).body.series, '');
});

test('«Продовжити дивитися» в серіалі: недодивлена серія або перша не переглянута після останньої', async () => {
  const { q } = await import('../src/db.js');
  const [one, two, three] = [await add('Ліс S01E01'), await add('Ліс S01E02'), await add('Ліс S02E01')];
  q.run("UPDATE videos SET status = 'ready' WHERE id IN (?, ?, ?)", one, two, three);
  const go = async (user = friend) => (await user.get('/videos', { series: 'Ліс', user_id: owner.user.id })).body.resume;
  const watch = (id, position) => friend.put(`/videos/${id}/watch`, { position, duration: 100 });
  assert.equal(await go(), null);
  await watch(one, 45);
  assert.deepEqual([(await go()).id, (await go()).watch.position], [one, 45]);
  assert.equal(await go(guest), null, 'історія своя в кожного');
  await watch(two, 100);
  await watch(one, 100);
  assert.equal((await go()).id, three, 'другу серію вже переглянуто');
  await watch(three, 97);
  assert.equal(await go(), null, 'серіал додивилися');
  for (const id of [one, two, three]) await owner.del('/videos/' + id);
});

test('приватні список та історія зберігаються окремо і синхронізуються між входами', async () => {
  const id = await add('Мандрівка');
  const path = '/videos/' + id;
  assert.equal((await server.anon.put(path + '/later', { later: true })).status, 401);
  await friend.put(path + '/later', { later: true });
  await friend.put(path + '/watch', { position: 45, duration: 100 });
  assert.equal((await friend.put(path + '/watch', { position: 110, duration: 100 })).status, 400);
  const another = await server.login('taras');
  const listing = async (u, list, filter) => (await u.get('/videos', { list, filter })).body;
  assert.equal((await listing(another, 'later', 'continue')).items[0].watch.position, 45);
  assert.equal((await listing(another, 'history')).count, 1);
  assert.equal((await listing(owner, 'history')).count, 0);
  assert.equal((await listing(guest, 'later')).count, 0);
  assert.equal((await owner.get(path)).body.watch, null);
  await another.put(path + '/watch', { position: 96, duration: 100 });
  assert.equal((await listing(friend, 'history', 'done')).count, 1);
  // позначка «переглянуто» тримається 30 днів: досмотрене місяць тому — без неї й поза «Переглянутими», але в «Історії»
  assert.equal((await friend.get(path)).body.watch.seen, true);
  const { q } = await import('../src/db.js');
  q.run('UPDATE video_viewer SET watched_at = watched_at - 31 * 86400e3 WHERE video_id = ?', id);
  const aged = (await friend.get(path)).body.watch;
  assert.deepEqual([aged.done, aged.seen], [true, false]);
  assert.equal((await listing(friend, 'history', 'done')).count, 0);
  assert.equal((await listing(friend, 'history')).count, 1);
  q.run('UPDATE video_viewer SET watched_at = watched_at - 1 * 86400e3 WHERE video_id = ?', id); // ще давніше — так само
  assert.equal((await listing(friend, 'history', 'done')).count, 0);
  await friend.del(path + '/watch');
  assert.equal((await listing(another, 'history')).count, 0);
  assert.equal((await listing(another, 'later')).count, 1);
  await owner.del(path);
  assert.equal((await listing(another, 'later')).count, 0);
});

test('продовження перегляду пропускає недоступні відео до обмеження результатів', async () => {
  const { q } = await import('../src/db.js');
  const ready = await add('Маршрут');
  const remote = await add('На іншому пристрої');
  const start = await add('На початку');
  const end = await add('Титри');
  for (const [id, position] of [[ready, 37], [remote, 20], [start, 0], [end, 95]]) {
    assert.equal((await guest.put('/videos/' + id + '/watch', { position, duration: 100 })).status, 200);
  }
  q.run("UPDATE videos SET status = 'fetch' WHERE id = ?", remote);
  const resume = async (user) => (await user.get('/videos', { list: 'history', filter: 'resume', limit: 1 })).body;
  const result = await resume(guest);
  assert.equal(result.count, 1);
  assert.equal(result.items[0].id, ready);
  assert.equal(result.items[0].watch.position, 37);
  assert.equal((await resume(owner)).count, 0);
  assert.equal((await guest.get('/videos', { list: 'history' })).body.count, 4);
});

test('спільне відео за запрошенням, швидкість, синхронна пауза та окремі музичні сеанси', async () => {
  const id = await add('Вихідні');
  const body = { video_id: id, members: [friend.user.id] };
  const start = await owner.post('/watching', body);
  assert.equal(start.status, 201);
  const path = '/watching/' + start.body.id;
  assert.equal((await guest.post(path + '/join')).status, 404);
  assert.equal((await friend.get(path)).status, 404);
  assert.equal((await friend.get('/listening')).body.items.length, 0);
  assert.equal((await friend.get('/watching')).body.items[0].video.id, id);
  assert.equal((await friend.post(path + '/join')).body.members.length, 2);
  assert.equal((await owner.get('/listening/' + start.body.id)).status, 404);
  const state = { position: 5, playing: true, rate: 1.5 };
  assert.equal((await friend.post(path + '/control', state)).status, 403);
  assert.equal((await owner.post(path + '/control', { ...state, rate: -1 })).status, 400);
  await owner.post(path + '/control', state);
  const playing = (await friend.get(path)).body;
  assert.equal(playing.rate, 1.5);
  assert.ok(playing.position >= 5 && playing.playing);
  await owner.post(path + '/control', { position: 23, playing: false });
  assert.equal((await friend.get(path)).body.position, 23);
  await owner.post(path + '/leave');
  assert.equal((await friend.get(path)).status, 404);
});
