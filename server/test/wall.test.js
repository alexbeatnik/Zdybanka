import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { startServer, form, file, gone } from './helpers.js';
import { png } from './fixtures.js';

let srv;
let admin;
let olena;
let taras;
let stranger;
before(async () => {
  srv = await startServer();
  admin = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
  taras = await srv.register('taras', 'Тарас', 'Шевчук');
  stranger = await srv.register('ivan', 'Іван', 'Сірко');
  await olena.post(`/friends/${taras.user.id}`);
  await taras.post(`/friends/${olena.user.id}`);
});
after(() => srv.close());

const post = (who, fields) => who.post('/wall', form(fields));

test('допис на своїй стіні: текст зберігається як є', async () => {
  const text = 'Привіт, сусіди! <b>не тег</b>\nДругий рядок 🌻';
  const r = await post(olena, { text });
  assert.equal(r.status, 201);
  assert.equal(r.body.text, text);
  assert.equal(r.body.author.id, olena.user.id);
  assert.equal(r.body.can_delete, true);
  const wall = await taras.get(`/wall?owner_type=user&owner_id=${olena.user.id}`);
  assert.equal(wall.body.count, 1);
  assert.equal(wall.body.items[0].text, text);
});

test('порожній допис не приймається', async () => {
  const r = await post(olena, { text: '   ' });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Запис порожній');
});

test('допис з фото: фото потрапляє в альбом стіни й віддається сервером', async () => {
  const r = await post(olena, { text: 'Захід сонця', photo: file('sun.png', png(120, 80), 'image/png'), width: 120, height: 80 });
  assert.equal(r.status, 201);
  assert.ok(r.body.photo, 'у дописі є фото');
  assert.equal((await fetch(srv.base + r.body.photo.url)).status, 200);
  const albums = await olena.get(`/users/${olena.user.id}/albums`);
  assert.ok(albums.body.items.some((a) => a.count >= 1), 'фото є в альбомі');
});

test('чужий допис на моїй стіні: сповіщення власнику стіни', async () => {
  const r = await post(taras, { text: 'Олено, з днем народження!', owner_type: 'user', owner_id: olena.user.id });
  assert.equal(r.status, 201);
  const n = await olena.get('/notifications');
  assert.ok(n.body.items.some((x) => x.type === 'wall_post' && x.object_id === r.body.id));
});

test('стрічка: дописи друзів є, чужих людей — немає', async () => {
  await post(stranger, { text: 'Допис незнайомця' });
  const feed = await taras.get('/feed');
  const texts = feed.body.items.map((p) => p.text);
  assert.ok(texts.includes('Захід сонця'));
  assert.ok(!texts.includes('Допис незнайомця'));
});

test('стрічка фільтрує до пагінації, враховує медіа в репостах і зберігає межі видимості', async () => {
  const photo = () => file('lake.png', png(72, 48), 'image/png');
  const original = (await post(olena, { photo: photo() })).body;
  const shared = (await taras.post('/posts/' + original.id + '/repost', { text: 'Озеро' })).body;
  const mine = (await post(taras, { text: 'Лише текст' })).body;
  const other = (await post(stranger, { photo: photo() })).body;
  const ids = async (filter, offset = 0, limit = 50) =>
    (await taras.get('/feed', { filter, offset, limit })).body.items.map((p) => p.id);
  assert.deepEqual(await ids('friends', 0, 1), [original.id]);
  assert.deepEqual(await ids('mine', 0, 2), [mine.id, shared.id]);
  assert.deepEqual(await ids('media', 0, 1), [shared.id]);
  assert.deepEqual(await ids('media', 1, 1), [original.id]);
  for (const filter of ['friends', 'mine', 'media', 'all']) assert.ok(!(await ids(filter)).includes(other.id));
});

test('вподобайка вмикається й вимикається, сповіщення — одне', async () => {
  const p = (await post(olena, { text: 'Вподобайте мене' })).body;
  const on = await taras.post('/likes', { type: 'post', id: p.id });
  assert.deepEqual(on.body, { liked: true, likes: 1 });
  const off = await taras.post('/likes', { type: 'post', id: p.id });
  assert.deepEqual(off.body, { liked: false, likes: 0 });
  await taras.post('/likes', { type: 'post', id: p.id });
  const n = await olena.get('/notifications');
  assert.equal(n.body.items.filter((x) => x.type === 'like' && x.object_id === p.id).length, 1);
  const who = await olena.get(`/likes?type=post&id=${p.id}`);
  assert.deepEqual(who.body.items.map((u) => u.id), [taras.user.id]);
  assert.equal((await taras.post('/likes', { type: 'post', id: 999999 })).status, 404);
  assert.equal((await taras.post('/likes', { type: 'banana', id: p.id })).status, 400);
});

