import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { WebSocket } from 'ws';
import { startServer, form, file, waitFor, gone } from './helpers.js';
import { png, wav } from './fixtures.js';

let srv;
let olena;
let taras;
let ivan;
before(async () => {
  srv = await startServer();
  await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
  taras = await srv.register('taras', 'Тарас', 'Шевчук');
  ivan = await srv.register('ivan', 'Іван', 'Сірко');
});
after(() => srv.close());

const send = (from, to, body) => from.post(`/messages/${to.user.id}`, body);

test('текстове повідомлення: у відправника out, в отримувача непрочитане', async () => {
  const r = await send(olena, taras, { text: 'Привіт, Тарасе!' });
  assert.equal(r.status, 201);
  assert.equal(r.body.out, true);
  assert.equal(r.body.is_read, false);
  assert.equal((await taras.get('/counters')).body.messages, 1);
  const dialogs = await taras.get('/dialogs');
  assert.equal(dialogs.body.items[0].peer.id, olena.user.id);
  assert.equal(dialogs.body.items[0].unread, 1);
  assert.equal(dialogs.body.items[0].last_message.text, 'Привіт, Тарасе!');
  assert.equal(dialogs.body.items[0].last_message.out, false);
});

test('відкрити розмову — прочитано; mark_read=0 не позначає', async () => {
  await send(olena, taras, { text: 'Ще одне' });
  const peek = await taras.get(`/messages/${olena.user.id}?mark_read=0`);
  assert.equal(peek.body.items.length, 2);
  assert.equal((await taras.get('/counters')).body.messages, 2);
  await taras.get(`/messages/${olena.user.id}`);
  assert.equal((await taras.get('/counters')).body.messages, 0);
  const mine = await olena.get(`/messages/${taras.user.id}`);
  assert.ok(mine.body.items.every((m) => m.is_read), 'Олена бачить, що прочитано');
});

test('відкладене прочитання не зачіпає повідомлення, які надійшли пізніше', async () => {
  const path = `/messages/${olena.user.id}/read`;
  const first = (await send(olena, taras, { text: 'Відкрите' })).body;
  await send(olena, taras, { text: 'Нове' });
  assert.equal((await taras.post(path, { through: 0 })).status, 400);
  assert.equal((await taras.post(path, { through: first.id })).body.marked, 1);
  assert.equal((await taras.get('/counters')).body.messages, 1);
  const history = await olena.get(`/messages/${taras.user.id}?mark_read=0`);
  assert.deepEqual(history.body.items.slice(-2).map((m) => m.is_read), [true, false]);
  assert.equal((await taras.post(path)).body.marked, 1);
});

test('порожнє повідомлення, неіснуючий отримувач, неіснуюче відео', async () => {
  assert.equal((await send(olena, taras, { text: '   ' })).status, 400);
  assert.equal((await olena.post('/messages/99999', { text: 'x' })).status, 404);
  assert.equal((await send(olena, taras, { video_id: 99999 })).status, 404);
});

test('історія підвантажується частинами через before_id', async () => {
  for (let i = 0; i < 7; i++) await send(ivan, olena, { text: `№${i}` });
  const first = await olena.get(`/messages/${ivan.user.id}?limit=4`);
  assert.equal(first.body.has_more, true);
  assert.deepEqual(first.body.items.map((m) => m.text), ['№3', '№4', '№5', '№6'], 'старі зверху');
  const older = await olena.get(`/messages/${ivan.user.id}?limit=4&before_id=${first.body.items[0].id}`);
  assert.equal(older.body.has_more, false);
  assert.deepEqual(older.body.items.map((m) => m.text), ['№0', '№1', '№2']);
});

test('фото в повідомленні', async () => {
  const r = await send(olena, taras, form({ text: 'Глянь', photo: file('pic.png', png(60, 40), 'image/png') }));
  assert.equal(r.status, 201);
  assert.match(r.body.photo, /^\/media\/messages\//);
  assert.equal((await fetch(srv.base + r.body.photo)).status, 200);
});

test('аудіо з пристрою: назва з файлу, кирилиця не ламається', async () => {
  const r = await send(olena, taras, form({ audio: file('Тестова мелодія.wav', wav(1), 'audio/wav'), duration: 1 }));
  assert.equal(r.status, 201);
  assert.equal(r.body.media.kind, 'audio');
  assert.equal(r.body.media.name, 'Тестова мелодія');
  assert.equal(r.body.media.status, 'ready', 'без стиснення файл одразу готовий');
  assert.equal((await fetch(srv.base + r.body.media.url)).status, 200);
});

test('без стиснення AVI не приймається — з поясненням, що робити', async () => {
  const r = await olena.post('/videos', form({ video: file('Старе.avi', Buffer.alloc(64), 'video/x-msvideo') }));
  assert.equal(r.status, 400);
  assert.match(r.body.error, /AVI браузери не відтворюють/);
  const m = await send(olena, taras, form({ video: file('Старе.avi', Buffer.alloc(64), 'video/x-msvideo') }));
  assert.equal(m.status, 400);
});

test('одне повідомлення — один файл, відхилені файли не лишаються на диску', async () => {
  const count = () => fs.readdirSync(`${srv.dataDir}/uploads/messages`).length;
  const before = count();
  const r = await send(olena, taras, form({
    photo: file('a.png', png(10, 10), 'image/png'),
    audio: file('b.wav', wav(1), 'audio/wav'),
  }));
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'Одне повідомлення — один файл');
  await waitFor(() => count() === before, { timeout: 3000 }).catch(() => {});
  assert.equal(count(), before);
});

