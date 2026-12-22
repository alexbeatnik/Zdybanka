// Дрібниці, які легко зламати ненароком: межі видимості, слід від видаленого й пошук зі спецсимволами.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { startServer, form, file } from './helpers.js';
import { png, wav } from './fixtures.js';

let srv;
let q;
let olena;
let taras;
let remote; // друг Олени з іншого пристрою; Тарас його не знає
before(async () => {
  srv = await startServer({ P2P: '0' });
  ({ q } = await import('../src/db.js'));
  olena = await srv.register('olena', 'Олена', 'Коваль');
  taras = await srv.register('taras', 'Тарас', 'Шевчук');
  remote = (await srv.register('ivan', 'Іван', 'Сірко')).user.id;
  q.run('UPDATE users SET is_remote = 1 WHERE id = ?', remote);
  q.run('INSERT INTO friends(user_id, friend_id, created_at) VALUES (?, ?, 0), (?, ?, 0)', olena.user.id, remote, remote, olena.user.id);
});
after(() => srv.close());

const remoteAudio = (title) => q.run("INSERT INTO audios(owner_id, title, file, status, created_at) VALUES (?, ?, ?, 'ready', 0)", remote, title, `p2p/${title}`).id;

test('відповідь неіснуючій людині: коментар збережено один раз, помилки сервера немає', async () => {
  const post = (await olena.post('/wall', form({ text: 'Хто йде?' }))).body;
  const r = await taras.post('/comments', { type: 'post', id: post.id, text: 'Я', reply_to_user: 999999 });
  assert.equal(r.status, 201);
  assert.equal((await olena.get(`/comments?type=post&id=${post.id}`)).body.items.length, 1);
});

test('вподобання видаленого коментаря не дістається новому з тим самим id', async () => {
  const post = (await olena.post('/wall', form({ text: 'Допис' }))).body;
  const add = async (text) => (await olena.post('/comments', { type: 'post', id: post.id, text })).body.id;
  const likes = (id) => q.val("SELECT COUNT(*) FROM likes WHERE target_type = 'comment' AND target_id = ?", id);
  const first = await add('перший');
  assert.equal((await taras.post('/likes', { type: 'comment', id: first })).status, 200);
  assert.equal(likes(first), 1);
  await olena.del(`/comments/${first}`);
  assert.equal(likes(first), 0, 'видалили сам коментар');

  const second = await add('другий');
  await taras.post('/likes', { type: 'comment', id: second });
  assert.equal((await olena.del(`/posts/${post.id}`)).status, 200);
  assert.equal(likes(second), 0, 'видалили весь допис');
});

test('трек друга іншої людини пристрою: ні в історію, ні в спільне прослуховування', async () => {
  const id = remoteAudio('Чужий');
  assert.equal((await olena.put(`/audio/${id}/played`, {})).status, 200);
  assert.equal((await taras.put(`/audio/${id}/played`, {})).status, 404);
  assert.equal((await taras.get('/audio/library', { view: 'history' })).body.items.length, 0);

  assert.equal((await taras.post('/listening', { audio_id: id })).status, 400);
  const own = (await taras.post('/audio', form({ title: 'Свій', duration: 60, audio: file('a.wav', wav(1), 'audio/wav') }))).body.id;
  const room = await taras.post('/listening', { audio_id: own });
  assert.equal(room.status, 201);
  assert.equal((await taras.post(`/listening/${room.body.id}/add`, { audio_id: id })).status, 400);
  await taras.post(`/listening/${room.body.id}/leave`);
});

test('пошук: «%» і «_» — звичайні символи, а не «будь-що»', async () => {
  await olena.post('/audio', form({ title: '100% літо', duration: 60, audio: file('b.wav', wav(1), 'audio/wav') }));
  const count = async (who, url, text) => (await who.get(url, { q: text })).body.count;
  assert.equal(await count(olena, '/users', '%'), 0);
  assert.equal(await count(olena, '/users', '_'), 0);
  assert.equal(await count(olena, '/users', 'коваль'), 1);
  assert.equal(await count(olena, '/audio/search', '100%'), 1);
  assert.equal(await count(olena, '/audio/search', '1_0'), 0);
  assert.equal((await olena.get('/audio', { q: '_' })).body.matched, 0);

  const video = q.run("INSERT INTO videos(owner_id, title, file, status, created_at) VALUES (?, 'Відпустка', 'videos/x.mp4', 'ready', 0)", olena.user.id).id;
  q.run("INSERT INTO video_episodes(video_id, series, season, episode) VALUES (?, 'Море', 1, 1)", video);
  assert.equal(await count(olena, '/videos', '%'), 0);
  assert.equal(await count(olena, '/videos', 'ВІДПУСТ'), 1);
  assert.equal(await count(olena, '/videos/series', '_'), 0);
  assert.equal(await count(olena, '/videos/series', 'мор'), 1);
  assert.equal(await count(olena, '/videos/series', ''), 1);
});

test('сповіщення про відео без назви й без завантаженого кадру: назва мовою людини, а не бита картинка', async () => {
  const id = q.run("INSERT INTO videos(owner_id, title, file, thumb, status, created_at) VALUES (?, 'Без назви', 'p2p/v.mp4', 'p2p/none.jpg', 'fetch', 0)", olena.user.id).id; // i18n-skip
  await taras.post('/comments', { type: 'video', id, text: 'Гарно' });
  const res = await fetch(`${srv.base}/api/notifications`, { headers: { authorization: `Bearer ${olena.token}`, 'accept-language': 'en' } });
  const item = (await res.json()).items.find((n) => n.object_type === 'video');
  assert.deepEqual(item.object, { text: 'Untitled', image: null });
});

test('статистика адміністратора не падає, коли файл зникає під час підрахунку', async (t) => {
  const uploads = path.join(srv.dataDir, 'uploads');
  fs.symlinkSync(path.join(uploads, 'нема-такого'), path.join(uploads, 'зник'));
  t.after(() => fs.rmSync(path.join(uploads, 'зник')));
  const r = await olena.get('/admin/stats');
  assert.equal(r.status, 200);
  assert.ok(r.body.files > 0);
});

test('головним фото профілю можна зробити лише своє', async () => {
  const photo = (await olena.post('/me/avatar', form({ photo: file('a.png', png(8, 8), 'image/png') }))).body.photo_id;
  await olena.del('/me/avatar');
  assert.equal((await taras.post(`/photos/${photo}/avatar`)).status, 403);
  assert.ok((await olena.post(`/photos/${photo}/avatar`)).body.user.avatar);
});
