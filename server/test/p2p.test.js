// P2P між вузлами: три окремі сервери (як три ноутбуки) на одному комп’ютері знайомляться за адресою,
// обмінюються дописами, фото, відео, музикою, коментарями, вподобаннями й особистими повідомленнями,
// а друг «привозить» новини спільного знайомого й листи, які сам прочитати не може.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, form, file, waitFor, addAccount } from './helpers.js';
import { WebSocket } from 'ws';
import { png, wav, video, hasFfmpeg, tgPage } from './fixtures.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const nodes = [];

const freePort = (host = '127.0.0.1') => new Promise((resolve) => {
  const s = net.createServer().listen(0, host, () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** Окремий вузол: свій процес, свої дані, без mDNS — сусідів додаємо за адресою. */
async function startNode(name, extraEnv = {}) {
  const host = extraEnv.HOST || '127.0.0.1';
  const port = extraEnv.PORT ? Number(extraEnv.PORT) : await freePort(host);
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), `zdybanka-p2p-${name}-`));
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    cwd: root,
    env: {
      ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, TELEGRAM: '0', MEDIA_COMPRESS: '0', P2P_DISCOVERY: '0', DEVICE_NAME: `Ноутбук ${name}`, ...extraEnv,
    },
    stdio: [extraEnv.HOST_ACTIVITY ? 'pipe' : 'ignore', 'pipe', 'pipe'],
  });
  let stderr = '';
  let stdout = '';
  proc.stderr.on('data', (d) => { stderr += d; });
  proc.stdout.on('data', (d) => { stdout += d; });
  const base = host.includes(':') ? `http://[${host}]:${port}` : `http://${host}:${port}`;
  await waitFor(() => fetch(`${base}/api/server-info`).then((r) => r.ok, () => false), { timeout: 20000 });
  const node = {
    name, base, dataDir, proc,
    stderr: () => stderr,
    stdout: () => stdout,
    async register(login, first, last = '') {
      let r = await client(base).post('/auth/register', { login, password: 'secret123', first_name: first, last_name: last });
      if (r.status === 403) { // пристрій уже має власника
        addAccount(dataDir, login, first, last);
        r = await client(base).post('/auth/login', { login, password: 'secret123' });
        await client(base, r.body.token).patch('/me', { last_name: last }); // запис у журналі: ключі є, сусіди її бачать
      }
      assert.ok(r.body.token, JSON.stringify(r.body));
      return Object.assign(client(base, r.body.token), { user: r.body.user, token: r.body.token, node });
    },
    async stop() {
      if (proc.exitCode !== null) return;
      const gone = new Promise((r) => proc.once('exit', r));
      proc.kill();
      await gone;
    },
  };
  nodes.push(node);
  return node;
}

after(async () => {
  for (const n of nodes) {
    await n.stop();
    fs.rmSync(n.dataDir, { recursive: true, force: true });
  }
});