test('поділитися своїм треком у повідомленні', async () => {
  const a = await olena.post('/audio', form({ audio: file('song.wav', wav(1), 'audio/wav'), artist: 'Гурт', title: 'Пісня', duration: 1 }));
  assert.equal(a.status, 201);
  const r = await send(olena, taras, { audio_id: a.body.id });
  assert.equal(r.status, 201);
  assert.equal(r.body.audio.title, 'Пісня');
});

test('видалити повідомлення у себе: в іншого лишається; в обох — зникає з бази й диска', async () => {
  const m = (await send(olena, taras, form({ photo: file('del.png', png(10, 10), 'image/png') }))).body;
  const disk = srv.mediaPath(m.photo);
  await olena.del(`/messages/${m.id}`);
  assert.ok(!(await olena.get(`/messages/${taras.user.id}`)).body.items.some((x) => x.id === m.id));
  assert.ok((await taras.get(`/messages/${olena.user.id}`)).body.items.some((x) => x.id === m.id));
  assert.ok(fs.existsSync(disk), 'у Тараса файл ще потрібен');
  await taras.del(`/messages/${m.id}`);
  assert.ok(await gone(disk), 'тепер файл прибрано');
  assert.equal((await ivan.del(`/messages/${m.id}`)).status, 404);
});

test('чуже повідомлення видалити не можна', async () => {
  const m = (await send(olena, taras, { text: 'Тільки для Тараса' })).body;
  assert.equal((await ivan.del(`/messages/${m.id}`)).status, 404);
  assert.ok((await taras.get(`/messages/${olena.user.id}`)).body.items.some((x) => x.id === m.id));
});

test('видалити розмову: зникає зі списку лише в мене', async () => {
  await olena.del(`/dialogs/${ivan.user.id}`);
  const mine = await olena.get('/dialogs');
  assert.ok(!mine.body.items.some((d) => d.peer.id === ivan.user.id));
  const his = await ivan.get('/dialogs');
  assert.ok(his.body.items.some((d) => d.peer.id === olena.user.id));
});

test('нове повідомлення приходить через WebSocket', async () => {
  const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws?token=${taras.token}`);
  const got = [];
  ws.on('message', (raw) => got.push(JSON.parse(String(raw))));
  await waitFor(() => got.some((e) => e.type === 'hello'));
  await send(olena, taras, { text: 'Наживо' });
  const ev = await waitFor(() => got.find((e) => e.type === 'message_new'));
  assert.equal(ev.data.message.text, 'Наживо');
  assert.equal(ev.data.from.id, olena.user.id);
  ws.close();
});

test('WebSocket без токена закривається', async () => {
  const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws?token=bad`);
  const code = await new Promise((resolve) => ws.on('close', resolve));
  assert.equal(code, 4001);
});

test('завершений сеанс перестає отримувати події через WebSocket', async (t) => {
  const session = await srv.login('taras');
  const ws = new WebSocket(`${srv.base.replace('http', 'ws')}/ws?token=${session.token}`);
  t.after(() => ws.terminate());
  const events = [];
  ws.on('message', (raw) => events.push(JSON.parse(raw).type));
  let closeCode;
  ws.once('close', (code) => { closeCode = code; });
  await waitFor(() => events.includes('hello'));
  assert.equal((await session.post('/auth/logout')).status, 200);
  await send(olena, taras, { text: 'Повідомлення для активних сеансів' });
  await waitFor(() => closeCode);
  assert.equal(closeCode, 4001);
  assert.deepEqual(events, ['hello']);
});