test('коментарі: додати, побачити в дописі, видалити може автор і власник', async () => {
  const p = (await post(olena, { text: 'Обговорімо' })).body;
  const c1 = await taras.post('/comments', { type: 'post', id: p.id, text: 'Я за!' });
  assert.equal(c1.status, 201);
  const c2 = await stranger.post('/comments', { type: 'post', id: p.id, text: 'А я проти' });
  assert.equal((await taras.post('/comments', { type: 'post', id: p.id, text: '  ' })).status, 400);
  const full = await olena.get(`/posts/${p.id}`);
  assert.deepEqual(full.body.comments.map((c) => c.text), ['Я за!', 'А я проти']);
  assert.equal((await taras.del(`/comments/${c2.body.id}`)).status, 403, 'чужий коментар не видалити');
  assert.equal((await olena.del(`/comments/${c2.body.id}`)).status, 200, 'власниця допису може');
  assert.equal((await taras.del(`/comments/${c1.body.id}`)).status, 200, 'автор може');
  assert.equal((await olena.get(`/comments?type=post&id=${p.id}`)).body.items.length, 0);
});

test('відповідь на коментар сповіщає того, кому відповідають', async () => {
  const p = (await post(olena, { text: 'Хто йде на суботник?' })).body;
  await stranger.post('/comments', { type: 'post', id: p.id, text: 'Я' });
  await taras.post('/comments', { type: 'post', id: p.id, text: 'Іване, я теж', reply_to_user: stranger.user.id });
  const n = await stranger.get('/notifications');
  assert.ok(n.body.items.some((x) => x.type === 'reply'));
});

test('поширення: допис з’являється на моїй стіні, двічі — не можна', async () => {
  const p = (await post(olena, { text: 'Поширте, будь ласка' })).body;
  const r = await taras.post(`/posts/${p.id}/repost`, { text: 'Важливо!' });
  assert.equal(r.status, 201);
  assert.equal(r.body.repost.id, p.id);
  assert.equal((await taras.post(`/posts/${p.id}/repost`, {})).status, 409);
  // поширення поширення веде до оригіналу
  const again = await stranger.post(`/posts/${r.body.id}/repost`, {});
  assert.equal(again.status, 201);
  assert.equal(again.body.repost.id, r.body.id, 'поширення з власним текстом поширюється як є');
});

test('видалення допису: автор і власник стіни — так, інші — ні', async () => {
  const p = (await post(taras, { text: 'На стіні Олени', owner_type: 'user', owner_id: olena.user.id })).body;
  assert.equal((await stranger.del(`/posts/${p.id}`)).status, 403);
  assert.equal((await olena.del(`/posts/${p.id}`)).status, 200);
  assert.equal((await olena.get(`/posts/${p.id}`)).status, 404);
  const own = (await post(stranger, { text: 'Видалить адмін' })).body;
  assert.equal((await admin.del(`/posts/${own.id}`)).status, 200, 'адміністратор може все');
});

test('видалення допису з фото прибирає файл з диска', async () => {
  const p = (await post(olena, { text: 'Тимчасове фото', photo: file('t.png', png(40, 40), 'image/png') })).body;
  const disk = srv.mediaPath(p.photo.url);
  assert.ok(fs.existsSync(disk));
  await olena.del(`/posts/${p.id}`);
  assert.equal((await olena.get(`/photos/${p.photo.id}`)).status, 404);
  assert.ok(await gone(disk), 'файл видалено');
});

test('стіна: пагінація offset/limit', async () => {
  for (let i = 0; i < 5; i++) await post(stranger, { text: `Пагінація ${i}` });
  const a = await stranger.get(`/wall?owner_id=${stranger.user.id}&limit=3`);
  const b = await stranger.get(`/wall?owner_id=${stranger.user.id}&limit=3&offset=3`);
  assert.equal(a.body.items.length, 3);
  assert.equal(a.body.items[0].text, 'Пагінація 4', 'нові спершу');
  const ids = new Set([...a.body.items, ...b.body.items].map((p) => p.id));
  assert.equal(ids.size, a.body.items.length + b.body.items.length, 'сторінки не перетинаються');
});

test('галерея зберігає порядок, закладки приватні, зміна реакції не додає голос', async () => {
  const fd = new FormData();
  for (const width of [40, 60, 80]) {
    fd.append('photo', new Blob([png(width, 40)], { type: 'image/png' }), width + '.png');
    fd.append('width', width);
    fd.append('height', 40);
  }
  const r = await olena.post('/wall', fd);
  assert.equal(r.status, 201);
  const { id, photo, photos } = r.body;
  assert.equal(photo.id, photos[0].id);
  assert.deepEqual(photos.map((p) => p.width), [40, 60, 80]);
  const url = '/posts/' + id;
  await taras.post(url + '/bookmark');
  await taras.post(url + '/bookmark');
  assert.deepEqual((await taras.get('/bookmarks')).body.items.map((p) => p.id), [id]);
  assert.equal((await olena.get(url)).body.bookmarked, false);
  assert.equal((await taras.get(url)).body.bookmarked, true);
  for (const reaction of ['😂', '🔥']) {
    const liked = await taras.post('/likes', { type: 'post', id, reaction });
    assert.equal(liked.body.likes, 1);
    assert.equal(liked.body.reaction, reaction);
  }
  assert.deepEqual((await olena.get(url)).body.reactions, [{ emoji: '🔥', count: 1 }]);
  assert.equal((await taras.post('/likes', { type: 'post', id, reaction: 'other' })).status, 400);
  await olena.del(url);
  assert.equal((await taras.get('/bookmarks')).body.items.length, 0);
  for (const p of photos) assert.equal((await olena.get('/photos/' + p.id)).status, 404);
});