/** Вміст файлу за посиланням із відповіді API вузла node. */
const bytes = async (node, url) => Buffer.from(await (await fetch(node.base + url)).arrayBuffer());
const p2pFiles = (node) => fs.readdirSync(path.join(node.dataDir, 'uploads', 'p2p'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Людина з вузла other у списку «Поруч» людини me. */
async function nearbyPerson(me, first) {
  return waitFor(async () => {
    const r = await me.get('/p2p/nearby');
    for (const p of r.body.peers || []) for (const x of p.people) if (x.first_name === first) return { ...x, peer: p };
    return null;
  });
}

/** Познайомити: a просить, b бачить той самий код і приймає. */
async function befriend(a, b, { timeout } = {}) {
  const target = await nearbyPerson(a, b.user.first_name);
  const req = await a.post('/p2p/request', { id: target.id });
  assert.equal(req.status, 200, JSON.stringify(req.body));
  assert.equal(req.body.status, 'requested');
  assert.match(req.body.code, /^\d{6}$/);
  const incoming = await waitFor(async () => (await b.get('/friends/requests')).body.incoming.find((u) => u.first_name === a.user.first_name));
  assert.equal(incoming.code, req.body.code, 'код однаковий в обох');
  const acc = await b.post(`/friends/${incoming.id}`);
  assert.equal(acc.body.status, 'friends');
  await waitFor(async () => (await a.get(`/users/${req.body.user_id}`)).body.friend_status === 'friends', { timeout });
  return { remoteOnA: req.body.user_id, remoteOnB: incoming.id };
}

test('два вузли: знайомство з кодом, дописи, фото, коментарі, вподобання, профіль', async (t) => {
  const [na, nb] = await Promise.all([startNode('Анни'), startNode('Богдана')]);
  const anna = await na.register('anna', 'Анна', 'Коваль');
  const bohdan = await nb.register('bohdan', 'Богдан', 'Мельник');
  // запис ще до знайомства — друг побачить і його
  await anna.post('/wall', form({ text: 'Давній запис Анни' }));

  const info = await anna.get('/server-info');
  assert.equal(info.body.p2p, true);

  // Анна вводить адресу Богдана; Богдан бачить Анну й без цього — вузол Анни сам відгукнувся
  const conn = await anna.post('/p2p/connect', { address: nb.base.replace('http://', '') });
  assert.equal(conn.status, 200, JSON.stringify(conn.body));
  assert.equal((await anna.post('/p2p/connect', { address: na.base })).status, 400, 'своя адреса');
  assert.equal((await anna.post('/p2p/connect', { address: '127.0.0.1:1' })).status, 404);
  const seenAnna = await nearbyPerson(bohdan, 'Анна');
  assert.equal(seenAnna.status, 'none');
  assert.equal(seenAnna.peer.device, 'Ноутбук Анни');

  const { remoteOnA, remoteOnB } = await befriend(anna, bohdan);
  const near = await nearbyPerson(anna, 'Богдан');
  assert.equal(near.status, 'friends');

  // профіль і стара стіна Анни вже у Богдана
  const profile = await waitFor(async () => {
    const r = await bohdan.get(`/users/${remoteOnB}`);
    return r.body.last_name === 'Коваль' && r.body;
  });
  assert.equal(profile.name, 'Анна Коваль');
  assert.ok(profile.online, 'друг поруч — онлайн');
  await waitFor(async () => (await bohdan.get('/feed')).body.items.some((p) => p.text === 'Давній запис Анни'));

  // новий запис з фото
  const img = png(40, 30);
  const gallery = form({ text: 'Літо в Карпатах', photo: file('k.png', img, 'image/png'), width: 40, height: 30 });
  gallery.append('photo', file('k2.png', png(45, 31), 'image/png'));
  gallery.append('width', '45');
  gallery.append('height', '31');
  const posted = await anna.post('/wall', gallery);
  assert.equal(posted.status, 201);
  const post = await waitFor(async () => (await bohdan.get('/feed')).body.items.find((p) => p.text === 'Літо в Карпатах' && p.photo));
  assert.equal(post.author.id, remoteOnB);
  assert.deepEqual(post.photos.map((ph) => ph.width), [40, 45]);
  assert.equal((await bohdan.get('/p2p/activity')).body.recent.find((p) => p.id === post.id).photos, 2);
  const photo = await waitFor(async () => {
    const r = await fetch(nb.base + post.photo.url);
    return r.ok && Buffer.from(await r.arrayBuffer());
  });
  assert.deepEqual(photo, img, 'фото прийшло ціле');

  // Богдан коментує й вподобує — Анна бачить і отримує сповіщення
  assert.equal((await bohdan.post('/comments', { type: 'post', id: post.id, text: 'Гарно!' })).status, 201);
  assert.equal((await bohdan.post('/likes', { type: 'post', id: post.id, reaction: '🔥' })).body.liked, true);
  const mine = await waitFor(async () => {
    const r = await anna.get(`/posts/${posted.body.id}`);
    return r.body.comments.length === 1 && r.body.likes === 1 && r.body;
  });
  assert.equal(mine.reactions[0].emoji, '🔥');
  assert.equal(mine.comments[0].text, 'Гарно!');
  assert.equal(mine.comments[0].author.name, 'Богдан Мельник');
  await waitFor(async () => {
    const types = new Set((await anna.get('/notifications')).body.items.map((n) => n.type));
    return ['comment', 'like', 'friend_accept'].every((t) => types.has(t));
  });

  // Анна відповідає на коментар і вподобує його; Богдан передумав щодо вподобання
  const annaComment = await anna.post('/comments', { type: 'post', id: posted.body.id, text: 'Дякую' });
  await anna.post('/likes', { type: 'comment', id: mine.comments[0].id });
  await bohdan.post('/likes', { type: 'post', id: post.id });
  await waitFor(async () => {
    const r = await bohdan.get(`/posts/${post.id}`);
    return r.body.comments.length === 2 && r.body.likes === 0;
  });
  await waitFor(async () => (await anna.get(`/posts/${posted.body.id}`)).body.likes === 0);

  // Анна прибирає свій коментар і змінює профіль та аватарку
  await anna.del(`/comments/${annaComment.body.id}`);
  await anna.patch('/me', { city: 'Львів' });
  await anna.put('/me/status', { status: 'У горах' });
  const ava = png(16, 16, () => [200, 30, 30]);
  await anna.post('/me/avatar', form({ photo: file('a.png', ava, 'image/png'), width: 16, height: 16 }));
  const changed = await waitFor(async () => {
    const r = await bohdan.get(`/users/${remoteOnB}`);
    return r.body.city === 'Львів' && r.body.status === 'У горах' && r.body.avatar && r.body;
  });
  const avaFile = await waitFor(async () => {
    const r = await fetch(nb.base + changed.avatar);
    return r.ok && Buffer.from(await r.arrayBuffer());
  });
  assert.deepEqual(avaFile, ava);
  await waitFor(async () => (await bohdan.get(`/posts/${post.id}`)).body.comments.length === 1);

  // особисті повідомлення: Богдан пише — у Анни нове, у Богдана «доставлено», потім «прочитано»
  const sent = await waitFor(async () => {
    const r = await bohdan.post(`/messages/${remoteOnB}`, { text: 'Привіт, Анно! Як Карпати?' });
    return r.status === 201 && r.body; // ключі Анни Богдан отримує з її журналу одразу після знайомства
  });
  assert.equal(sent.delivery, 'wait');
  const dialog = await waitFor(async () => (await anna.get('/dialogs')).body.items.find((d) => d.peer.id === remoteOnA));
  assert.equal(dialog.last_message.text, 'Привіт, Анно! Як Карпати?');
  assert.equal(dialog.unread, 1);
  await waitFor(async () => (await bohdan.get(`/messages/${remoteOnB}`)).body.items.at(-1).delivery === 'done');
  const receipts = [];
  const ws = new WebSocket(`${nb.base.replace('http', 'ws')}/ws?token=${bohdan.token}`);
  t.after(() => ws.terminate());
  ws.on('message', (raw) => receipts.push(JSON.parse(raw)));
  await waitFor(() => receipts.some((e) => e.type === 'hello'));
  const chat = await anna.get(`/messages/${remoteOnA}`);
  assert.equal(chat.body.peer.p2p, true);
  await waitFor(async () => (await bohdan.get(`/messages/${remoteOnB}`)).body.items.at(-1).is_read);
  const read = await waitFor(() => receipts.find((e) => e.type === 'messages_read'));
  assert.deepEqual(read.data.ids, [sent.id]);
  ws.close();

  // Анна відповідає з фото й надсилає пісню (аудіо — окремим зашифрованим файлом)
  const pic = png(24, 24, () => [20, 120, 200]);
  const reply = await anna.post(`/messages/${remoteOnA}`, form({ text: 'Ось світанок', reply_id: chat.body.items.at(-1).id, photo: file('s.png', pic, 'image/png') }));
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  const got = await waitFor(async () => (await bohdan.get(`/messages/${remoteOnB}`)).body.items.find((m) => m.text === 'Ось світанок' && m.photo));
  assert.equal(got.reply.text, 'Привіт, Анно! Як Карпати?');
  assert.ok(!got.out);
  assert.deepEqual(Buffer.from(await (await fetch(nb.base + got.photo)).arrayBuffer()), pic, 'фото дійшло ціле');
  const tune = wav(1);
  const song = await anna.post(`/messages/${remoteOnA}`, form({ audio: file('a.wav', tune, 'audio/wav'), name: 'Пісня з гір' }));
  assert.equal(song.status, 201, JSON.stringify(song.body));
  const gotSong = await waitFor(async () => (await bohdan.get(`/messages/${remoteOnB}`)).body.items.find((m) => m.media?.name === 'Пісня з гір' && m.media.status === 'ready' && m));
  assert.equal(gotSong.media.kind, 'audio');
  assert.deepEqual(await bytes(nb, gotSong.media.url), tune, 'пісня дійшла ціла');
  // «доставлено» Анна бачить, коли файл уже в Богдана; її шифровану копію прибрано
  await waitFor(async () => (await anna.get(`/messages/${remoteOnA}`)).body.items.find((m) => m.id === song.body.id).delivery === 'done');
  await waitFor(() => !p2pFiles(na).some((f) => f.endsWith('.enc')));

  // Богдан пише Анні на стіну — запис з’являється на стіні Анни в неї
  await bohdan.post('/wall', form({ owner_id: remoteOnB, text: 'З днем народження!' }));
  await waitFor(async () => (await anna.get('/wall', { owner_id: anna.user.id })).body.items.some((p) => p.text === 'З днем народження!' && p.author.id === remoteOnA));

  // Анна видаляє запис — у Богдана він теж зникає (разом із фото)
  await anna.del(`/posts/${posted.body.id}`);
  await waitFor(async () => (await bohdan.get(`/posts/${post.id}`)).status === 404);
  assert.ok(!(await bohdan.get('/feed')).body.items.some((p) => p.text === 'Літо в Карпатах'));

  // сторонній вузол нічого не отримує, навіть знаючи адресу
  const nc = await startNode('Чужого');
  const stranger = await nc.register('chuzhyi', 'Чужий');
  await stranger.post('/p2p/connect', { address: na.base });
  await nearbyPerson(stranger, 'Анна');
  await stranger.post('/p2p/sync');
  assert.equal((await stranger.get('/feed')).body.items.length, 0);
  assert.equal((await stranger.get('/users', { q: 'Анна' })).body.count, 0);

  // Анна розриває дружбу — у Богдана вона теж більше не друг
  await anna.del(`/friends/${remoteOnA}`);
  await waitFor(async () => (await bohdan.get(`/users/${remoteOnB}`)).body.friend_status === 'none');
  assert.equal((await bohdan.post(`/messages/${remoteOnB}`, { text: 'Ти тут?' })).status, 403, 'писати можна лише друзям');
  await Promise.all([na.stop(), nb.stop(), nc.stop()]);
});

test('сімейний ноутбук: друга з іншого пристрою бачать лише його друзі, а не всі люди пристрою', async () => {
  const [na, nb] = await Promise.all([startNode('Сімейний'), startNode('Дмитра')]);
  const oleksii = await na.register('oleksii', 'Олексій', 'Бойко');
  const iryna = await na.register('iryna', 'Ірина', 'Бойко');
  const dmytro = await nb.register('dmytro', 'Дмитро', 'Ткач');
  // Ірина й Олексій — друзі на цьому ноутбуці; з Дмитром дружить лише Олексій
  await iryna.post(`/friends/${oleksii.user.id}`);
  assert.equal((await oleksii.post(`/friends/${iryna.user.id}`)).body.status, 'friends');
  await oleksii.post('/p2p/connect', { address: nb.base });
  const { remoteOnA: dmytroId, remoteOnB: oleksiiOnB } = await befriend(oleksii, dmytro);

  await dmytro.patch('/me', { city: 'Одеса', about: 'Про Дмитра' });
  await dmytro.put('/me/status', { status: 'На морі' });
  const own = await dmytro.post('/wall', form({ text: 'Таємний допис Дмитра', photo: file('d.png', png(20, 20), 'image/png'), width: 20, height: 20 }));
  assert.equal(own.status, 201, JSON.stringify(own.body));
  await dmytro.post('/comments', { type: 'post', id: own.body.id, text: 'Коментар Дмитра до свого' });
  const clip = await dmytro.post('/videos', form({ video: file('d.mp4', crypto.randomBytes(40 * 1024), 'video/mp4'), title: 'Відео Дмитра' }));
  assert.equal(clip.status, 201, JSON.stringify(clip.body));
  await dmytro.post('/audio', form({ audio: file('Дмитро - Перша.wav', wav(1, 300), 'audio/wav'), duration: 1 }));
  await dmytro.post('/audio', form({ audio: file('Дмитро - Друга.wav', wav(1, 500), 'audio/wav'), duration: 1 }));
  await dmytro.post('/wall', form({ owner_id: oleksiiOnB, text: 'Дмитро на стіні Олексія' }));
  const mine = await oleksii.post('/wall', form({ text: 'Допис Олексія' }));
  const mineOnB = await waitFor(async () => (await dmytro.get('/feed')).body.items.find((p) => p.text === 'Допис Олексія'));
  await dmytro.post('/comments', { type: 'post', id: mineOnB.id, text: 'Дмитро під дописом Олексія' });

  // Олексій бачить усе Дмитрове; ділиться його дописом і додає собі його першу пісню
  const post = await waitFor(async () => {
    const r = await oleksii.get('/wall', { owner_id: dmytroId });
    return r.body.items.find((p) => p.text === 'Таємний допис Дмитра' && p.photo && p.comments.length === 1 && p);
  });
  const video = await waitFor(async () => (await oleksii.get('/videos', { user_id: dmytroId })).body.items.find((v) => v.title === 'Відео Дмитра'));
  const tracks = await waitFor(async () => {
    const r = await oleksii.get('/audio', { user_id: dmytroId });
    return r.body.items.length === 2 && r.body.items;
  });
  const first = tracks.find((a) => a.title === 'Перша');
  const second = tracks.find((a) => a.title === 'Друга');
  await waitFor(async () => (await oleksii.get('/wall', { owner_id: oleksii.user.id })).body.items.some((p) => p.text === 'Дмитро на стіні Олексія'));
  await waitFor(async () => (await oleksii.get(`/posts/${mine.body.id}`)).body.comments.length === 1);
  assert.equal((await oleksii.post(`/posts/${post.id}/repost`, { text: 'Гляньте' })).status, 201);
  await oleksii.post(`/audio/${first.id}/add`);
  const profile = await waitFor(async () => {
    const r = (await oleksii.get(`/users/${dmytroId}`)).body;
    return r.city === 'Одеса' && r;
  });
  assert.equal(profile.status, 'На морі');
  assert.equal(profile.hidden, undefined);
  assert.equal((await oleksii.get(`/photos/${post.photo.id}`)).status, 200);
  assert.equal((await oleksii.get(`/videos/${video.id}`)).status, 200);

  // Ірина — ні: профіль лише з ім’ям і аватаркою, стіна порожня, решта — «не знайдено»
  const hidden = await iryna.get(`/users/${dmytroId}`);
  assert.equal(hidden.status, 200);
  assert.equal(hidden.body.name, 'Дмитро Ткач');
  assert.equal(hidden.body.hidden, true);
  assert.equal(hidden.body.style, undefined);
  assert.equal(hidden.body.cover_id, undefined);
  assert.equal(hidden.body.avatar_photo_id, undefined);
  assert.equal(hidden.body.city, '');
  assert.equal(hidden.body.about, '');
  assert.equal(hidden.body.status, '');
  assert.deepEqual([hidden.body.photos, hidden.body.videos, hidden.body.audios, hidden.body.friends], [[], [], [], []]);
  assert.equal(hidden.body.counters.posts, 0);
  assert.deepEqual(hidden.body.mutual_friends.map((u) => u.id), [oleksii.user.id], 'спільні друзі видно');
  const wall = await iryna.get('/wall', { owner_id: dmytroId });
  assert.equal(wall.status, 200);
  assert.deepEqual([wall.body.count, wall.body.items.length], [0, 0]);
  assert.equal((await iryna.get(`/posts/${post.id}`)).status, 404);
  assert.equal((await iryna.get('/comments', { type: 'post', id: post.id })).status, 404);
  assert.equal((await iryna.get('/likes', { type: 'post', id: post.id })).status, 404);
  assert.equal((await iryna.post('/comments', { type: 'post', id: post.id, text: 'Я тут' })).status, 404);
  assert.equal((await iryna.post('/likes', { type: 'post', id: post.id })).status, 404);
  assert.equal((await iryna.post(`/posts/${post.id}/repost`)).status, 404);
  assert.equal((await iryna.post(`/posts/${post.id}/bookmark`)).status, 404);
  assert.equal((await iryna.post('/wall', form({ owner_id: dmytroId, text: 'На стіну Дмитра' }))).status, 404);
  assert.equal((await iryna.get('/search/content', { q: 'таємний допис' })).body.posts.length, 0);
  // фото
  assert.deepEqual((await iryna.get(`/users/${dmytroId}/albums`)).body.items, []);
  assert.equal((await iryna.get(`/users/${dmytroId}/photos`)).body.count, 0);
  assert.equal((await iryna.get(`/photos/${post.photo.id}`)).status, 404);
  assert.equal((await iryna.get(`/albums/${post.photo.album_id}`)).status, 404);
  assert.equal((await iryna.get('/comments', { type: 'photo', id: post.photo.id })).status, 404);
  // відео
  assert.ok(!(await iryna.get('/videos')).body.items.some((v) => v.owner_id === dmytroId));
  assert.equal((await iryna.get('/videos', { user_id: dmytroId })).body.count, 0);
  assert.equal((await iryna.get(`/videos/${video.id}`)).status, 404);
  assert.equal((await iryna.put(`/videos/${video.id}/later`, { later: true })).status, 404);
  assert.equal((await iryna.get('/comments', { type: 'video', id: video.id })).status, 404);
  assert.equal((await iryna.post('/p2p/fetch', { video: video.id })).status, 404);
  const sneaky = await iryna.post('/wall', form({ text: 'Чуже відео', video_id: video.id, audio_id: second.id }));
  assert.equal(sneaky.status, 201);
  assert.deepEqual([sneaky.body.video, sneaky.body.audio], [null, null], 'вкласти чуже не вийде');
  assert.equal((await iryna.post(`/messages/${oleksii.user.id}`, { video_id: video.id })).status, 404, 'і надіслати в розмові');
  assert.equal((await iryna.post(`/messages/${oleksii.user.id}`, { audio_id: second.id })).status, 404);
  // музика: Дмитрова — ні; та, яку Олексій додав собі, — так, як і на окремому пристрої (у журналі Олексія)
  const music = (await iryna.get('/audio', { user_id: dmytroId })).body;
  assert.deepEqual([music.count, music.items], [0, []]);
  const search = (await iryna.get('/audio/search', { q: 'Дмитро' })).body.items.map((a) => a.title);
  assert.deepEqual(search, ['Перша']);
  assert.equal((await iryna.post(`/audio/${second.id}/add`)).status, 404);
  assert.equal((await iryna.put(`/audio/${second.id}/favorite`, { favorite: true })).status, 404);
  assert.ok((await iryna.get('/audio', { user_id: oleksii.user.id })).body.items.some((a) => a.id === first.id));
  assert.equal((await iryna.post(`/audio/${first.id}/add`)).status, 200);
  // друзі Дмитра
  assert.equal((await iryna.get(`/users/${dmytroId}/friends`)).body.count, 0);
  const people = (await iryna.get('/users', { q: 'Дмитро' })).body.items;
  assert.equal(people.length, 1);
  assert.equal(people[0].city, undefined);
  assert.equal(people[0].status, undefined);
  assert.equal((await iryna.get('/users', { q: 'Одеса' })).body.count, 0, 'за містом з анкети — лише друзям');
  const olFriends = (await iryna.get(`/users/${oleksii.user.id}/friends`)).body.items;
  assert.ok(olFriends.some((u) => u.id === dmytroId && u.city === undefined), 'у друзях Олексія — лише ім’я');

  // стрічка Ірини: репост Олексія без Дмитрового допису; на стіні й під дописом Олексія Дмитро видно
  const feed = (await iryna.get('/feed')).body.items;
  const repost = feed.find((p) => p.text === 'Гляньте');
  assert.deepEqual(repost.repost, { id: post.id, hidden: true });
  assert.ok(!feed.some((p) => p.author.id === dmytroId));
  assert.ok((await iryna.get('/wall', { owner_id: oleksii.user.id })).body.items.some((p) => p.text === 'Дмитро на стіні Олексія'));
  const olPost = await iryna.get(`/posts/${mine.body.id}`);
  assert.equal(olPost.body.comments_count, 1);
  assert.equal(olPost.body.comments[0].text, 'Дмитро під дописом Олексія');
  assert.equal((await oleksii.get('/feed')).body.items.find((p) => p.text === 'Гляньте').repost.text, 'Таємний допис Дмитра');

  // Олексій розірвав дружбу — тепер і він Дмитрового не бачить
  await oleksii.del(`/friends/${dmytroId}`);
  assert.equal((await oleksii.get(`/posts/${post.id}`)).status, 404);
  assert.equal((await oleksii.get(`/users/${dmytroId}`)).body.hidden, true);
  await Promise.all([na.stop(), nb.stop()]);
});

test('друг привозить новини спільного знайомого', async () => {
  const [na, nb, nv] = await Promise.all([startNode('А'), startNode('Б'), startNode('В')]);
  const anna = await na.register('anna', 'Анна');
  const bohdan = await nb.register('bohdan', 'Богдан');
  const vira = await nv.register('vira', 'Віра');

  // усі троє зустрілися: Анна дружить з Богданом і з Вірою, Богдан з Вірою — ні
  await anna.post('/p2p/connect', { address: nb.base });
  await anna.post('/p2p/connect', { address: nv.base });
  await befriend(anna, bohdan);
  const { remoteOnB: annaOnVira } = await befriend(anna, vira);
  await bohdan.post('/wall', form({ text: 'Богдан — лише для друзів' }));

  // розійшлися: Віра пішла, Анна пише новий запис, Богдан його забирає, і Анна теж іде
  await nv.stop();
  await anna.post('/wall', form({ text: 'Новина після зустрічі' }));
  await waitFor(async () => (await bohdan.get('/feed')).body.items.some((p) => p.text === 'Новина після зустрічі'));
  await na.stop();

  // Віра вертається й зустрічає лише Богдана
  const nv2 = await restart(nv);
  const vira2 = client(nv2.base, vira.token);
  await vira2.post('/p2p/connect', { address: nb.base });
  await nearbyPerson(vira2, 'Богдан');
  await vira2.post('/p2p/sync');
  const feed = await waitFor(async () => {
    const r = await vira2.get('/feed');
    return r.body.items.some((p) => p.text === 'Новина після зустрічі') && r.body.items;
  });
  assert.ok(feed.every((p) => p.author.id === annaOnVira), 'записи Богдана Вірі не дісталися: вони не друзі');
  await Promise.all([nb.stop(), nv2.stop()]);
});

test('лист через спільного друга: везе, але прочитати не може; «доставлено» вертається тим самим шляхом', async () => {
  const [na, nb, nv] = await Promise.all([startNode('А'), startNode('Б'), startNode('В')]);
  const anna = await na.register('anna', 'Анна');
  const bohdan = await nb.register('bohdan', 'Богдан');
  const vira = await nv.register('vira', 'Віра');

  // усі троє дружать між собою
  await anna.post('/p2p/connect', { address: nb.base });
  await anna.post('/p2p/connect', { address: nv.base });
  await bohdan.post('/p2p/connect', { address: nv.base });
  await befriend(anna, bohdan);
  await befriend(anna, vira);
  const { remoteOnA: viraOnBohdan, remoteOnB: bohdanOnVira } = await befriend(bohdan, vira);
  // ключі Віри вже в Богдана — тепер Віра може йти
  await waitFor(async () => {
    const r = await bohdan.post(`/messages/${viraOnBohdan}`, { text: 'Перевірка зв’язку' });
    return r.status === 201;
  });
  await waitFor(async () => (await bohdan.get(`/messages/${viraOnBohdan}`)).body.items.at(-1).delivery === 'done');
  await nv.stop();

  // Віри немає: Богдан пише їй, лист бере Анна, і Богдан іде
  const secret = 'Секрет для Віри: ключ під килимком';
  const sent = await bohdan.post(`/messages/${viraOnBohdan}`, { text: secret });
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  await waitFor(async () => (await bohdan.get(`/messages/${viraOnBohdan}`)).body.items.find((m) => m.id === sent.body.id).delivery === 'carry');
  // і голосове: зашифрований файл Анна теж забирає
  const voice = wav(2);
  const sentFile = await bohdan.post(`/messages/${viraOnBohdan}`, form({ audio: file('v.wav', voice, 'audio/wav'), name: 'Голосове' }));
  assert.equal(sentFile.status, 201, JSON.stringify(sentFile.body));
  await waitFor(async () => (await bohdan.get(`/messages/${viraOnBohdan}`)).body.items.find((m) => m.id === sentFile.body.id).delivery === 'carry');
  await waitFor(() => p2pFiles(na).some((f) => f.endsWith('.enc')));
  await nb.stop();

  // у базі Анни лист є, але прочитати його не можна
  const db = new DatabaseSync(path.join(na.dataDir, 'zdybanka.db'), { readOnly: true });
  const carried = db.prepare("SELECT body FROM p2p_mail WHERE own = 0 AND k = 'msg'").all();
  const secrets = db.prepare('SELECT COUNT(*) AS n FROM p2p_secrets').get().n;
  db.close();
  assert.ok(carried.length >= 2, 'Анна везе листи');
  assert.ok(carried.every((r) => !r.body.includes('Секрет') && !r.body.includes('килимком') && !r.body.includes('Голосове')), 'тексту в конверті не видно');
  assert.equal(secrets, 0, 'ключа до файлу в Анни немає');
  assert.ok(!(await anna.get('/dialogs')).body.items.some((d) => d.last_message.text.includes('Секрет')));

  // Віра повертається й зустрічає лише Анну
  const nv2 = await restart(nv);
  const vira2 = client(nv2.base, vira.token);
  await vira2.post('/p2p/connect', { address: na.base });
  const msg = await waitFor(async () => (await vira2.get(`/messages/${bohdanOnVira}`, { mark_read: 0 })).body.items.find((m) => m.text === secret));
  assert.ok(!msg.out);
  const voiceMsg = await waitFor(async () => (await vira2.get(`/messages/${bohdanOnVira}`, { mark_read: 0 })).body.items.find((m) => m.media?.name === 'Голосове' && m.media.status === 'ready' && m));
  assert.deepEqual(await bytes(nv2, voiceMsg.media.url), voice, 'голосове від Анни — ціле');
  // «доставлено» за файл Анна теж забрала — і свою копію файлу прибрала
  await waitFor(() => !p2pFiles(na).some((f) => f.endsWith('.enc')));

  // «доставлено» від Віри теж бере Анна; Віра йде, Богдан повертається й зустрічає Анну
  await waitFor(async () => {
    const d = new DatabaseSync(path.join(na.dataDir, 'zdybanka.db'), { readOnly: true });
    const n = d.prepare("SELECT COUNT(*) AS n FROM p2p_mail WHERE own = 0 AND k = 'recv'").get().n;
    d.close();
    return n > 0;
  });
  await nv2.stop();
  const nb2 = await restart(nb);
  const bohdan2 = client(nb2.base, bohdan.token);
  await bohdan2.post('/p2p/connect', { address: na.base });
  await waitFor(async () => (await bohdan2.get(`/messages/${viraOnBohdan}`)).body.items.find((m) => m.id === sent.body.id).delivery === 'done');
  await waitFor(async () => (await bohdan2.get(`/messages/${viraOnBohdan}`)).body.items.find((m) => m.id === sentFile.body.id).delivery === 'done');
  await waitFor(() => !p2pFiles(nb2).some((f) => f.endsWith('.enc')));
  await Promise.all([na.stop(), nb2.stop()]);
});

test('файл листа чекає на «доставлено»: «прочитано» до того, як файл дійшов, його не прибирає', async () => {
  // Анна везе листи, але великі файли не бере (ліміт 1 МБ)
  const [na, nb, nv] = await Promise.all([startNode('А2', { MAX_VIDEO_MB: '1', MAX_AUDIO_MB: '1' }), startNode('Б2'), startNode('В2')]);
  const anna = await na.register('anna', 'Анна');
  const bohdan = await nb.register('bohdan', 'Богдан');
  const vira = await nv.register('vira', 'Віра');
  await anna.post('/p2p/connect', { address: nb.base });
  await anna.post('/p2p/connect', { address: nv.base });
  await bohdan.post('/p2p/connect', { address: nv.base });
  await befriend(anna, bohdan);
  await befriend(anna, vira);
  const { remoteOnA: viraOnBohdan, remoteOnB: bohdanOnVira } = await befriend(bohdan, vira);
  await waitFor(async () => (await bohdan.post(`/messages/${viraOnBohdan}`, { text: 'Перевірка зв’язку' })).status === 201);
  await waitFor(async () => (await bohdan.get(`/messages/${viraOnBohdan}`)).body.items.at(-1).delivery === 'done');
  await nv.stop();

  // Віри немає: Богдан надсилає довгий запис (більший за ліміт Анни), лист бере Анна — без файлу
  const voice = wav(15);
  const sent = await bohdan.post(`/messages/${viraOnBohdan}`, form({ audio: file('long.wav', voice, 'audio/wav'), name: 'Довге голосове' }));
  assert.equal(sent.status, 201, JSON.stringify(sent.body));
  await waitFor(async () => (await bohdan.get(`/messages/${viraOnBohdan}`)).body.items.find((m) => m.id === sent.body.id).delivery === 'carry');
  await nb.stop();
  assert.ok(!p2pFiles(na).some((f) => f.endsWith('.enc')), 'файл Анна не брала');

  // Віра зустрічає Анну: лист є, файлу ще немає — і Віра вже відкрила розмову («прочитано»)
  const nv2 = await restart(nv);
  const vira2 = client(nv2.base, vira.token);
  await vira2.post('/p2p/connect', { address: na.base });
  const waiting = await waitFor(async () => (await vira2.get(`/messages/${bohdanOnVira}`)).body.items.find((m) => m.media?.name === 'Довге голосове' && m));
  assert.equal(waiting.media.status, 'fetch');
  // «прочитано» саме за це повідомлення Анна вже взяла
  await waitFor(() => {
    const d = new DatabaseSync(path.join(nv2.dataDir, 'zdybanka.db'), { readOnly: true });
    const { gid } = d.prepare('SELECT gid FROM messages WHERE id = ?').get(waiting.id);
    const { n } = d.prepare(`SELECT COUNT(*) AS n FROM p2p_mail m WHERE m.own = 1 AND m.k = 'read' AND instr(m.body, ?) > 0
      AND EXISTS (SELECT 1 FROM p2p_carriers c WHERE c.mail_id = m.id)`).get(gid);
    d.close();
    return n > 0;
  });
  await nv2.stop();

  // Богдан отримує «прочитано» через Анну, але файл тримає: Віра його ще не має
  const nb2 = await restart(nb);
  const bohdan2 = client(nb2.base, bohdan.token);
  await bohdan2.post('/p2p/connect', { address: na.base });
  await waitFor(async () => (await bohdan2.get(`/messages/${viraOnBohdan}`)).body.items.find((m) => m.id === sent.body.id).is_read);
  assert.ok(p2pFiles(nb2).some((f) => f.endsWith('.enc')), 'шифрований файл лишився у Богдана');

  // Віра й Богдан нарешті поруч: файл доходить, і лише тоді Богдан його прибирає.
  // Адреси Богдана Віра не знає — вузол Богдана, запустившись, сам озивається за збереженою адресою
  await nb2.stop();
  const nv3 = await restart(nv);
  const vira3 = client(nv3.base, vira.token);
  const nb3 = await restart(nb);
  const got = await waitFor(async () => (await vira3.get(`/messages/${bohdanOnVira}`)).body.items.find((m) => m.media?.name === 'Довге голосове' && m.media.status === 'ready' && m));
  assert.deepEqual(await bytes(nv3, got.media.url), voice);
  await waitFor(() => !p2pFiles(nb3).some((f) => f.endsWith('.enc')));
  await Promise.all([na.stop(), nb3.stop(), nv3.stop()]);
});

test('другий пристрій: приєднання з кодом, усе своє на обох, повідомлення з історією й файлами', async () => {
  const [na, na2, nb] = await Promise.all([startNode('Анни'), startNode('Анни2', { DEVICE_NAME: 'Комп’ютер Анни' }), startNode('Богдана')]);
  const anna = await na.register('anna', 'Анна', 'Коваль');
  const bohdan = await nb.register('bohdan', 'Богдан', 'Мельник');
  await anna.post('/p2p/connect', { address: nb.base });
  const { remoteOnA: bohdanOnA, remoteOnB: annaOnB } = await befriend(anna, bohdan);

  // на ноутбуці вже є своє: допис, відео, трек і переписка з Богданом (з голосовим)
  await anna.post('/wall', form({ text: 'Запис з ноутбука' }));
  const clip = crypto.randomBytes(200 * 1024);
  const v = await anna.post('/videos', form({ video: file('sea.mp4', clip, 'video/mp4'), title: 'Море', duration: 5 }));
  assert.equal(v.status, 201, JSON.stringify(v.body));
  const song = await anna.post('/audio', form({ audio: file('Гурт - Пісня.wav', wav(1), 'audio/wav'), duration: 1 }));
  const words = '[00:00.20]Початок';
  const lyricsUrl = '/audio/' + song.body.id + '/lyrics';
  assert.equal((await anna.put(lyricsUrl, { rev: '', text: words })).status, 200);
  assert.equal((await anna.put('/audio/resume', { id: song.body.id, position: 0.45, duration: 1, playback: 'notebook', seq: 0 })).status, 200);
  const hi = await anna.post(`/messages/${bohdanOnA}`, { text: 'Привіт з ноутбука' });
  await waitFor(async () => (await anna.get(`/messages/${bohdanOnA}`)).body.items.find((m) => m.id === hi.body.id).delivery === 'done', { timeout: 30000 });
  const voice = wav(2);
  await bohdan.post(`/messages/${annaOnB}`, form({ text: 'Тримай голосове', audio: file('v.wav', voice, 'audio/wav'), name: 'Голосове' }));
  await waitFor(async () => (await anna.get(`/messages/${bohdanOnA}`)).body.items.find((m) => m.media?.name === 'Голосове' && m.media.status === 'ready'), { timeout: 30000 });

  // новий комп’ютер: свіжий профіль; «Це я» — і Анна підтверджує на ноутбуці, звіривши код
  const anna2 = await na2.register('anna2', 'Тимчасова');
  await anna2.post('/p2p/connect', { address: na.base });
  const self = await nearbyPerson(anna2, 'Анна');
  assert.equal(self.status, 'none');
  assert.equal((await anna2.get('/p2p/nearby')).body.can_link, true);
  const busy = await bohdan.post('/p2p/link', { id: (await nearbyPerson(bohdan, 'Анна')).id });
  assert.equal(busy.status, 409, 'профіль із друзями не приєднати');
  const ask = await anna2.post('/p2p/link', { id: self.id });
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  assert.match(ask.body.code, /^\d{6}$/);
  assert.equal((await anna2.get('/p2p/nearby')).body.link.state, 'wait');
  const req = await waitFor(async () => (await anna.get('/p2p/nearby')).body.links[0]);
  assert.equal(req.code, ask.body.code, 'код однаковий на обох пристроях');
  assert.equal(req.name, 'Комп’ютер Анни');
  // поки чекає підтвердження, тимчасовий профіль сусідам не показується окремою людиною: на ноутбуці лише заявка з кодом
  const hello2 = await (await fetch(`${na2.base}/p2p/hello`)).json();
  assert.ok(!hello2.people.some((x) => x.first_name === 'Тимчасова'), 'тимчасового профілю не видно сусідам');
  assert.ok(!(await anna.get('/p2p/nearby')).body.peers.some((p) => p.people.some((x) => x.first_name === 'Тимчасова')), 'на ноутбуці — не окрема людина');
  // застосунок, відкритий на новому пристрої, має дізнатися, що ім’я тепер інше
  const ws2 = new WebSocket(`${na2.base.replace('http', 'ws')}/ws?token=${anna2.token}`);
  const live2 = [];
  ws2.on('message', (raw) => live2.push(JSON.parse(String(raw)).type));
  await waitFor(() => live2.includes('hello'));
  assert.equal((await anna.post(`/p2p/links/${req.id}/approve`)).status, 200);
  await waitFor(async () => (await anna2.get('/p2p/nearby')).body.link?.state === 'done');

  // тепер це Анна: профіль, стіна, відео, музика й друзі — як на ноутбуці
  const me2 = await waitFor(async () => {
    const r = await anna2.get('/me');
    return r.body.user.first_name === 'Анна' && r.body.user;
  }, { timeout: 30000 });
  assert.equal(me2.last_name, 'Коваль');
  await waitFor(() => live2.includes('me_changed'));
  ws2.close();
  const oldPost = await waitFor(async () => (await anna2.get('/wall', { owner_id: me2.id })).body.items.find((p) => p.text === 'Запис з ноутбука'));
  // написане до приєднання прийшло все разом — це історія, а не «новий допис»
  assert.ok(!(await anna2.get('/p2p/activity')).body.recent.some((p) => p.id === oldPost.id), 'давнє своє — не нове');
  const vid2 = await waitFor(async () => (await anna2.get('/videos')).body.items.find((x) => x.title === 'Море' && x.status === 'ready' && x), { timeout: 30000 });
  assert.deepEqual(await bytes(na2, vid2.url), clip);
  assert.equal(vid2.remote, false, 'своє відео з іншого свого пристрою');
  assert.equal((await anna2.get(`/videos/${vid2.id}`)).body.can_edit, true);
  const tracks = await waitFor(async () => {
    const r = await anna2.get('/audio');
    return r.body.items.some((a) => a.title === 'Пісня' && a.status === 'ready') && r.body;
  }, { timeout: 30000 });
  assert.equal(tracks.count, 1);
  const lyricsUrl2 = '/audio/' + tracks.items[0].id + '/lyrics';
  await waitFor(async () => (await anna2.get(lyricsUrl2)).body.text === words, { timeout: 30000 });
  await waitFor(async () => (await anna2.get('/audio/resume')).body.item?.position === 0.45, { timeout: 30000 });
  const revision = (await anna2.get(lyricsUrl2)).body.rev;
  assert.equal((await anna2.put(lyricsUrl2, { rev: revision, text: '' })).status, 200);
  await waitFor(async () => (await anna.get(lyricsUrl)).body.text === '', { timeout: 30000 });
  assert.equal((await bohdan.get('/audio/resume')).body.item, null);
  const bohdanOnA2 = await waitFor(async () => (await anna2.get(`/users/${me2.id}/friends`)).body.items?.find((u) => u.first_name === 'Богдан')?.id, { timeout: 60000 });
  assert.equal((await anna2.get('/notifications')).body.items?.some((n) => n.type === 'friend_accept') ?? false, false, 'давня дружба — не нова');

  // переписку ноутбук віддав новому пристрою — разом із голосовим; свою шифровану копію файлу потім прибрав
  const hist = await waitFor(async () => {
    const items = (await anna2.get(`/messages/${bohdanOnA2}`, { mark_read: 0 })).body.items;
    return items.some((m) => m.media?.status === 'ready') && items;
  }, { timeout: 60000 });
  assert.ok(hist.find((m) => m.out && m.text === 'Привіт з ноутбука' && m.delivery === 'done'));
  const gotVoice = hist.find((m) => !m.out && m.media?.name === 'Голосове');
  assert.equal(gotVoice.text, 'Тримай голосове');
  assert.deepEqual(await bytes(na2, gotVoice.media.url), voice);
  await waitFor(() => !p2pFiles(na).some((f) => f.endsWith('.enc')), { timeout: 30000 });

  const devs = await waitFor(async () => {
    const list = (await anna.get('/p2p/nearby')).body.devices;
    return list.some((d) => !d.self && d.near) && list;
  });
  assert.equal(devs.length, 2);
  assert.ok(devs.find((d) => d.self && d.name === 'Ноутбук Анни'));
  assert.ok(devs.find((d) => !d.self && d.name === 'Комп’ютер Анни' && d.near));

  // нове з комп’ютера — на ноутбуці як своє, а в Богдана — через ноутбук (з комп’ютером він ще не зустрічався)
  await anna2.post('/wall', form({ text: 'Запис з комп’ютера' }));
  await waitFor(async () => (await anna.get('/wall', { owner_id: anna.user.id })).body.items.some((p) => p.text === 'Запис з комп’ютера'), { timeout: 30000 });
  await waitFor(async () => (await bohdan.get('/feed')).body.items.some((p) => p.text === 'Запис з комп’ютера'), { timeout: 60000 });
  // на ноутбуці він серед отриманого, але позначений своїм: «Новим дописом» його не показують
  const fromPc = (await anna.get('/wall', { owner_id: anna.user.id })).body.items.find((p) => p.text === 'Запис з комп’ютера');
  assert.equal((await anna.get('/p2p/activity')).body.recent.find((p) => p.id === fromPc.id)?.own, true);
  // а допис друга, написаний уже після приєднання, на новому пристрої — новий
  await bohdan.post('/wall', form({ text: 'Новина Богдана' }));
  const news2 = await waitFor(async () => (await anna2.get('/feed')).body.items.find((p) => p.text === 'Новина Богдана'), { timeout: 60000 });
  assert.equal((await anna2.get('/p2p/activity')).body.recent.find((p) => p.id === news2.id)?.own, false);
  await anna2.patch(`/videos/${vid2.id}`, { title: 'Море вранці' });
  await waitFor(async () => (await anna.get(`/videos/${v.body.id}`)).body.title === 'Море вранці', { timeout: 30000 });

  // Богдан уже знає обидва пристрої Анни
  await waitFor(() => {
    const d = new DatabaseSync(path.join(nb.dataDir, 'zdybanka.db'), { readOnly: true });
    const { n } = d.prepare('SELECT COUNT(*) AS n FROM p2p_journals WHERE id = ?').get(self.id);
    d.close();
    return n === 2;
  }, { timeout: 30000 });
  // лист від нього забирає ноутбук і пересилає комп’ютеру
  await bohdan.post(`/messages/${annaOnB}`, { text: 'Бачу, у тебе новий комп’ютер' });
  await waitFor(async () => (await anna2.get(`/messages/${bohdanOnA2}`, { mark_read: 0 })).body.items.some((m) => m.text === 'Бачу, у тебе новий комп’ютер'), { timeout: 60000 });
  // відповідь з комп’ютера ноутбук теж показує
  const reply = await anna2.post(`/messages/${bohdanOnA2}`, { text: 'Так, пишу з нього' });
  assert.equal(reply.status, 201, JSON.stringify(reply.body));
  await waitFor(async () => (await anna.get(`/messages/${bohdanOnA}`, { mark_read: 0 })).body.items.some((m) => m.out && m.text === 'Так, пишу з нього'), { timeout: 30000 });
  // Богдан зустрічає комп’ютер: лист доходить, «прочитано» бачать обидва пристрої Анни
  await bohdan.post('/p2p/connect', { address: na2.base });
  await waitFor(async () => (await bohdan.get(`/messages/${annaOnB}`)).body.items.some((m) => m.text === 'Так, пишу з нього'), { timeout: 30000 });
  await waitFor(async () => (await anna.get(`/messages/${bohdanOnA}`, { mark_read: 0 })).body.items.find((m) => m.text === 'Так, пишу з нього')?.is_read, { timeout: 60000 });

  // Анна прочитала все на ноутбуці — на комп’ютері непрочитаних теж немає
  await anna.get(`/messages/${bohdanOnA}`);
  await waitFor(async () => (await anna2.get('/dialogs')).body.items.find((d) => d.peer.id === bohdanOnA2)?.unread === 0, { timeout: 30000 });
  // межа місця своя в кожного пристрою, і своє з ноутбука на комп’ютері теж у неї входить (відео 200 КБ і трек 176 КБ)
  const tight = await anna2.patch('/p2p/space', { limit_mb: 0.3 });
  assert.equal(tight.status, 200, JSON.stringify(tight.body));
  assert.ok(tight.body.used > 0 && tight.body.used <= 0.3 * 1024 * 1024, JSON.stringify(tight.body));
  assert.equal(tight.body.held, 1);
  const mine2 = [...(await anna2.get('/videos')).body.items, ...(await anna2.get('/audio')).body.items];
  const away = mine2.find((x) => x.held);
  assert.ok(away && !away.remote && away.status === 'fetch', 'своє з ноутбука прибрано, і його можна завантажити знову');
  assert.equal((await anna.get('/p2p/nearby')).body.space.limit, 10 * 1024 ** 3, 'на ноутбуці межа своя');
  assert.equal((await anna.get('/videos')).body.items.find((x) => x.id === v.body.id).status, 'ready');

  for (const n of [na, na2, nb]) assert.equal(n.stderr().match(/P2P: .*(не вдалося|не записа|не розшифр|не отримали|прив’язка)/g), null, n.stderr());
});

/** Той самий вузол (ті самі дані й порт) — знову запущений. */
/** Новий пристрій людини owner на вузлі node: «Приєднати цей пристрій» → «Це я» → «Так, це мій». */
async function linkDevice(owner, node, first) {
  const fresh = await node.register(`${owner.user.login}_dev2`, 'Тимчасова');
  await fresh.post('/p2p/connect', { address: owner.node.base });
  const self = await nearbyPerson(fresh, first);
  const ask = await fresh.post('/p2p/link', { id: self.id });
  assert.equal(ask.status, 200, JSON.stringify(ask.body));
  const req = await waitFor(async () => (await owner.get('/p2p/nearby')).body.links[0]);
  assert.equal((await owner.post(`/p2p/links/${req.id}/approve`)).status, 200);
  await waitFor(async () => (await fresh.get('/p2p/nearby')).body.link?.state === 'done');
  return fresh;
}

test('свої пристрої: Telegram-канали й підписки на них однакові на обох', async () => {
  // свій «Telegram» для обох вузлів: сторінки t.me/s/<канал>
  const date = Math.floor(Date.now() / 1000) - 60;
  const pages = {
    dnipro_news: tgPage({ username: 'dnipro_news', title: 'Новини Дніпра', posts: [{ id: 1, date, html: 'Світло дали' }] }),
    kyiv_news: tgPage({ username: 'kyiv_news', title: 'Новини Києва', posts: [{ id: 1, date, html: 'Метро працює' }] }),
    lviv_news: tgPage({ username: 'lviv_news', title: 'Новини Львова', posts: [{ id: 1, date, html: 'Трамвай їде' }] }),
  };
  const tg = http.createServer((req, res) => {
    const page = pages[req.url.replace(/^\/s\//, '')];
    res.writeHead(page ? 200 : 302, page ? { 'content-type': 'text/html; charset=utf-8' } : { location: '/' });
    res.end(page || '');
  });
  await new Promise((r) => tg.listen(0, '127.0.0.1', r));
  const env = { TELEGRAM: '1', TG_BASE: `http://127.0.0.1:${tg.address().port}` };
  try {
    const [nl, np] = await Promise.all([startNode('Ноут', env), startNode('Телефон', env)]);
    const lena = await nl.register('lena', 'Олена', 'Мельник');
    // на ноутбуці вже є канал, і Олена на нього підписана
    assert.equal((await lena.post('/device/telegram', { username: '@dnipro_news' })).status, 201);
    const dn = await waitFor(async () => (await lena.get('/news')).body.channels.find((c) => c.username === 'dnipro_news'));
    assert.equal((await lena.post(`/news/${dn.id}/subscribe`)).status, 200);

    // приєднала телефон — там той самий канал і та сама підписка: його новини в стрічці
    const lena2 = await linkDevice(lena, np, 'Олена');
    await waitFor(async () => (await lena2.get('/feed')).body.items.some((p) => p.text === 'Світло дали'), { timeout: 30000 });
    assert.equal((await lena2.get('/server-info')).body.news, true, 'у меню телефона — «Новини»');

    // на телефоні — ще канал і відписка від першого: ноутбук дізнається, коли вони знову зустрінуться
    assert.equal((await lena2.post('/device/telegram', { username: 't.me/kyiv_news' })).status, 201);
    const dn2 = (await lena2.get('/news')).body.channels.find((c) => c.username === 'dnipro_news');
    assert.equal((await lena2.del(`/news/${dn2.id}/subscribe`)).status, 200);
    await waitFor(async () => {
      await lena.post('/p2p/sync');
      const list = (await lena.get('/news')).body.channels;
      return list.some((c) => c.username === 'kyiv_news') && list.find((c) => c.username === 'dnipro_news')?.subscribed === false;
    }, { timeout: 30000 });
    assert.ok(!(await lena.get('/feed')).body.items.some((p) => p.text === 'Світло дали'), 'відписалася — у стрічці ноутбука його вже немає');

    // прибраний на ноутбуці канал зникає й на телефоні
    assert.equal((await lena.del('/device/telegram/kyiv_news')).status, 200);
    await waitFor(async () => {
      await lena2.post('/p2p/sync');
      return !(await lena2.get('/device/telegram')).body.items.some((c) => c.username === 'kyiv_news');
    }, { timeout: 30000 });
    assert.ok((await lena2.get('/device/telegram')).body.items.some((c) => c.username === 'dnipro_news'), 'інший канал лишився');

    // телефон зі старою версією забрав лист про канали, не зрозумівши його (тут — стерли все про канали),
    // а потім оновився: після запуску він сам питає ноутбук, які канали, і отримує їх знову
    await np.stop();
    const db = new DatabaseSync(path.join(np.dataDir, 'zdybanka.db'));
    db.exec("DELETE FROM tg_channels; DELETE FROM p2p_tg; DELETE FROM settings WHERE key LIKE 'p2p_tg_told:%'");
    // порожньо — перевіряємо до запуску: щойно запущений телефон одразу питає ноутбук і може відновити канали
    // ще до першого запиту тесту
    assert.equal(db.prepare('SELECT COUNT(*) AS n FROM tg_channels').get().n, 0);
    db.close();
    const np2 = await restart(np, env);
    const lena3 = Object.assign(client(np2.base, lena2.token), { user: lena2.user });
    await waitFor(async () => {
      await lena.post('/p2p/sync');
      await lena3.post('/p2p/sync');
      return (await lena3.get('/device/telegram')).body.items.some((c) => c.username === 'dnipro_news');
    }, { timeout: 30000 });

    // канал дописали в базу ноутбука повз налаштування (листа телефону тоді не було): після запуску ноутбук бачить,
    // що список каналів не такий, як він востаннє надсилав, і шле його телефону знову
    await nl.stop();
    const ldb = new DatabaseSync(path.join(nl.dataDir, 'zdybanka.db'));
    ldb.prepare('INSERT INTO tg_channels(username, added_at) VALUES (?, ?)').run('lviv_news', Math.floor(Date.now() / 1000));
    ldb.close();
    const nl2 = await restart(nl, env);
    const lenaL = Object.assign(client(nl2.base, lena.token), { user: lena.user });
    await waitFor(async () => {
      await lenaL.post('/p2p/sync');
      await lena3.post('/p2p/sync');
      return (await lena3.get('/device/telegram')).body.items.some((c) => c.username === 'lviv_news');
    }, { timeout: 30000 });

    // канал дописали в базу, не перезапускаючи ноутбук: звичайна перевірка — раз на 10 хвилин, а
    // «Синхронізувати пристрої» розказує телефону одразу
    pages.odesa_news = tgPage({ username: 'odesa_news', title: 'Новини Одеси', posts: [{ id: 1, date, html: 'Море спокійне' }] });
    const ldb2 = new DatabaseSync(path.join(nl2.dataDir, 'zdybanka.db'));
    ldb2.prepare('INSERT INTO tg_channels(username, added_at) VALUES (?, ?)').run('odesa_news', Math.floor(Date.now() / 1000));
    ldb2.close();
    const forced = await lenaL.post('/p2p/devices/sync');
    assert.equal(forced.status, 200, JSON.stringify(forced.body));
    assert.equal(forced.body.near, 1, 'телефон поруч');
    await waitFor(async () => {
      await lena3.post('/p2p/sync');
      return (await lena3.get('/device/telegram')).body.items.some((c) => c.username === 'odesa_news');
    }, { timeout: 20000 });
  } finally {
    tg.close();
  }
});

/** Один рядок з бази вузла (лише читання). */
function dbRow(node, sql, ...args) {
  const d = new DatabaseSync(path.join(node.dataDir, 'zdybanka.db'), { readOnly: true });
  try {
    return d.prepare(sql).get(...args);
  } finally {
    d.close();
  }
}

test('свої пристрої: старий чи дублікат можна прибрати — для решти його більше немає', async () => {
  const [na, np, nb] = await Promise.all([startNode('Ані'), startNode('Аніного телефона', { DEVICE_NAME: 'Телефон Ані' }), startNode('Бориса')]);
  const anya = await na.register('anya', 'Аня', 'Бондар');
  const borys = await nb.register('borys', 'Борис', 'Гончар');
  await anya.post('/p2p/connect', { address: nb.base });
  const { remoteOnA: borysOnA, remoteOnB: anyaOnB } = await befriend(anya, borys);
  const person = (await nearbyPerson(borys, 'Аня')).id;
  const anya2 = await linkDevice(anya, np, 'Аня');

  // з телефона — допис: він доходить і до ноутбука, і до Бориса; обидва знають телефон
  await waitFor(async () => (await anya2.get('/me')).body.user.first_name === 'Аня', { timeout: 30000 });
  await anya2.post('/wall', form({ text: 'Запис з телефона' }));
  await waitFor(async () => (await borys.get('/feed')).body.items.some((p) => p.text === 'Запис з телефона'), { timeout: 60000 });
  const phone = await waitFor(async () => (await anya.get('/p2p/nearby')).body.devices.find((d) => !d.self));
  assert.equal(phone.name, 'Телефон Ані');
  const devices = await anya.get('/p2p/devices');
  assert.equal(devices.body.devices.find((d) => !d.self).dev, phone.dev);
  assert.ok(!(await borys.get('/p2p/devices')).body.devices.some((d) => d.dev === phone.dev));
  assert.ok(phone.since > 0 && phone.last >= phone.since, JSON.stringify(phone));
  await waitFor(() => dbRow(nb, 'SELECT COUNT(*) AS n FROM p2p_journals WHERE id = ?', person).n === 2, { timeout: 30000 });

  // телефон зник (скажімо, застосунок перевстановили), а лист для нього з ноутбука чекає
  await np.stop();
  await anya.post(`/messages/${borysOnA}`, { text: 'Телефон вимкнено' });
  await waitFor(() => dbRow(na, 'SELECT COUNT(*) AS n FROM p2p_mail_devs WHERE dev = ? AND acked = 0', phone.dev).n > 0, { timeout: 30000 });

  // себе, невідомий і чужий пристрій прибрати не можна
  const self = (await anya.get('/p2p/nearby')).body.devices.find((d) => d.self);
  assert.equal((await anya.del(`/p2p/devices/${self.dev}`)).status, 400, 'себе — ні');
  assert.equal((await anya.del(`/p2p/devices/${'A'.repeat(43)}`)).status, 404);
  const borysDev = dbRow(na, 'SELECT dev FROM p2p_journals WHERE id != ? LIMIT 1', person).dev;
  assert.equal((await anya.del(`/p2p/devices/${borysDev}`)).status, 404, 'пристрій друга — ні');

  const gone = await anya.del(`/p2p/devices/${phone.dev}`);
  assert.equal(gone.status, 200, JSON.stringify(gone.body));
  assert.deepEqual((await anya.get('/p2p/nearby')).body.devices.map((d) => d.dev), [self.dev], 'у списку лишився сам ноутбук');
  assert.equal((await anya.del(`/p2p/devices/${phone.dev}`)).status, 404, 'вдруге — уже немає');
  // лист на телефон більше не чекає
  assert.equal(dbRow(na, 'SELECT COUNT(*) AS n FROM p2p_mail_devs WHERE dev = ?', phone.dev).n, 0);
  assert.equal(dbRow(na, "SELECT COUNT(*) AS n FROM p2p_mail WHERE k = 'sync' AND done_at = 0").n, 0);
  const upto = dbRow(na, 'SELECT upto FROM p2p_removed WHERE dev = ?', phone.dev).upto;
  assert.ok(upto >= 2, `до прибирання від телефона вже були записи (${upto})`);
  // Борис дізнається з журналу ноутбука
  await waitFor(() => dbRow(nb, 'SELECT COUNT(*) AS n FROM p2p_removed WHERE dev = ? AND person = ?', phone.dev, person).n === 1, { timeout: 30000 });

  // телефон повертається й пише ще: ні ноутбук, ні Борис його не пускають і нового з нього не беруть
  const np2 = await restart(np, { DEVICE_NAME: 'Телефон Ані' });
  const anya3 = Object.assign(client(np2.base, anya2.token), { user: anya2.user });
  assert.equal((await anya3.post('/wall', form({ text: 'Після прибирання' }))).status, 201);
  await anya3.post('/p2p/connect', { address: nb.base });
  await waitFor(async () => {
    await anya3.post('/p2p/sync');
    const peers = (await anya3.get('/p2p/nearby')).body.peers;
    return [na.base, nb.base].every((base) => /прибрано/.test(peers.find((p) => p.base === base)?.error || ''));
  }, { timeout: 30000 });
  // а сам телефон дізнається про це з відмови — у ній запис ноутбука про прибирання: «Мої пристрої» про це скажуть
  const mine = (await anya3.get('/p2p/nearby')).body.devices;
  assert.deepEqual(mine.filter((d) => d.self).map((d) => d.removed), [true], JSON.stringify(mine));
  assert.equal((await anya3.del(`/p2p/devices/${self.dev}`)).status, 409, 'прибраний інших уже не прибирає');
  // ноутбук і Борис самі забирають у телефона — журнал далі межі не береться
  await anya.post('/p2p/connect', { address: np2.base });
  await borys.post('/p2p/connect', { address: np2.base });
  await Promise.all([anya.post('/p2p/sync'), borys.post('/p2p/sync')]);
  assert.equal(dbRow(na, 'SELECT seq FROM p2p_journals WHERE dev = ?', phone.dev).seq, upto);
  assert.ok(dbRow(nb, 'SELECT seq FROM p2p_journals WHERE dev = ?', phone.dev).seq <= upto);
  const wall = (await anya.get('/wall', { owner_id: anya.user.id })).body.items.map((p) => p.text);
  assert.ok(wall.includes('Запис з телефона'), 'уже отримане лишається');
  assert.ok(!wall.includes('Після прибирання'));
  const feed = (await borys.get('/feed')).body.items.map((p) => p.text);
  assert.ok(feed.includes('Запис з телефона') && !feed.includes('Після прибирання'), JSON.stringify(feed));
  assert.equal((await anya.get('/p2p/nearby')).body.devices.length, 1);
  const near = (await anya.get('/p2p/nearby')).body.peers.flatMap((p) => p.people).find((x) => x.dev === phone.dev);
  assert.equal(near?.status, 'removed', 'поруч — як прибраний пристрій, а не «ваш пристрій»');

  // лист Бориса шифрується лише для ноутбука (ноутбук вимкнено — лист чекає в Бориса)
  await na.stop();
  const msg = await borys.post(`/messages/${anyaOnB}`, { text: 'Лише на ноутбук' });
  assert.equal(msg.status, 201, JSON.stringify(msg.body));
  const env = await waitFor(() => {
    const r = dbRow(nb, "SELECT body FROM p2p_mail WHERE k = 'msg' AND own = 1 AND body != '' ORDER BY created_at DESC, rowid DESC LIMIT 1");
    return r && JSON.parse(r.body);
  }, { timeout: 30000 });
  assert.deepEqual(Object.keys(env.keys), [self.dev]);

  assert.equal(nb.stderr().match(/P2P: .*(не вдалося|не записа|не розшифр)/g), null, nb.stderr());
});

async function restart(node, extraEnv = {}) {
  const port = Number(new URL(node.base).port);
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: node.dataDir, TELEGRAM: '0', MEDIA_COMPRESS: '0', P2P_DISCOVERY: '0', ...extraEnv },
    stdio: 'ignore',
  });
  await waitFor(() => fetch(`${node.base}/api/server-info`).then((r) => r.ok, () => false), { timeout: 20000 });
  const n = { ...node, proc, stop: async () => { if (proc.exitCode === null) { const g = new Promise((r) => proc.once('exit', r)); proc.kill(); await g; } } };
  nodes.push(n);
  return n;
}

test('відео й музика: опис у журналі, файл за хешем (великий — у фоні), допис із вкладеннями, відео в листі', async () => {
  // відео й музику друзів обидва вузли забирають самі (так налаштовано)
  const [na, nb] = await Promise.all([startNode('Олі', { P2P_AUTO_MEDIA: '1' }), startNode('Петра', { P2P_AUTO_MEDIA: '1' })]);
  const olia = await na.register('olia', 'Оля', 'Бондар');
  const petro = await nb.register('petro', 'Петро', 'Гнатюк');
  // відео й трек ще до знайомства — друг отримає й їх
  const clip = crypto.randomBytes(300 * 1024);
  const cover = png(32, 18, () => [10, 200, 90]);
  const v1 = await olia.post('/videos', form({ video: file('hike.mp4', clip, 'video/mp4'), thumb: file('c.png', cover, 'image/png'), title: 'Похід на Говерлу', duration: 12 }));
  assert.equal(v1.status, 201, JSON.stringify(v1.body));
  const tune = wav(1);
  const a1 = await olia.post('/audio', form({ audio: file('Гурт - Пісня.wav', tune, 'audio/wav'), duration: 1, album: 'Перший', track_no: 3 }));
  assert.equal(a1.status, 201, JSON.stringify(a1.body));

  await petro.post('/p2p/connect', { address: na.base.replace('http://', '') });
  const { remoteOnA: oliaId, remoteOnB: petroId } = await befriend(petro, olia);

  // відео Олі в Петра: той самий файл і обкладинка
  const vid = await waitFor(async () => (await petro.get('/videos', { user_id: oliaId })).body.items.find((v) => v.title === 'Похід на Говерлу' && v.status === 'ready' && v));
  assert.equal(vid.duration, 12);
  assert.deepEqual(await bytes(nb, vid.url), clip, 'відео дійшло ціле');
  assert.deepEqual(await bytes(nb, vid.thumb), cover);
  // трек Олі — в її музиці на вузлі Петра
  const track = await waitFor(async () => (await petro.get('/audio', { user_id: oliaId })).body.items.find((a) => a.title === 'Пісня' && a.status === 'ready' && a));
  assert.equal(track.artist, 'Гурт');
  assert.deepEqual(await bytes(nb, track.url), tune);
  // Петро додає трек собі — Оля бачить його в музиці Петра
  assert.equal(track.album, 'Перший');
  assert.equal(track.track_no, 3);
  await olia.patch(`/audio/${a1.body.id}`, { album: 'Оновлений' });
  await waitFor(async () => (await petro.get('/audio', { user_id: oliaId })).body.items.some((a) => a.album === 'Оновлений'));
  await petro.post(`/audio/${track.id}/add`);
  await waitFor(async () => (await olia.get('/audio', { user_id: petroId })).body.items.some((a) => a.id === a1.body.id));

  // велике відео (більше 8 МБ) іде у фоні й після допису з ним
  const big = crypto.randomBytes(9 * 1024 * 1024 + 123);
  const v2 = await olia.post('/videos', form({ video: file('big.mp4', big, 'video/mp4'), title: 'Велике відео' }));
  assert.equal(v2.status, 201);
  const wall = await olia.post('/wall', form({ text: 'Дивіться!', video_id: v2.body.id, audio_id: a1.body.id }));
  assert.equal(wall.status, 201, JSON.stringify(wall.body));
  const post = await waitFor(async () => (await petro.get('/feed')).body.items.find((p) => p.text === 'Дивіться!' && p.video && p.audio && p));
  assert.equal(post.video.title, 'Велике відео');
  assert.equal(post.audio.id, track.id, 'той самий трек, а не копія');
  const bigVid = await waitFor(async () => {
    const r = await petro.get(`/videos/${post.video.id}`);
    return r.body.status === 'ready' && r.body;
  }, { timeout: 60000 });
  assert.deepEqual(await bytes(nb, bigVid.url), big, 'велике відео дійшло ціле');

  // коментар до відео від Петра — в Олі
  await petro.post('/comments', { type: 'video', id: vid.id, text: 'Краса!' });
  await waitFor(async () => (await olia.get(`/videos/${v1.body.id}`)).body.comments.some((c) => c.text === 'Краса!'));
  // Оля перейменовує відео й видаляє його — у Петра теж, разом із файлом
  await olia.patch(`/videos/${v1.body.id}`, { title: 'Говерла, 2061 м' });
  await waitFor(async () => (await petro.get(`/videos/${vid.id}`)).body.title === 'Говерла, 2061 м');
  const clipFile = p2pFiles(nb).find((f) => f.endsWith('.mp4') && fs.statSync(path.join(nb.dataDir, 'uploads', 'p2p', f)).size === clip.length);
  assert.ok(clipFile);
  await olia.del(`/videos/${v1.body.id}`);
  await waitFor(async () => (await petro.get(`/videos/${vid.id}`)).status === 404);
  assert.ok(!p2pFiles(nb).includes(clipFile), 'файл видаленого відео прибрано');

  // відео в листі: Петро надсилає Олі файл, вона отримує його розшифрованим
  const film = crypto.randomBytes(200 * 1024);
  const msg = await petro.post(`/messages/${oliaId}`, form({ text: 'Тримай', video: file('f.mp4', film, 'video/mp4'), thumb: file('t.png', cover, 'image/png') }));
  assert.equal(msg.status, 201, JSON.stringify(msg.body));
  const inbox = await waitFor(async () => (await olia.get(`/messages/${petroId}`)).body.items.find((m) => m.text === 'Тримай' && m.media?.status === 'ready' && m));
  assert.equal(inbox.media.kind, 'video');
  assert.ok(inbox.media.thumb, 'обкладинка в листі');
  assert.deepEqual(await bytes(na, inbox.media.url), film, 'відео з листа ціле');
  await waitFor(async () => (await petro.get(`/messages/${oliaId}`)).body.items.find((m) => m.id === msg.body.id).delivery === 'done');
  await waitFor(() => !p2pFiles(nb).some((f) => f.endsWith('.enc')));
  // трек із «Моєї музики» — теж файлом
  const share = await olia.post(`/messages/${petroId}`, { audio_id: a1.body.id });
  assert.equal(share.status, 201, JSON.stringify(share.body));
  const sharedSong = await waitFor(async () => (await petro.get(`/messages/${oliaId}`)).body.items.find((m) => m.media?.name === 'Гурт — Пісня' && m.media.status === 'ready' && m));
  assert.deepEqual(await bytes(nb, sharedSong.media.url), tune);

  // Оля видаляє трек — у її музиці на вузлі Петра його вже немає, але Петро додав його собі, тож у нього лишається
  await olia.del(`/audio/${a1.body.id}`);
  await waitFor(async () => !(await petro.get('/audio', { user_id: oliaId })).body.items.length);
  assert.ok((await petro.get('/audio')).body.items.some((a) => a.id === track.id));
  assert.equal(na.stderr().match(/P2P: .*(не вдалося|не записа|не розшифр)/g), null, na.stderr());
  assert.equal(nb.stderr().match(/P2P: .*(не вдалося|не записа|не розшифр)/g), null, nb.stderr());
});

test('зі стисненням: друзям іде вже стиснений файл, а допис і лист чекають на нього', { skip: hasFfmpeg ? false : 'ffmpeg не встановлено' }, async () => {
  const [na, nb] = await Promise.all([startNode('Ірини', { MEDIA_COMPRESS: '1', P2P_AUTO_MEDIA: '1' }), startNode('Максима', { MEDIA_COMPRESS: '1', P2P_AUTO_MEDIA: '1' })]);
  const iryna = await na.register('iryna', 'Ірина');
  const maksym = await nb.register('maksym', 'Максим');
  await iryna.post('/p2p/connect', { address: nb.base });
  const { remoteOnA: maksymId, remoteOnB: irynaId } = await befriend(iryna, maksym);

  // важке відео 1080p: допис з ним іде друзям, лише коли сервер стисне відео до 360p
  const src = await video('raw.mp4', ['-vf', 'scale=1920:1080', '-c:v', 'libx264', '-crf', '5', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
  const up = await iryna.post('/videos', form({ video: file('Дача.mp4', src, 'video/mp4'), title: 'Дача' }));
  assert.equal(up.body.status, 'queued');
  await iryna.post('/wall', form({ text: 'Літо на дачі', video_id: up.body.id }));
  // голосове в листі — теж після стиснення (WAV → M4A)
  const msg = await iryna.post(`/messages/${maksymId}`, form({ audio: file('voice.wav', wav(3), 'audio/wav'), name: 'Голосове' }));
  assert.equal(msg.status, 201, JSON.stringify(msg.body));
  assert.equal(msg.body.delivery, 'wait');

  const post = await waitFor(async () => (await maksym.get('/feed')).body.items.find((p) => p.text === 'Літо на дачі' && p.video && p), { timeout: 60000 });
  const mine = await waitFor(async () => {
    const r = await iryna.get(`/videos/${up.body.id}`);
    return r.body.status === 'ready' && r.body;
  });
  const theirs = await waitFor(async () => {
    const r = await maksym.get(`/videos/${post.video.id}`);
    return r.body.status === 'ready' && r.body;
  }, { timeout: 60000 });
  const got = await bytes(nb, theirs.url);
  assert.ok(got.length < src.length, `друг отримав стиснене відео: ${got.length} байт замість ${src.length}`);
  assert.deepEqual(got, await bytes(na, mine.url));
  assert.ok(theirs.thumb, 'з обкладинкою, яку зробив сервер');

  const voice = await waitFor(async () => (await maksym.get(`/messages/${irynaId}`)).body.items.find((m) => m.media?.name === 'Голосове' && m.media.status === 'ready' && m), { timeout: 60000 });
  assert.match(voice.media.url, /\.m4a$/);
  const sentVoice = (await iryna.get(`/messages/${maksymId}`)).body.items.find((m) => m.id === msg.body.id);
  assert.deepEqual(await bytes(nb, voice.media.url), await bytes(na, sentVoice.media.url));
  // у журналі Ірини відео одне: без проміжного «сирого» файлу
  assert.equal((await maksym.get('/videos', { user_id: irynaId })).body.count, 1);
});

test('реакції на фото друга доходять до нього, хоч адресу знає лише той, хто реагує', async () => {
  const [na, nb] = await Promise.all([startNode('Дмитра'), startNode('Олексія')]);
  const dmytro = await na.register('dmytro', 'Дмитро', 'Мельничук');
  const oleksii = await nb.register('oleksii', 'Олексій', 'Поляков');
  await oleksii.post('/p2p/connect', { address: na.base }); // Дмитро адреси Олексія не знає
  await befriend(oleksii, dmytro);
  const posted = await dmytro.post('/wall', form({ text: 'Моє фото', photo: file('d.png', png(40, 30), 'image/png'), width: 40, height: 30 }));
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  const post = await waitFor(async () => (await oleksii.get('/feed')).body.items.find((p) => p.text === 'Моє фото'));
  // Олексій обирає одну реакцію, потім іншу
  for (const reaction of ['😂', '🔥']) {
    const r = await oleksii.post('/likes', { type: 'post', id: post.id, reaction });
    assert.equal(r.body.reaction, reaction, JSON.stringify(r.body));
  }
  const seen = await waitFor(async () => {
    const r = (await dmytro.get(`/posts/${posted.body.id}`)).body;
    return r.reactions?.some((x) => x.emoji === '🔥') && r;
  }, { timeout: 30000 });
  assert.deepEqual(seen.reactions, [{ emoji: '🔥', count: 1 }]);
  assert.equal(seen.likes, 1);
});

test('реакція з другого свого пристрою (телефона) доходить до друга, хоч знайомилися з ноутбука', async () => {
  const [mac, phone, nd] = await Promise.all([startNode('Олексія-мак'), startNode('Олексія-телефон'), startNode('Дмитра2')]);
  const oleksii = await mac.register('oleksii', 'Олексій', 'Поляков');
  oleksii.node = mac;
  const dmytro = await nd.register('dmytro', 'Дмитро', 'Мельничук');
  await oleksii.post('/p2p/connect', { address: nd.base });
  await befriend(oleksii, dmytro);
  const onPhone = await linkDevice(oleksii, phone, 'Олексій');
  // друг уже на телефоні Олексія; ноутбук вимкнено — далі лише телефон і Дмитро
  await waitFor(async () => (await onPhone.get(`/users/${onPhone.user.id}/friends`)).body.items?.some((u) => u.first_name === 'Дмитро'), { timeout: 30000 });
  await mac.stop();
  await onPhone.post('/p2p/connect', { address: nd.base });
  const posted = await dmytro.post('/wall', form({ text: 'Фото з телефона', photo: file('d.png', png(40, 30), 'image/png'), width: 40, height: 30 }));
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  const post = await waitFor(async () => (await onPhone.get('/feed')).body.items.find((p) => p.text === 'Фото з телефона'), { timeout: 30000 });
  const r = await onPhone.post('/likes', { type: 'post', id: post.id, reaction: '😂' });
  assert.equal(r.body.reaction, '😂', JSON.stringify(r.body));
  const seen = await waitFor(async () => {
    const x = (await dmytro.get(`/posts/${posted.body.id}`)).body;
    return x.reactions?.length && x;
  }, { timeout: 30000 });
  assert.deepEqual(seen.reactions, [{ emoji: '😂', count: 1 }]);
});

test('зв’язок лише в один бік: друг до мене не достукується, а мої реакції, коментарі й повідомлення до нього доходять', async () => {
  // вузол Олексія слухає лише ::1, а з’єднується з Дмитром через 127.0.0.1 — Дмитро до нього не достукається,
  // як телефон, до якого інший телефон у мережі не може з’єднатися
  const [nd, no] = await Promise.all([startNode('Дмитра3'), startNode('Олексія3', { HOST: '::1' })]);
  const port = Number(new URL(no.base).port);
  assert.equal(await fetch(`http://127.0.0.1:${port}/api/server-info`).then(() => 'так', () => 'ні'), 'ні', 'Дмитро не бачить вузла Олексія');
  const dmytro = await nd.register('dmytro', 'Дмитро', 'Мельничук');
  const oleksii = await no.register('oleksii', 'Олексій', 'Поляков');
  await oleksii.post('/p2p/connect', { address: nd.base });
  // нове Дмитра Олексій забирає, щойно Дмитро скаже про нього у відповідь на /p2p/wait
  const { remoteOnA: dmytroId, remoteOnB: oleksiiId } = await befriend(oleksii, dmytro);
  const posted = await dmytro.post('/wall', form({ text: 'Фото після реєстрації', photo: file('d.png', png(40, 30), 'image/png'), width: 40, height: 30 }));
  assert.equal(posted.status, 201, JSON.stringify(posted.body));
  const post = await waitFor(async () => (await oleksii.get('/feed')).body.items.find((p) => p.text === 'Фото після реєстрації'), { timeout: 3000 });

  assert.equal((await oleksii.post('/likes', { type: 'post', id: post.id, reaction: '🔥' })).body.reaction, '🔥');
  assert.equal((await oleksii.post('/comments', { type: 'post', id: post.id, text: 'Гарне фото!' })).status, 201);
  const sent = await waitFor(async () => {
    const r = await oleksii.post(`/messages/${dmytroId}`, { text: 'Бачив мою реакцію?' });
    return r.status === 201 && r.body;
  });
  assert.equal(sent.delivery, 'wait');

  const seen = await waitFor(async () => {
    const r = (await dmytro.get(`/posts/${posted.body.id}`)).body;
    return r.reactions?.length && r.comments?.length && r;
  }, { timeout: 3000 });
  assert.deepEqual(seen.reactions, [{ emoji: '🔥', count: 1 }]);
  assert.equal(seen.comments[0].text, 'Гарне фото!');
  const chat = await waitFor(async () => {
    const r = (await dmytro.get(`/messages/${oleksiiId}`)).body;
    return r.items?.length && r;
  }, { timeout: 3000 });
  assert.equal(chat.items.at(-1).text, 'Бачив мою реакцію?');
  // і навпаки: Дмитро до Олексія не достукується, а відповідь і «доставлено» все одно приходять за секунди
  await waitFor(async () => (await oleksii.get(`/messages/${dmytroId}`)).body.items.at(-1).delivery === 'done', { timeout: 3000 });
  assert.equal((await dmytro.post(`/messages/${oleksiiId}`, { text: 'Бачив, дякую!' })).status, 201);
  await waitFor(async () => (await oleksii.get(`/messages/${dmytroId}`)).body.items.some((m) => m.text === 'Бачив, дякую!'), { timeout: 3000 });
});

test('годинник на пристрої друга поспішає на 3 години: знайомство, повідомлення й дописи працюють, «майбутнього» в стрічці немає', async () => {
  const shifted = { NODE_OPTIONS: `--import=${new URL('./clock-shift.mjs', import.meta.url).href}`, CLOCK_SHIFT_MS: String(3 * 3600 * 1000) };
  const [na, nb] = await Promise.all([startNode('Ані'), startNode('Бориса', shifted)]);
  const anya = await na.register('anya', 'Аня', 'Коваль');
  const borys = await nb.register('borys', 'Борис', 'Ткач');
  await anya.post('/p2p/connect', { address: nb.base });
  const { remoteOnA: borysId, remoteOnB: anyaId } = await befriend(anya, borys);
  assert.equal((await anya.post(`/messages/${borysId}`, { text: 'Котра в тебе година?' })).status, 201);
  await waitFor(async () => (await borys.get(`/messages/${anyaId}`)).body.items?.some((m) => m.text === 'Котра в тебе година?'), { timeout: 3000 });
  assert.equal((await borys.post(`/messages/${anyaId}`, { text: 'Вже вечір' })).status, 201);
  await waitFor(async () => (await anya.get(`/messages/${borysId}`)).body.items?.some((m) => m.text === 'Вже вечір'), { timeout: 3000 });
  await borys.post('/wall', form({ text: 'Допис з поспішним годинником' }));
  const post = await waitFor(async () => (await anya.get('/feed')).body.items.find((p) => p.text === 'Допис з поспішним годинником'), { timeout: 3000 });
  assert.ok(post.created_at <= Math.floor(Date.now() / 1000) + 1, 'допис не «з майбутнього»');
});

test('аватарка з готового фото доходить до друга, а видалили це фото — зникає і в нього', async () => {
  const [na, nb] = await Promise.all([startNode('Аватарка-А'), startNode('Аватарка-Б')]);
  const anna = await na.register('anna', 'Анна');
  const bohdan = await nb.register('bohdan', 'Богдан');
  await anna.post('/p2p/connect', { address: nb.base });
  const { remoteOnB: annaId } = await befriend(anna, bohdan);
  const avatar = async () => (await bohdan.get(`/users/${annaId}`)).body.avatar;

  // 1. Фото з альбому: у журналі його не було
  const album = (await anna.post('/albums', { title: 'Портрети' })).body;
  const f = new FormData();
  f.append('photos', file('me.png', png(32, 32, () => [40, 90, 160]), 'image/png'));
  const photo = (await anna.post(`/albums/${album.id}/photos`, f)).body.items[0];
  assert.equal((await anna.post(`/photos/${photo.id}/avatar`)).status, 200);
  const first = await waitFor(avatar);

  // 2. Фото з допису: у друга воно вже є — та сама фотографія, без копії
  const post = (await anna.post('/wall', form({ text: 'Нова зачіска', photo: file('new.png', png(40, 30), 'image/png'), width: 40, height: 30 }))).body;
  const onB = await waitFor(async () => (await bohdan.get(`/wall?owner_id=${annaId}`)).body.items[0]);
  const photos = async () => (await bohdan.get(`/users/${annaId}`)).body.counters.photos;
  const count = await photos();
  await anna.post(`/photos/${post.photo.id}/avatar`);
  const second = await waitFor(async () => {
    const a = await avatar();
    return a !== first && a;
  });
  assert.equal(second, onB.photo.url);
  assert.equal(await photos(), count);

  // 3. Знову фото з альбому, а тоді фото видалено
  await anna.post(`/photos/${photo.id}/avatar`);
  await waitFor(async () => (await avatar()) === first);
  assert.equal((await anna.del(`/photos/${photo.id}`)).status, 200);
  await waitFor(async () => (await avatar()) === null);
});

test('обкладинка й закріплений допис доходять до друга; прибрані — зникають і в нього', async () => {
  const [na, nb] = await Promise.all([startNode('Обкладинка-А'), startNode('Обкладинка-Б')]);
  const anna = await na.register('anna', 'Анна');
  const bohdan = await nb.register('bohdan', 'Богдан');
  await anna.post('/p2p/connect', { address: nb.base });
  const { remoteOnB: annaId } = await befriend(anna, bohdan);
  const profile = async () => (await bohdan.get(`/users/${annaId}`)).body;
  const image = async (url) => {
    const r = await fetch(nb.base + url);
    return r.status === 200 ? Buffer.from(await r.arrayBuffer()).length : 0;
  };

  // 1. Фото з альбому: його в журналі не було, тож іде разом з обкладинкою
  const album = (await anna.post('/albums', { title: 'Гори' })).body;
  const f = new FormData();
  f.append('photos', file('mountains.png', png(64, 32, () => [40, 90, 160]), 'image/png'));
  const photo = (await anna.post(`/albums/${album.id}/photos`, f)).body.items[0];
  const style = { backdrop: 'night', frame: 'iris', position: 19 };
  assert.equal((await anna.put('/me/cover', { photo_id: photo.id, style })).status, 200);
  const cover = await waitFor(async () => (await profile()).cover);
  assert.deepEqual((await profile()).style, style);
  assert.ok(await waitFor(() => image(cover)), 'файл обкладинки доступний у Богдана');

  // 2. Фото з допису: у друга воно вже є — та сама фотографія, без копії. І допис закріплено
  const withPhoto = (await anna.post('/wall', form({ text: 'Зі сходження', photo: file('top.png', png(40, 30), 'image/png'), width: 40, height: 30 }))).body;
  await anna.post('/wall', form({ text: 'Новіший допис' }));
  assert.equal((await anna.put('/me/cover', { photo_id: withPhoto.photo.id })).status, 200);
  assert.equal((await anna.put('/me/pin', { post_id: withPhoto.id })).status, 200);
  const shared = await waitFor(async () => {
    const p = await profile();
    return p.cover && p.cover !== cover && p;
  });
  const wallOnB = async () => (await bohdan.get(`/wall?owner_id=${annaId}`)).body.items;
  const first = await waitFor(async () => {
    const items = await wallOnB();
    return items[0]?.pinned && items[0];
  });
  assert.equal(first.text, 'Зі сходження');
  assert.equal(shared.cover, first.photo.url, 'обкладинка — те саме фото, що в дописі');
  const before = (await bohdan.get(`/users/${annaId}`)).body.counters.photos;

  // 3. Прибрала обкладинку й відкріпила допис — у Богдана так само
  assert.equal((await anna.put('/me/cover', { photo_id: null })).status, 200);
  assert.equal((await anna.put('/me/pin', { post_id: null })).status, 200);
  await waitFor(async () => (await profile()).cover === null);
  assert.deepEqual((await profile()).style, { ...style, position: 50 });
  await waitFor(async () => !(await wallOnB()).some((p) => p.pinned));
  assert.equal((await wallOnB())[0].text, 'Новіший допис');
  assert.equal((await bohdan.get(`/users/${annaId}`)).body.counters.photos, before, 'зайвих фото не з’явилося');
});

test('обкладинку обрали ще в старій версії, коли вона не йшла друзям, — після оновлення вона дійде сама', async () => {
  const [na, nb] = await Promise.all([startNode('Стара-обкладинка-А'), startNode('Стара-обкладинка-Б')]);
  const anna = await na.register('anna', 'Анна');
  const bohdan = await nb.register('bohdan', 'Богдан');
  await anna.post('/p2p/connect', { address: nb.base });
  const { remoteOnB: annaId } = await befriend(anna, bohdan);
  const album = (await anna.post('/albums', { title: 'Море' })).body;
  const f = new FormData();
  f.append('photos', file('sea.png', png(64, 32, () => [10, 120, 200]), 'image/png'));
  const photo = (await anna.post(`/albums/${album.id}/photos`, f)).body.items[0];
  // так обкладинку записувала стара версія: лише у своїй базі, без запису в журналі
  await na.stop();
  const db = new DatabaseSync(path.join(na.dataDir, 'zdybanka.db'));
  db.prepare('INSERT INTO profile_layout(user_id, cover_id) VALUES (?, ?)').run(anna.user.id, photo.id);
  db.close();
  const restarted = await restart(na);
  await anna.post('/p2p/connect', { address: nb.base });
  const cover = await waitFor(async () => (await bohdan.get(`/users/${annaId}`)).body.cover);
  // Запис профілю може прийти з журналом раніше за сам файл.
  const received = await waitFor(async () => {
    const response = await fetch(nb.base + cover);
    return response.status === 200 && Buffer.from(await response.arrayBuffer());
  });
  assert.deepEqual(received, await bytes(restarted, photo.url));
  await restarted.stop();
});

test('пристрій друга очистили: за тією ж адресою новий вузол — старого друга одразу немає поруч і він не «онлайн»', async () => {
  const nd = await startNode('Дмитра-старий');
  const no = await startNode('Олексія4');
  const oleksii = await no.register('oleksii', 'Олексій', 'Поляков');
  const old = await nd.register('dmytro', 'Дмитро', 'Мельничук');
  await oleksii.post('/p2p/connect', { address: nd.base });
  const { remoteOnA: oldId } = await befriend(oleksii, old);
  assert.equal((await oleksii.get(`/users/${oldId}`)).body.online, true);
  // той самий телефон (та сама адреса), але дані стерто: інший вузол, нова людина з тим самим ім’ям
  await nd.stop();
  const fresh = await startNode('Дмитра-новий', { PORT: String(new URL(nd.base).port) });
  const newDm = await fresh.register('dmytro', 'Дмитро', 'Мельничук');
  await oleksii.post('/p2p/connect', { address: fresh.base });
  const people = async () => (await oleksii.get('/p2p/nearby')).body.peers.flatMap((p) => p.people.filter((x) => x.first_name === 'Дмитро'));
  await waitFor(async () => (await people()).some((x) => x.status === 'none'));
  assert.deepEqual((await people()).map((x) => x.status), ['none'], 'поруч лише новий Дмитро');
  assert.equal((await oleksii.get(`/users/${oldId}`)).body.online, false, 'старий Дмитро — не в мережі');
  assert.equal((await oleksii.get(`/users/${oldId}`)).body.friend_status, 'friends', 'але лишається другом: його дописи й розмова на місці');
  assert.deepEqual((await oleksii.get('/friends/renewed')).body.items, [], 'з новим ще не друзі — пропонувати нічого');

  // подружилися з новим: старий профіль пропонуємо прибрати — у сповіщенні, у друзях і в розмові зі старим
  const ihor = await fresh.register('ihor', 'Ігор'); // ще одна людина на новому пристрої — її не чіпаємо
  const { remoteOnA: newId } = await befriend(oleksii, newDm);
  await befriend(oleksii, ihor);
  const renewed = await waitFor(async () => (await oleksii.get('/friends/renewed')).body.items[0]);
  assert.equal((await oleksii.get('/friends/renewed')).body.items.length, 1);
  assert.equal(renewed.old.id, oldId);
  assert.equal(renewed.renewed.id, newId);
  assert.equal(renewed.old.online, false);
  const notice = await waitFor(async () => (await oleksii.get('/notifications')).body.items.find((n) => n.type === 'friend_renewed'));
  assert.equal(notice.actor.id, newId);
  assert.equal(notice.object_id, oldId);
  assert.equal(notice.renewed, true);
  const chatOld = (await oleksii.get(`/messages/${oldId}`)).body.peer;
  assert.equal(chatOld.renewed_by?.id, newId, 'у розмові зі старим — посилання на новий профіль');
  assert.equal(chatOld.friend, true);
  assert.equal((await oleksii.get(`/messages/${newId}`)).body.peer.renewed_by, undefined);

  // «Це різні люди» — більше не пропонуємо, і повторного сповіщення немає
  assert.equal((await oleksii.post(`/friends/renewed/${oldId}/keep`, { renewed_id: newId })).status, 200);
  assert.deepEqual((await oleksii.get('/friends/renewed')).body.items, []);
  assert.equal((await oleksii.get('/notifications')).body.items.find((n) => n.type === 'friend_renewed').renewed, false);
  assert.equal((await oleksii.get(`/messages/${oldId}`)).body.peer.renewed_by, undefined);

  // прибрали старий: у друзях лише новий, а розмова зі старим лишилася й каже, що писати туди не можна
  assert.equal((await oleksii.del(`/friends/${oldId}`)).body.status, 'none');
  const friends = (await oleksii.get(`/users/${oleksii.user.id}/friends`)).body.items.map((u) => u.id);
  assert.ok(!friends.includes(oldId) && friends.includes(newId));
  assert.equal((await oleksii.get(`/messages/${oldId}`)).body.peer.friend, false);
  assert.equal((await oleksii.get('/notifications')).body.items.filter((n) => n.type === 'friend_renewed').length, 1, 'сповіщення одне');
});

test('обоє натиснули «Додати» одне одному в ту саму мить: стають друзями, і помилки ні в кого немає', async () => {
  // Аннин крок «відкрити число» затримано: Богдан за цей час устигає попросити її сам і перезаписати в себе її знайомство
  const slow = { NODE_OPTIONS: `--import=${new URL('./slow-fetch.mjs', import.meta.url).href}`, SLOW_FETCH_PATH: '/p2p/pair/reveal', SLOW_FETCH_MS: '1500' };
  const na = await startNode('Анни-разом', slow);
  const nb = await startNode('Богдана-разом');
  const anna = await na.register('anna', 'Анна');
  const bohdan = await nb.register('bohdan', 'Богдан');
  await anna.post('/p2p/connect', { address: nb.base });
  const [tb, ta] = await Promise.all([nearbyPerson(anna, 'Богдан'), nearbyPerson(bohdan, 'Анна')]);
  const fromAnna = anna.post('/p2p/request', { id: tb.id });
  await sleep(300); // Аннин перший крок уже в Богдана
  const rb = await bohdan.post('/p2p/request', { id: ta.id });
  assert.equal(rb.status, 200, JSON.stringify(rb.body));
  const ra = await fromAnna;
  assert.equal(ra.status, 200, `Анна: ${JSON.stringify(ra.body)}`);
  assert.equal(ra.body.status, 'friends', 'Богдан сам попросив Анну — тож її «Додати» означає «прийняти»');
  await waitFor(async () => (await anna.get(`/users/${ra.body.user_id}`)).body.friend_status === 'friends');
  await waitFor(async () => (await bohdan.get(`/users/${rb.body.user_id}`)).body.friend_status === 'friends');
  assert.deepEqual((await anna.get('/friends/requests')).body.incoming, []);
  assert.deepEqual((await bohdan.get('/friends/requests')).body.outgoing, [], 'у Богдана заявка теж закрилася');
});

test('розірвали дружбу й подружилися знову: друзі в обох, а не лише в того, хто просив', async () => {
  const [na, nv] = await Promise.all([startNode('Анни-знову'), startNode('Віри-знову')]);
  const anna = await na.register('anna', 'Анна');
  const vira = await nv.register('vira', 'Віра');
  await anna.post('/p2p/connect', { address: nv.base });
  const { remoteOnA: viraId, remoteOnB: annaId } = await befriend(anna, vira);
  const status = async (who, id) => (await who.get(`/users/${id}`)).body.friend_status;
  const both = async () => (await status(anna, viraId)) === 'friends' && (await status(vira, annaId)) === 'friends';

  // 1. Розірвала Анна, а тоді попросила знову. Віра її не прибирала — у її журналі Анна досі друг.
  // Записи Анни (і «розірвала», і новий допис) Віра отримує вже після нової заявки — давнє «розірвала» не стирає нової дружби
  assert.equal((await anna.del(`/friends/${viraId}`)).body.status, 'none');
  await waitFor(async () => (await status(vira, annaId)) === 'none');
  await anna.post('/wall', form({ text: 'Поки ми не друзі' }));
  const target = await nearbyPerson(anna, 'Віра');
  assert.equal((await anna.post('/p2p/request', { id: target.id })).status, 200);
  // Віра приймає, якщо встигне побачити заявку; дружба має стати взаємною й такою лишитися
  await waitFor(async () => {
    const incoming = (await vira.get('/friends/requests')).body.incoming.find((u) => u.id === annaId);
    if (incoming) await vira.post(`/friends/${annaId}`);
    return both();
  });
  await sleep(2000);
  assert.ok(await both(), 'через дві секунди — досі друзі в обох');
  await waitFor(async () => (await vira.get('/feed')).body.items.some((p) => p.text === 'Поки ми не друзі'));

  // 2. Тепер розірвала Віра. Нова заявка Анни мусить у Віри лишитися, доки та не прийме сама
  assert.equal((await vira.del(`/friends/${annaId}`)).body.status, 'none');
  await waitFor(async () => (await status(anna, viraId)) === 'none');
  assert.equal((await anna.post('/p2p/request', { id: target.id })).status, 200);
  await waitFor(async () => (await vira.get('/friends/requests')).body.incoming.some((u) => u.id === annaId));
  await sleep(2000);
  assert.ok((await vira.get('/friends/requests')).body.incoming.some((u) => u.id === annaId), 'заявка не зникла сама');
  assert.equal(await status(vira, annaId), 'incoming', 'без згоди Віри — ще не друзі');
  assert.equal((await vira.post(`/friends/${annaId}`)).body.status, 'friends');
  await waitFor(both);
  await sleep(2000);
  assert.ok(await both());
});

test('двоє друзів з однаковим ім’ям, і обидва поруч — це не «зареєструвався заново»', async () => {
  const [na, nb, nc] = [await startNode('Олексія5'), await startNode('Олени-1'), await startNode('Олени-2')];
  const me = await na.register('oleksii', 'Олексій');
  const first = await nb.register('olena', 'Олена', 'Коваль');
  const second = await nc.register('olena', 'Олена', 'Коваль');
  for (const n of [nb, nc]) await me.post('/p2p/connect', { address: n.base });
  const ids = [];
  for (const [friend, node] of [[first, nb], [second, nc]]) {
    const target = await waitFor(async () => (await me.get('/p2p/nearby')).body.peers.find((p) => p.base === node.base)?.people[0]);
    const req = await me.post('/p2p/request', { id: target.id });
    const incoming = await waitFor(async () => (await friend.get('/friends/requests')).body.incoming[0]);
    assert.equal((await friend.post(`/friends/${incoming.id}`)).body.status, 'friends');
    await waitFor(async () => (await me.get(`/users/${req.body.user_id}`)).body.friend_status === 'friends');
    ids.push(req.body.user_id);
  }
  assert.notEqual(ids[0], ids[1]);
  await sleep(1500);
  assert.deepEqual((await me.get('/friends/renewed')).body.items, []);
  assert.ok(!(await me.get('/notifications')).body.items.some((n) => n.type === 'friend_renewed'));
});

test('IPv6: сусід, що штовхнув нас з IPv6-адреси, теж стає сусідом — і забирає наше сам', async () => {
  const [na, nb] = await Promise.all([startNode('Олі6', { HOST: '::1' }), startNode('Петра6', { HOST: '::1' })]);
  const olia = await na.register('olia', 'Оля', 'Ковальчук');
  const petro = await nb.register('petro', 'Петро', 'Іваненко');
  await olia.post('/p2p/connect', { address: nb.base });
  // Петро адреси Олі не вводив: дізнався її з poke, хоч той прийшов з ::1
  await nearbyPerson(petro, 'Оля');
});

test('відео й музика друзів — лише на прохання, доки власник не ввімкне, щоб завантажувалися самі', async () => {
  const [na, nb] = await Promise.all([startNode('Лесі'), startNode('Тараса')]);
  const lesia = await na.register('lesia', 'Леся', 'Українка');
  const taras = await nb.register('taras', 'Тарас', 'Шевченко');
  await lesia.post('/p2p/connect', { address: nb.base });
  const { remoteOnA: tarasId } = await befriend(lesia, taras);
  const space = async () => (await lesia.get('/p2p/space')).body;
  assert.equal((await space()).auto, false, 'спершу пристрій сам не завантажує відео й музику друзів');

  const up = await taras.post('/videos', form({ video: file('Кобзар.mp4', crypto.randomBytes(200 * 1024), 'video/mp4'), title: 'Кобзар' }));
  assert.equal(up.status, 201, JSON.stringify(up.body));
  await taras.post('/audio', form({ audio: file('Тарас - Думи.wav', wav(1, 330), 'audio/wav'), duration: 1 }));
  await taras.post('/audio', form({ audio: file('Тарас - Заповіт.wav', wav(1, 550), 'audio/wav'), duration: 1 }));
  const vid = async (title) => (await lesia.get('/videos', { user_id: tarasId })).body.items.find((v) => v.title === title);
  const track = async (title) => (await lesia.get('/audio', { user_id: tarasId })).body.items.find((a) => a.title === title);
  const v = await waitFor(() => vid('Кобзар'));
  assert.equal(v.status, 'fetch');
  assert.equal(v.held, true, 'чекає, доки Леся попросить');
  assert.equal(v.ask, true);
  const duma = await waitFor(() => track('Думи'));
  assert.equal(duma.ask, true);

  // друзі поруч, обмін іде, а відео й треки лишаються в Тараса; у «Що відбувається» їх немає
  await lesia.post('/p2p/devices/sync');
  await sleep(2500);
  assert.equal((await vid('Кобзар')).status, 'fetch');
  assert.equal((await track('Думи')).status, 'fetch');
  assert.equal((await fetch(na.base + v.url)).status, 404);
  const act = (await lesia.get('/p2p/activity')).body;
  assert.equal(act.files.length, 0, JSON.stringify(act.files));
  assert.equal((await space()).ask, 3);

  // попросила відео — завантажилося; трек додала собі в музику — завантажився сам
  const want = await lesia.post('/p2p/fetch', { video: v.id });
  assert.equal(want.status, 200, JSON.stringify(want.body));
  assert.equal((await waitFor(async () => (await vid('Кобзар')).status === 'ready' && vid('Кобзар'))).ask, false);
  await lesia.post(`/audio/${duma.id}/add`);
  await waitFor(async () => (await track('Думи')).status === 'ready');
  assert.equal((await track('Заповіт')).status, 'fetch');

  // змінює лише власник пристрою; увімкнули — завантажується й решта
  const guest = await na.register('guest', 'Гість');
  assert.equal((await guest.patch('/p2p/space', { auto: true })).status, 403);
  assert.equal((await lesia.patch('/p2p/space', { auto: 'так' })).status, 400);
  const on = await lesia.patch('/p2p/space', { auto: true });
  assert.equal(on.status, 200, JSON.stringify(on.body));
  assert.equal(on.body.auto, true);
  await waitFor(async () => (await track('Заповіт')).status === 'ready');
  assert.equal((await space()).ask, 0);
  assert.equal(na.stderr().match(/P2P: .*(не вдалося|не записа)/g), null, na.stderr());
});

test('місце на пристрої: новіше витісняє давнє, відкрите й додане в музику лишається, прибране — на прохання', async () => {
  const [na, nb] = await Promise.all([startNode('Іри', { P2P_AUTO_MEDIA: '1' }), startNode('Остапа')]);
  const ira = await na.register('ira', 'Іра', 'Шевчук');
  const ostap = await nb.register('ostap', 'Остап', 'Гуменюк');
  await ira.post('/p2p/connect', { address: nb.base });
  const { remoteOnA: ostapId } = await befriend(ira, ostap);
  const KB = 1024;
  const set = await ira.patch('/p2p/space', { limit_mb: 1 });
  assert.equal(set.status, 200, JSON.stringify(set.body));
  assert.equal(set.body.limit, 1024 * KB);
  const guest = await na.register('guest', 'Гість');
  assert.equal((await guest.patch('/p2p/space', { limit_mb: 0 })).status, 403, 'місце вузла змінює власник пристрою');

  const upload = async (title, size) => {
    const r = await ostap.post('/videos', form({ video: file(`${title}.mp4`, crypto.randomBytes(size), 'video/mp4'), title }));
    assert.equal(r.status, 201, JSON.stringify(r.body));
  };
  const vids = async () => Object.fromEntries((await ira.get('/videos', { user_id: ostapId })).body.items.map((v) => [v.title, v]));
  const space = async () => (await ira.get('/p2p/nearby')).body.space;

  // давній трек Остапа Іра додала собі — він лишається, хай скільки нового
  await ostap.post('/audio', form({ audio: file('Гурт - Давня.wav', wav(1), 'audio/wav'), duration: 1 }));
  const track = await waitFor(async () => (await ira.get('/audio', { user_id: ostapId })).body.items.find((a) => a.status === 'ready' && a));
  await ira.post(`/audio/${track.id}/add`);
  await sleep(1100);
  await upload('Перше', 400 * KB);
  await sleep(1100);
  await upload('Друге', 400 * KB);
  const both = await waitFor(async () => {
    const v = await vids();
    return v['Перше']?.status === 'ready' && v['Друге']?.status === 'ready' && v;
  });
  // Іра дивиться «Перше»
  await bytes(na, both['Перше'].url);
  await sleep(1100);
  await upload('Третє', 400 * KB);

  // «Третє» новіше — місце звільняє «Друге» (його не відкривали), а не відкрите «Перше» й не трек
  const v1 = await waitFor(async () => {
    const v = await vids();
    return v['Третє']?.status === 'ready' && v;
  });
  assert.equal(v1['Друге'].status, 'fetch');
  assert.equal(v1['Друге'].held, true);
  assert.equal(v1['Перше'].status, 'ready');
  assert.equal((await fetch(na.base + v1['Друге'].url)).status, 404, 'файл прибрано з диска');
  let s = await space();
  assert.equal(s.limit, 1024 * KB);
  assert.ok(s.used <= s.limit, JSON.stringify(s));
  assert.equal(s.files, 3, 'трек і два відео');
  assert.equal(s.held, 1);
  assert.equal(s.can_edit, true);

  // Іра просить «Друге» — воно повертається, а місце звільняє «Третє»: «Перше» щойно дивилися
  const want = await ira.post('/p2p/fetch', { video: v1['Друге'].id });
  assert.equal(want.status, 200, JSON.stringify(want.body));
  assert.equal(want.body.near, 1);
  const v2 = await waitFor(async () => {
    const v = await vids();
    return v['Друге'].status === 'ready' && v;
  });
  assert.equal(v2['Третє'].status, 'fetch');
  assert.equal(v2['Перше'].status, 'ready');
  assert.equal((await ira.get('/audio')).body.items.find((a) => a.id === track.id)?.status, 'ready');

  // більше за все місце — чекає, і попросити його не вийде
  await upload('Велике', 1200 * KB);
  const big = await waitFor(async () => (await vids())['Велике']?.held && (await vids())['Велике']);
  assert.equal(big.status, 'fetch');
  const no = await ira.post('/p2p/fetch', { video: big.id });
  assert.equal(no.status, 409);
  assert.match(no.body.error, /більший за все місце/);

  // без межі — докачується все, що чекало
  await ira.patch('/p2p/space', { limit_mb: 0 });
  await waitFor(async () => Object.values(await vids()).every((v) => v.status === 'ready' && !v.held));
  assert.equal((await space()).held, 0);

  // межу зменшили — лишається не більше, ніж влазить, а трек у музиці Іри — завжди
  const less = await ira.patch('/p2p/space', { limit_mb: 0.5 });
  assert.equal(less.status, 200);
  assert.ok(less.body.used <= 512 * KB, JSON.stringify(less.body));
  assert.ok(less.body.used >= track.size);
  assert.equal((await ira.get('/audio')).body.items.find((a) => a.id === track.id)?.status, 'ready');
  assert.ok(Object.values(await vids()).some((v) => v.held));
  assert.equal(na.stderr().match(/P2P: .*(не вдалося|не записа)/g), null, na.stderr());
});

test('стан для застосунку на телефоні: вузол каже, що поруч сусід і що він зайнятий обміном', async () => {
  const na = await startNode('Іри', { HOST_STATUS: '1' });
  const nb = await startNode('Остапа');
  const ira = await na.register('ira', 'Іра');
  const ostap = await nb.register('ostap', 'Остап');
  await ostap.post('/wall', { text: 'Новина для телефона' });
  const states = () => na.stdout().split('\n').filter((l) => l.startsWith('@@zdybanka ')).map((l) => JSON.parse(l.slice(11)));
  await waitFor(() => states().length > 0); // перший стан — щойно вузол готовий
  assert.deepEqual(states()[0], { near: 0, busy: false });
  // Перевіряємо hello до з’єднання. Після нього інший вузол може ще забирати
  // наші дані у відповідь, і це вже справжній обмін, навіть між двома hello.
  for (let i = 0; i < 3; i++) assert.equal((await fetch(`${na.base}/p2p/hello`)).status, 200);
  await sleep(200);
  assert.deepEqual(states(), [{ near: 0, busy: false }]);
  assert.equal((await ira.post('/p2p/connect', { address: nb.base })).status, 200);
  await waitFor(() => states().some((x) => x.near === 1 && x.busy));
  // обмін закінчився — телефон може заснути, хоч сусід і поруч
  await waitFor(() => {
    const last = states().at(-1);
    return last.near === 1 && !last.busy;
  });
  assert.ok(!nb.stdout().includes('@@zdybanka'), 'без HOST_STATUS вузол цього не пише');
  await Promise.all([na.stop(), nb.stop()]);
});

test('група P2P — запрошення, розсилка учасникам, підтвердження й вилучення', async () => {
  const a = await startNode('GroupA');
  const b = await startNode('GroupB');
  const host = await a.register('hosta', 'Олена', 'Коваль');
  const local = await a.register('local', 'Марія');
  const guest = await b.register('guestb', 'Тарас', 'Мирний');
  await host.post('/friends/' + local.user.id);
  await local.post('/friends/' + host.user.id);
  await host.post('/p2p/connect', { address: b.base });
  const { remoteOnA } = await befriend(host, guest);
  const created = await host.post('/chats', { title: 'Сусіди', members: [remoteOnA, local.user.id] });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  const home = '/chats/' + created.body.id;
  await local.post(home + '/join');
  await host.post(home + '/messages', { text: 'До приєднання' });
  const invite = await waitFor(async () => (await guest.get('/chats')).body.items[0]);
  assert.equal(invite.title, 'Сусіди');
  const copy = '/chats/' + invite.id;
  assert.equal((await guest.post(copy + '/join')).status, 200);
  const joined = await waitFor(async () => {
    const page = (await guest.get(copy)).body;
    return page.state === 'active' && page;
  });
  assert.equal(joined.members.length, 3);
  assert.deepEqual(joined.items, []);
  await a.stop();
  assert.equal((await guest.post(copy + '/messages', { text: 'Коли зустрінемось?' })).status, 201);
  assert.equal((await guest.get(copy)).body.items[0].pending, true);
  const restarted = await restart(a);
  await host.post('/p2p/connect', { address: b.base });
  const line = await waitFor(async () => (await local.get(home)).body.items.find((m) => m.text === 'Коли зустрінемось?'));
  assert.equal(line.name, 'Тарас Мирний');
  await local.post(home + '/messages', { text: 'О шостій' });
  await waitFor(async () => {
    const page = (await guest.get(copy)).body;
    return page.items.length === 2 && page.items.every((m) => !m.pending);
  });
  const result = (await guest.get(copy)).body;
  assert.deepEqual(result.items.map((m) => m.text), ['Коли зустрінемось?', 'О шостій']);
  assert.equal(result.unread, 1);
  assert.equal((await guest.get('/dialogs')).body.items.length, 0);
  await host.post(home + '/remove', { token: joined.self });
  await waitFor(async () => (await guest.get(copy)).status === 404);
  assert.equal((await guest.post(copy + '/messages', { text: 'ще одне' })).status, 404);
  await host.post(home + '/invite', { members: [remoteOnA] });
  await waitFor(async () => (await guest.get(copy)).body.state === 'invited');
  await guest.post(copy + '/join');
  await waitFor(async () => (await guest.get(copy)).body.state === 'active');
  assert.deepEqual((await guest.get(copy)).body.items, []);
  assert.equal((await host.post(home + '/close')).status, 200);
  await waitFor(async () => (await guest.get(copy)).status === 404);
  await restarted.stop();
  await b.stop();
});

test('група: порядок повідомлень однаковий в усіх, хоч своє кожен бачить одразу', async () => {
  // вузол Тараса відправлятиме із запізненням: його рядок у нього вже є, а до засновниці дійде після рядка Марії
  const flag = path.join(os.tmpdir(), `zdybanka-slow-${process.pid}-${Date.now()}`);
  const slow = { NODE_OPTIONS: `--import=${new URL('./slow-fetch.mjs', import.meta.url).href}`, SLOW_FETCH_PATH: '/p2p/*', SLOW_FETCH_MS: '1500', SLOW_FETCH_FLAG: flag };
  const a = await startNode('Порядок-А');
  const b = await startNode('Порядок-Б', slow);
  const host = await a.register('hosta', 'Олена', 'Коваль');
  const local = await a.register('local', 'Марія');
  const guest = await b.register('guestb', 'Тарас');
  await host.post('/friends/' + local.user.id);
  await local.post('/friends/' + host.user.id);
  await host.post('/p2p/connect', { address: b.base });
  const { remoteOnA } = await befriend(host, guest);
  const created = await host.post('/chats', { title: 'Порядок', members: [remoteOnA, local.user.id] });
  const home = '/chats/' + created.body.id;
  await local.post(home + '/join');
  const invite = await waitFor(async () => (await guest.get('/chats')).body.items[0]);
  const copy = '/chats/' + invite.id;
  await guest.post(copy + '/join');
  await waitFor(async () => (await guest.get(copy)).body.state === 'active');
  fs.writeFileSync(flag, '');
  try {
    assert.equal((await guest.post(copy + '/messages', { text: 'Тарас: я написав першим' })).status, 201);
    assert.equal((await local.post(home + '/messages', { text: 'Марія: а моє дійшло першим' })).status, 201);
    await waitFor(async () => {
      const page = (await guest.get(copy)).body;
      return page.items.length === 2 && page.items.every((m) => !m.pending);
    }, { timeout: 20000 });
  } finally {
    fs.rmSync(flag, { force: true });
  }
  const order = (await host.get(home)).body.items.map((m) => m.text);
  assert.deepEqual(order, ['Марія: а моє дійшло першим', 'Тарас: я написав першим']);
  assert.deepEqual((await guest.get(copy)).body.items.map((m) => m.text), order, 'у Тараса — як у засновниці');
  assert.deepEqual((await local.get(home)).body.items.map((m) => m.text), order);
});

test('файли P2P — байти лише після згоди, докачування та відмова', async () => {
  const a = await startNode('FileA');
  const b = await startNode('FileB');
  const sender = await a.register('sender', 'Олена');
  const recipient = await b.register('recipient', 'Тарас');
  await sender.post('/p2p/connect', { address: b.base });
  const { remoteOnA, remoteOnB } = await befriend(sender, recipient);
  const body = crypto.randomBytes(80000);
  const send = (name) => sender.post('/messages/' + remoteOnA, form({ file: file(name, body, 'application/octet-stream') }));
  const find = async (u, id, name) => (await u.get('/messages/' + id)).body.items.find((m) => m.media?.name === name);
  const r = await send('архів.zip');
  assert.equal(r.status, 201, JSON.stringify(r.body));
  const offer = await waitFor(() => find(recipient, remoteOnB, 'архів.zip'));
  const fileUrl = '/messages/' + offer.id + '/file';
  assert.equal(offer.media.status, 'offered');
  assert.equal((await recipient.get(fileUrl)).status, 403);
  assert.equal(p2pFiles(b).filter((f) => f.endsWith('.enc')).length, 0);
  const enc = p2pFiles(a).find((f) => f.endsWith('.enc'));
  assert.ok(enc);
  const sealed = fs.readFileSync(path.join(a.dataDir, 'uploads/p2p', enc));
  assert.equal(sealed.length, body.length + 28);
  fs.writeFileSync(path.join(b.dataDir, 'uploads/p2p', enc + '.part'), sealed.subarray(0, 4096));
  assert.equal((await recipient.post(fileUrl, { accept: true })).status, 200);
  await waitFor(async () => (await find(recipient, remoteOnB, 'архів.zip')).media.status === 'ready');
  const download = await fetch(b.base + '/api' + fileUrl, { headers: { Authorization: 'Bearer ' + recipient.token } });
  assert.match(download.headers.get('Content-Disposition'), /^attachment/);
  assert.deepEqual(Buffer.from(await download.arrayBuffer()), body);
  await waitFor(async () => (await find(sender, remoteOnA, 'архів.zip')).media.decision === 'accepted');
  await waitFor(() => !p2pFiles(a).includes(enc));
  await send('інше.bin');
  const rejected = await waitFor(() => find(recipient, remoteOnB, 'інше.bin'));
  await recipient.post('/messages/' + rejected.id + '/file', { accept: false });
  await waitFor(async () => (await find(sender, remoteOnA, 'інше.bin')).media.decision === 'declined');
  await waitFor(() => !p2pFiles(a).some((name) => name.endsWith('.enc')));
  assert.equal(fs.readdirSync(path.join(b.dataDir, 'uploads/.private')).length, 1);
  await a.stop();
  await b.stop();
});

test('музичні колекції P2P — власні пристрої, черга та запрошення на іншому вузлі', async () => {
  const [a, b, c] = await Promise.all(['MusicHome', 'MusicFriend', 'MusicPhone'].map((name) => startNode(name)));
  const host = await a.register('hostmusic', 'Олена');
  const guest = await b.register('guestmusic', 'Тарас');
  const other = await b.register('othermusic', 'Ірина');
  const upload = async (user, title) => (await user.post('/audio', form({
    audio: file('song.wav', wav(1), 'audio/wav'), title, duration: 1,
  }))).body.id;
  const lists = '/audio/playlists';
  const read = async (user, id) => user.get('/audio/library', { view: 'playlist', id });
  const favorites = async (user) => (await user.get('/audio/library', { view: 'favorites' })).body.items;
  const x = await upload(host, 'Сонце');
  const y = await upload(host, 'Місяць');
  const list = (await host.post(lists, { title: 'Добірка', audio_id: x })).body.id;
  const path = lists + '/' + list;
  await host.put(path + '/' + y, {});
  await host.put('/audio/' + y + '/favorite', { favorite: true });
  const queue = { ids: [x, y, x], index: 2, shuffle: true, repeat: false };
  assert.equal((await host.put('/audio/resume', { id: x, position: .4, duration: 1, seq: 0, playback: 'music-home', queue })).status, 200);
  const phone = await linkDevice(host, c, 'Олена');
  const saved = await waitFor(async () => (await phone.get(lists)).body.items.find((l) => l.count === 2));
  const copied = (await read(phone, saved.id)).body.items;
  assert.deepEqual(copied.map((t) => t.title), ['Сонце', 'Місяць']);
  await waitFor(async () => (await favorites(phone))[0]?.title === 'Місяць');
  const resume = await waitFor(async () => {
    const item = (await phone.get('/audio/resume')).body.item;
    return item?.queue?.items.length === 3 && item;
  });
  assert.equal(resume.queue.index, 2);
  assert.equal(resume.queue.shuffle, true);
  assert.deepEqual(resume.queue.items.map((t) => t.title), ['Сонце', 'Місяць', 'Сонце']);
  await phone.put('/audio/' + copied[1].id + '/favorite', { favorite: false });
  await phone.patch(lists + '/' + saved.id + '/' + copied[1].id, { direction: 'up' });
  await waitFor(async () => !(await favorites(host)).length && (await read(host, list)).body.items[0].id === y);
  await host.post('/p2p/connect', { address: b.base });
  const { remoteOnA } = await befriend(host, guest);
  assert.deepEqual((await guest.get(lists)).body.items, []);
  assert.equal((await guest.get('/audio/resume')).body.item, null);
  assert.ok((await host.get('/audio/playlist-friends')).body.items.some((u) => u.id === remoteOnA && u.remote));
  assert.equal((await host.post(path + '/invite', { members: [remoteOnA] })).status, 200);
  const invitation = await waitFor(async () => (await guest.get(lists)).body.invites[0]);
  const copy = lists + '/' + invitation.id;
  assert.equal((await read(guest, invitation.id)).status, 404);
  assert.equal((await guest.post(copy + '/join')).status, 200);
  await waitFor(async () => (await read(guest, invitation.id)).body.count === 2);
  assert.equal((await read(other, invitation.id)).status, 404);
  assert.equal((await guest.del(copy)).status, 404);
  const tracks = (await read(guest, invitation.id)).body.items;
  assert.deepEqual(tracks.map((t) => t.title), ['Місяць', 'Сонце']);
  await a.stop();
  assert.equal((await guest.patch(copy + '/' + tracks[1].id, { direction: 'up' })).status, 200);
  assert.equal((await read(guest, invitation.id)).body.list.pending, 1);
  const restarted = await restart(a);
  await host.post('/p2p/connect', { address: b.base });
  await waitFor(async () => (await read(host, list)).body.items[0].id === x);
  await waitFor(async () => !(await read(guest, invitation.id)).body.list.pending);
  await guest.del(copy + '/' + tracks[0].id);
  await waitFor(async () => (await read(host, list)).body.count === 1);
  await guest.put(copy + '/' + tracks[0].id, {});
  await waitFor(async () => (await read(host, list)).body.count === 2);
  await host.del(path + '/members/' + remoteOnA);
  await waitFor(async () => (await read(guest, invitation.id)).status === 404);
  await host.del(path);
  await waitFor(async () => !(await phone.get(lists)).body.items.length);
  await Promise.all([restarted.stop(), b.stop(), c.stop()]);
});

test('пристрій з версією до перейменування застосунку (app: freetter) — теж сусід: з нього можна забрати своє', async () => {
  const hello = { app: 'freetter', v: 1, node: 'ab'.repeat(16), device: 'Старий телефон', people: [] };
  const old = http.createServer((req, res) => {
    res.writeHead(req.url === '/p2p/hello' ? 200 : 404, { 'content-type': 'application/json' });
    res.end(req.url === '/p2p/hello' ? JSON.stringify(hello) : '{}');
  });
  await new Promise((r) => old.listen(0, '127.0.0.1', r));
  try {
    const n = await startNode('Ноут');
    const me = await n.register('ira', 'Ірина');
    const r = await me.post('/p2p/connect', { address: `127.0.0.1:${old.address().port}` });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(r.body.node, hello.node);
    // а чужий застосунок за адресою — не сусід
    hello.app = 'something-else';
    hello.node = 'cd'.repeat(16);
    assert.equal((await me.post('/p2p/connect', { address: `127.0.0.1:${old.address().port}/x` })).status, 404);
  } finally {
    old.close();
  }
});

test('спільний перегляд між вузлами: запрошення, доступ, пауза, Range і завершення', async () => {
  const [a, b] = await Promise.all([startNode('Кіно'), startNode('Телефон')]);
  const host = await a.register('iryna', 'Ірина');
  const guest = await b.register('maks', 'Максим');
  const stranger = await b.register('petro', 'Петро');
  await host.post('/p2p/connect', { address: b.base });
  const { remoteOnA } = await befriend(host, guest);
  assert.ok((await host.get('/watching/friends')).body.items.some((u) => u.id === remoteOnA && u.remote));
  assert.equal((await host.get('/listening/friends')).body.items.length, 0);
  const clip = crypto.randomBytes(8192);
  const film = await host.post('/videos', form({ video: file('sea.mp4', clip, 'video/mp4'), title: 'Море', duration: 120 }));
  const created = await host.post('/watching', { video_id: film.body.id });
  assert.equal(created.status, 201);
  const room = '/watching/' + created.body.id;
  const invite = async () => {
    assert.equal((await host.post(room + '/invite', { members: [remoteOnA] })).status, 200);
    const item = await waitFor(async () => (await guest.get('/watching')).body.items[0]);
    assert.equal(item.video.title, 'Море');
    return '/watching/' + item.id;
  };
  const first = await invite();
  assert.equal((await guest.post(first + '/leave')).status, 200);
  await waitFor(async () => !(await host.get(room)).body.invited.length);
  const visit = await invite();
  assert.equal((await stranger.post(visit + '/join')).status, 404);
  assert.equal((await guest.get(visit)).status, 404);
  const joined = await guest.post(visit + '/join');
  assert.equal(joined.status, 200, JSON.stringify(joined.body));
  assert.equal(joined.body.members.length, 2);
  assert.notEqual(joined.body.host, guest.user.id);
  assert.equal((await guest.post(visit + '/control', { position: 1, playing: true })).status, 403);
  await host.post(room + '/control', { position: 12, playing: false, rate: 1.5 });
  const state = (await guest.get(visit)).body;
  assert.deepEqual([state.position, state.playing, state.rate], [12, false, 1.5]);
  const url = b.base + state.video.url;
  const part = await fetch(url, { headers: { Range: 'bytes=43-200' } });
  assert.equal(part.status, 206);
  assert.deepEqual(Buffer.from(await part.arrayBuffer()), clip.subarray(43, 201));
  assert.equal((await fetch(a.base + '/p2p/watch/' + created.body.id)).status, 401);
  await host.post(room + '/leave');
  await waitFor(async () => !(await guest.get('/watching')).body.items.length);
  assert.equal((await fetch(url)).status, 404);
});

test('Android закриває вузол разом із вікном і повідомляє про вихід', async () => {
  const a = await startNode('Комп’ютер');
  const b = await startNode('Телефон', { HOST_ACTIVITY: '1' });
  const host = await a.register('daria', 'Дарина');
  const phone = await b.register('ivan', 'Іван');
  await host.post('/p2p/connect', { address: b.base });
  const { remoteOnA } = await befriend(host, phone);
  const online = async () => (await host.get('/users/' + remoteOnA)).body.online;
  assert.equal(await online(), true);
  const exited = new Promise((resolve) => b.proc.once('exit', resolve));
  b.proc.stdin.end();
  assert.equal(await exited, 0);
  assert.equal(await online(), false);
  await assert.rejects(fetch(b.base + '/api/server-info'));
});