test('відповідь цитує лише доступне співрозмовнику повідомлення з того самого чату', async () => {
  const original = (await send(olena, taras, { text: 'Зустрінемося?' })).body;
  const reply = { text: 'Так', reply_id: original.id };
  assert.equal((await send(taras, ivan, reply)).status, 400);
  assert.equal((await send(ivan, olena, reply)).status, 400);
  const r = await send(taras, olena, reply);
  assert.equal(r.status, 201);
  assert.deepEqual(r.body.reply, { id: original.id, out: false, text: original.text });
  await olena.del('/messages/' + original.id);
  const last = async (a, b) => (await a.get('/messages/' + b.user.id)).body.items.find((m) => m.id === r.body.id);
  assert.deepEqual((await last(olena, taras)).reply, { unavailable: true });
  assert.equal((await last(taras, olena)).reply.text, original.text);
  assert.equal((await send(olena, taras, reply)).status, 400);
});

test('загальний пошук поважає приватність розмови та видалення', async () => {
  const m = (await send(olena, taras, { text: 'Зустріч на розі вулиць' })).body;
  const search = async (u) => (await u.get('/search/content?q=' + encodeURIComponent('ЗУСТРІЧ НА РОЗІ'))).body.messages;
  assert.equal((await search(olena))[0].peer_id, taras.user.id);
  assert.deepEqual(await search(ivan), []);
  await olena.del('/messages/' + m.id);
  assert.deepEqual(await search(olena), []);
  assert.equal((await search(taras))[0].id, m.id);
  const second = (await send(taras, olena, { text: 'Зустріч на розі сьогодні' })).body;
  const path = '/search/content?section=messages&limit=1&q=' + encodeURIComponent('на розі');
  const page = (await taras.get(path)).body;
  assert.equal(page.messages[0].id, second.id);
  assert.deepEqual(page.more, { posts: false, news: false, messages: true });
  const next = (await taras.get(path + '&offset=1')).body;
  assert.equal(next.messages[0].id, m.id);
  assert.equal(next.more.messages, false);
  assert.deepEqual((await olena.get(path + '&offset=1')).body.messages, []);
  assert.deepEqual((await taras.get(path.replace('messages', 'posts'))).body.messages, []);
});

test('довільне вкладення — згода одержувача, приватний маршрут і збереження назви', async () => {
  const bytes = 'дані перевірки';
  const offer = () => send(olena, taras, form({ file: file('звіт.csv', bytes, 'text/csv') }));
  const r = await offer();
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.media.name, 'звіт.csv');
  assert.equal(r.body.media.url, null);
  assert.equal(r.body.media.decision, 'offered');
  const url = '/messages/' + r.body.id + '/file';
  const rel = fs.readdirSync(srv.dataDir + '/uploads/.private')[0];
  assert.ok(rel.endsWith('.bin'));
  assert.equal((await fetch(srv.base + '/media/.private/' + rel)).status, 404);
  assert.equal((await srv.anon.get(url)).status, 401);
  assert.equal((await ivan.get(url)).status, 404);
  assert.equal((await olena.post(url, { accept: true })).status, 403);
  assert.equal((await taras.get(url)).status, 403);
  assert.equal((await taras.post(url, { accept: 'false' })).status, 400);
  assert.equal((await taras.post(url, { accept: true })).body.media.decision, 'accepted');
  assert.equal((await taras.get(url)).body, bytes);
  assert.equal((await ivan.get(url)).status, 404);
  assert.equal((await taras.del('/messages/' + r.body.id)).status, 200);
  assert.equal((await taras.get(url)).status, 404);
  assert.equal((await olena.get(url)).body, bytes);
  const next = '/messages/' + (await offer()).body.id + '/file';
  assert.equal((await taras.post(next, { accept: false })).body.media.decision, 'declined');
  assert.equal((await taras.get(next)).status, 403);
  assert.equal((await taras.post(next, { accept: true })).status, 409);
});

test('реакції обох учасників, приватна закріпка й видалення у себе', async () => {
  const { id } = (await send(olena, taras, { text: 'Місце зустрічі' })).body;
  const url = `/messages/${id}`;
  const history = (from, to) => from.get(`/messages/${to.user.id}?mark_read=0`);
  assert.equal((await ivan.put(url + '/pin', { pinned: true })).status, 404);
  assert.equal((await ivan.put(url + '/reaction', { reaction: '🔥' })).status, 404);
  assert.equal((await taras.put(url + '/reaction', { reaction: 'x' })).status, 400);
  await taras.put(url + '/reaction', { reaction: '🔥' });
  await taras.put(url + '/reaction', { reaction: '😂' });
  await olena.put(url + '/reaction', { reaction: '👍' });
  assert.deepEqual((await history(taras, olena)).body.items.at(-1).reactions,
    [{ user_id: olena.user.id, reaction: '👍' }, { user_id: taras.user.id, reaction: '😂' }]);
  assert.equal((await olena.put(url + '/reaction', { reaction: null })).body.reactions.length, 1);
  await taras.put(url + '/pin', { pinned: true });
  assert.equal((await history(olena, taras)).body.pin, null);
  assert.equal((await history(taras, olena)).body.pin.id, id);
  await olena.put(url + '/pin', { pinned: true });
  await taras.del(url);
  assert.equal((await history(taras, olena)).body.pin, null);
  assert.equal((await taras.put(url + '/reaction', { reaction: '🔥' })).status, 404);
  assert.equal((await taras.put(url + '/pin', { pinned: true })).status, 404);
  assert.equal((await history(olena, taras)).body.pin.id, id);
  assert.equal((await olena.put(url + '/pin', { pinned: false })).body.pin, null);
});