test('пауза обміну медіа спільна, керує лише адміністратор', async () => {
  const uri = '/p2p/activity';
  assert.equal((await taras.patch(uri, { paused: true })).status, 403);
  assert.equal((await admin.patch(uri, { paused: 'true' })).status, 400);
  assert.equal((await admin.patch(uri, { paused: true })).body.paused, true);
  assert.equal((await olena.get(uri)).body.paused, true);
  assert.equal((await admin.patch(uri, { paused: false })).body.paused, false);
});

test('власник обирає обкладинку й закріплює один допис, видалення скидає обидва', async () => {
  const p = (await post(olena, { text: 'Анонс', photo: file('cover.png', png(80, 40), 'image/png') })).body;
  const next = (await post(olena, { text: 'Після анонсу' })).body;
  const wall = () => taras.get('/wall?owner_id=' + olena.user.id);
  const profile = () => taras.get('/users/' + olena.user.id);
  assert.equal((await taras.put('/me/cover', { photo_id: p.photo.id })).status, 400);
  assert.equal((await taras.put('/me/pin', { post_id: p.id })).status, 403);
  assert.equal((await olena.put('/me/cover', { photo_id: p.photo.id })).status, 200);
  assert.equal((await profile()).body.cover, p.photo.url);
  assert.equal((await olena.put('/me/pin', { post_id: p.id })).status, 200);
  const first = (await wall()).body.items[0];
  assert.equal(first.id, p.id);
  assert.equal(first.pinned, true);
  await olena.del('/posts/' + p.id);
  assert.equal((await profile()).body.cover, null);
  assert.equal((await wall()).body.items[0].id, next.id);
});

test('оформлення профілю доступне друзям, зберігається при зміні фото і перевіряється до запису', async () => {
  const uri = '/me/cover';
  const style = { backdrop: 'sea', frame: 'mint', position: 25 };
  const p = (await post(olena, { text: 'Море', photo: file('sea.png', png(80, 40), 'image/png') })).body;
  const view = async () => (await taras.get('/users/' + olena.user.id)).body;
  assert.equal((await olena.put(uri, { photo_id: p.photo.id, style })).status, 200);
  for (const invalid of [{ backdrop: 'url' }, { frame: 'constructor' }, { frame: ['mint'] },
    { position: -1 }, { position: 101 }, { position: '25' }]) {
    assert.equal((await olena.put(uri, { photo_id: null, style: { ...style, ...invalid } })).status, 400);
  }
  const profile = await view();
  assert.equal(profile.cover_id, p.photo.id);
  assert.deepEqual(profile.style, style);
  assert.equal((await olena.put(uri, { photo_id: null })).status, 200);
  const cleared = await view();
  assert.equal(cleared.cover, null);
  assert.deepEqual(cleared.style, { ...style, position: 50 });
});

test('приватні колекції, пошук і видалення без втрати закладок', async () => {
  const url = '/bookmark-collections';
  const a = (await post(olena, { text: 'Кава у Львові' })).body;
  const b = (await post(olena, { text: 'Гори' })).body;
  const save = '/posts/' + a.id + '/bookmark';
  await taras.post(save);
  await taras.post('/posts/' + b.id + '/bookmark');
  const folder = await taras.post(url, { title: 'Подорожі' });
  assert.equal(folder.status, 201);
  const { id } = folder.body;
  assert.equal((await taras.post(url, { title: ' подорожі ' })).status, 409);
  assert.equal((await taras.patch(save, { collection_id: id })).status, 200);
  await taras.post(save);
  assert.deepEqual((await taras.get(url)).body, { items: [{ id, title: 'Подорожі', count: 1 }], unfiled: 1 });
  assert.equal((await taras.get('/bookmarks?limit=1')).body.has_more, true);
  assert.equal((await taras.get('/bookmarks?collection=0')).body.items[0].id, b.id);
  assert.equal((await taras.get('/bookmarks?collection=' + id + '&q=ЛЬВОВІ')).body.items[0].id, a.id);
  assert.equal((await taras.get('/bookmarks?collection=' + id + '&q=Гори')).body.items.length, 0);
  await olena.post(save);
  assert.equal((await olena.get('/posts/' + a.id)).body.collection_id, null);
  assert.deepEqual((await olena.get(url)).body.items, []);
  assert.equal((await olena.patch(save, { collection_id: id })).status, 404);
  assert.equal((await olena.patch(url + '/' + id, { title: 'Інше' })).status, 404);
  assert.equal((await olena.del(url + '/' + id)).status, 404);
  assert.equal((await taras.patch(url + '/' + id, { title: 'Вихідні' })).body.title, 'Вихідні');
  assert.equal((await taras.del(url + '/' + id)).status, 200);
  assert.equal((await taras.get(url)).body.unfiled, 2);
  assert.equal((await taras.get('/bookmarks?collection=0')).body.items.length, 2);
});