test('галерея фільтрує до пагінації, враховує обидва напрямки й не читає листів', async () => {
  const photo = () => form({ photo: file('pic.png', png(30, 30), 'image/png') });
  const first = (await send(ivan, taras, photo())).body;
  const last = (await send(taras, ivan, photo())).body;
  await send(ivan, taras, { text: 'Фото вище' });
  const count = async () => (await taras.get('/counters')).body.messages;
  const unread = await count();
  const url = `/messages/${ivan.user.id}?limit=1&media=`;
  assert.equal((await taras.get(url + 'unknown')).status, 400);
  const page = (await taras.get(url + 'photo')).body;
  assert.equal(page.has_more, true);
  assert.equal(page.items[0].id, last.id);
  assert.equal((await taras.get(url + 'photo&before_id=' + last.id)).body.items[0].id, first.id);
  assert.equal(await count(), unread);
  await taras.del('/messages/' + last.id);
  assert.equal((await taras.get(url + 'photo')).body.items[0].id, first.id);
  assert.equal((await ivan.get(`/messages/${taras.user.id}?media=photo`)).body.items[0].id, last.id);
});

test('папки, закріплення та архів приватні, не змінюють прочитання й очищаються з діалогом', async () => {
  const user = await srv.register('dmytro', 'Дмитро', 'Гай');
  const key = 'peer/' + taras.user.id;
  const path = '/dialogs/' + key;
  const list = async () => (await user.get('/dialogs')).body;
  assert.equal((await user.patch(path, { archived: true })).status, 404);
  await send(taras, user, { text: 'Зустріч' });
  const created = await user.post('/dialog-folders', { name: ' Робота ' });
  assert.equal(created.status, 201);
  const id = created.body.id;
  assert.equal((await user.post('/dialog-folders', { name: 'РОБОТА' })).status, 409);
  assert.equal((await user.put('/dialog-folders/' + id, { name: 'Проєкт' })).status, 200);
  assert.deepEqual((await list()).folders, [{ id, name: 'Проєкт' }]);
  assert.equal((await user.patch(path, { color: 'constructor' })).status, 400);
  assert.equal((await user.patch(path, { pinned: 'yes' })).status, 400);
  assert.equal((await user.patch(path, { pinned: true, color: 'green', folder_id: id })).status, 200);
  assert.equal((await user.patch(path, { archived: true })).status, 200);
  await send(taras, user, { text: 'Ще одне' });
  const data = await list();
  assert.equal(data.items[0].unread, 2);
  assert.deepEqual(data.settings[key], { archived: true, pinned: true, folder_id: id, color: 'green' });
  assert.deepEqual((await taras.get('/dialogs')).body.folders, []);
  assert.equal((await taras.get('/dialogs')).body.settings['peer/' + user.user.id], undefined);
  assert.equal((await taras.patch('/dialogs/peer/' + user.user.id, { folder_id: id })).status, 404);
  assert.equal((await taras.del('/dialog-folders/' + id)).status, 404);
  await user.del('/dialog-folders/' + id);
  assert.deepEqual((await list()).settings[key], { ...data.settings[key], folder_id: null });
  await user.del('/dialogs/' + taras.user.id);
  assert.deepEqual((await list()).settings, {});
  const m = await send(taras, user, { text: 'Знову' });
  await user.patch(path, { archived: true });
  await user.del('/messages/' + m.body.id);
  assert.deepEqual((await list()).settings, {});
});

test('давній закріплений чат залишається поряд із 500 останніми розмовами', async () => {
  const user = await srv.register('kateryna', 'Катерина', 'Гай');
  await send(user, taras, { text: 'Важливий контакт' });
  await user.patch('/dialogs/peer/' + taras.user.id, { pinned: true });
  const { q, tx } = await import('../src/db.js');
  tx(() => {
    for (let i = 0; i < 501; i++) {
      const { id } = q.run("INSERT INTO users(login, password_hash, first_name, created_at) VALUES (?, '', 'Друг', 1)", 'test_friend_' + i);
      q.run("INSERT INTO messages(from_id, to_id, text, created_at) VALUES (?, ?, 'Привіт', 2)", user.user.id, id);
    }
  });
  const data = (await user.get('/dialogs')).body;
  assert.equal(data.items.length, 501);
  assert.equal(data.items.at(-1).peer.id, taras.user.id);
});
