// Новини з Telegram без інтернету: fetch підмінено, «Telegram» віддає сторінки з fixtures.tgPage.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, form, waitFor, gone } from './helpers.js';
import { png, tgPage } from './fixtures.js';

const DAY = 86400;
const nowSec = () => Math.floor(Date.now() / 1000);

/* ---------- Підмінений Telegram ---------- */

const realFetch = globalThis.fetch;
const pages = new Map(); // username у нижньому регістрі → html
const hits = [];
let onPage = null; // що «стається» з мережею, поки читається сторінка каналу
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  const page = u.match(/^https:\/\/t\.me\/s\/([A-Za-z0-9_]+)$/);
  if (page) {
    hits.push(page[1]);
    onPage?.(page[1]);
    const html = pages.get(page[1].toLowerCase());
    // так Telegram відповідає на неіснуючий або приватний канал
    return html ? new Response(html, { headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response('', { status: 302, headers: { location: 'https://t.me/' } });
  }
  // сторінка одного поста (?embed=1): той самий допис, що й на сторінці каналу
  const one = u.match(/^https:\/\/t\.me\/([A-Za-z0-9_]+)\/(\d+)\?embed=1&mode=tme$/);
  if (one) {
    hits.push(u);
    const block = (pages.get(one[1].toLowerCase()) || '').split('<div class="tgme_widget_message_wrap').find((b) => b.toLowerCase().includes(`data-post="${one[1]}/${one[2]}"`.toLowerCase())); // Telegram — без різниці регістру
    return block ? new Response(`<html><body><div class="tgme_widget_message_wrap${block}</body></html>`, { headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response('', { status: 404 });
  }
  if (/^https:\/\/cdn\d\.telesco\.pe\//.test(u)) {
    hits.push(u);
    onPage?.(u);
    if (u.includes('broken')) return new Response('gone', { status: 404 });
    if (/\.mp4\?/.test(u)) return new Response(CLIP, { headers: { 'content-type': 'video/mp4', 'content-length': String(CLIP.length) } });
    if (u.includes('html')) return new Response('<script>alert(1)</script>', { headers: { 'content-type': 'text/html' } });
    return new Response(png(32, 24), { headers: { 'content-type': 'image/png' } });
  }
  if (/t\.me|telesco\.pe|telegram\.org/.test(u)) throw new Error(`несподіваний запит у Telegram: ${u}`);
  return realFetch(url, opts);
};

const cdn = (name) => `https://cdn4.telesco.pe/file/${name}.jpg`;
const CLIP = Buffer.concat([Buffer.from('000000186674797069736f6d', 'hex'), Buffer.alloc(4096, 7)]); // «mp4» для перевірки байтів

/** Канал з різними видами дописів; дати — відносно «зараз». */
function newsPage(extra = []) {
  const t = nowSec();
  return tgPage({
    username: 'TestNews',
    title: 'Тестові &amp; новини',
    description: 'Опис каналу<br/>другий рядок',
    avatar: cdn('avatar'),
    posts: [
      { id: 90, date: t - 10 * DAY, html: 'Дуже стара новина' },
      { id: 100, date: t - 3600, html: '<b>Головне</b> за день<br/>Рядок 2 <i class="emoji" style="background-image:url(\'//telegram.org/img/emoji/40/F09F94B4.png\')"><b>🔴</b></i> &quot;лапки&quot; &amp; <a href="https://example.com">посилання</a>' },
      { id: 101, date: t - 3000, html: 'Фото дня', photo: cdn('photo101') },
      { id: 102, date: t - 2400, html: 'Сюжет', video: true, thumb: cdn('thumb102') },
      { id: 103, date: t - 1800, html: 'Переслано з каналу', fwd: { name: 'Інший канал' } },
      { id: 104, date: t - 1200, html: 'Переслано від людини', fwd: { name: 'Олена К.', hidden: true } },
      { id: 105, date: t - 900, service: true },
      { id: 106, date: t - 600, poll: true },
      { id: 107, date: t - 300, html: 'Секрет: <tg-spoiler>спойлер</tg-spoiler>', photo: cdn('broken107') },
      { id: 108, date: t - 200, html: 'Підозріла картинка', photo: cdn('html108') },
      ...extra,
    ],
  });
}

// як на телефоні: застосунок пише сюди, Wi‑Fi зараз чи мобільний інтернет (на ноутбуці файлу немає)
const netFile = path.join(os.tmpdir(), `zdybanka-net-${process.pid}`);
fs.rmSync(netFile, { force: true });

let srv;
let tg;
let q;
let admin;
let olena;
before(async () => {
  srv = await startServer({ TELEGRAM: '1', TG_KEEP_DAYS: '7', HOST_NETWORK: netFile });
  tg = await import('../src/telegram.js');
  ({ q } = await import('../src/db.js'));
});
after(() => {
  fs.rmSync(netFile, { force: true });
  srv.close();
});

/* ---------- Розбір сторінки ---------- */

test('normalizeUsername розуміє @назву, посилання t.me і t.me/s, відкидає сміття', () => {
  assert.equal(tg.normalizeUsername('@suspilnenews'), 'suspilnenews');
  assert.equal(tg.normalizeUsername('https://t.me/suspilnenews'), 'suspilnenews');
  assert.equal(tg.normalizeUsername('t.me/s/Suspilnenews/123'), 'Suspilnenews');
  assert.equal(tg.normalizeUsername('  hromadske_ua  '), 'hromadske_ua');
  for (const bad of ['', 'abc', '1channel', 'https://example.com/x', 'канал', 'a b c d', null]) {
    assert.equal(tg.normalizeUsername(bad), null, String(bad));
  }
});

test('parseChannel: назва, опис, аватар і дописи', () => {
  const info = tg.parseChannel(newsPage());
  assert.equal(info.title, 'Тестові & новини');
  assert.equal(info.description, 'Опис каналу\nдругий рядок');
  assert.equal(info.avatar, cdn('avatar'));
  assert.deepEqual(info.posts.map((p) => p.id), [90, 100, 101, 102, 103, 104, 106, 107, 108], 'службові повідомлення пропущено');
  const byId = Object.fromEntries(info.posts.map((p) => [p.id, p]));
  assert.equal(byId[100].text, 'Головне за день\nРядок 2 🔴 "лапки" & посилання');
  assert.ok(Math.abs(byId[100].date - (nowSec() - 3600)) < 5);
  assert.equal(byId[101].photo, cdn('photo101'));
  assert.equal(byId[102].video, true);
  assert.equal(byId[102].photo, cdn('thumb102'), 'обкладинка відео стає фото');
  assert.equal(byId[103].forwarded, 'Інший канал');
  assert.equal(byId[104].forwarded, 'Олена К.', 'прихований профіль — тег span');
  assert.equal(byId[104].text, 'Переслано від людини');
  assert.equal(byId[106].text, '', 'опитування без тексту');
  assert.equal(byId[107].text, 'Секрет: спойлер');
});

test('parseChannel на порожній чи чужій сторінці не падає', () => {
  assert.deepEqual(tg.parseChannel(''), { title: '', description: '', avatar: null, posts: [] });
  assert.equal(tg.parseChannel('<html><body>Not found</body></html>').posts.length, 0);
});

/* ---------- Службовий користувач ---------- */

test('бот Telegram не заважає першому користувачу стати адміністратором', async () => {
  tg.botUser();
  const info = await srv.anon.get('/server-info');
  assert.equal(info.body.has_users, false, 'бот не рахується');
  admin = await srv.register('oleksii', 'Олексій', 'Поляков');
  assert.equal(admin.user.is_admin, true);
  olena = await srv.register('olena', 'Олена', 'Коваль');
});

test('у свіжій базі каналів немає: людина додає їх сама', async () => {
  assert.equal((await admin.get('/admin/telegram')).body.items.length, 0);
  assert.equal((await srv.anon.get('/server-info')).body.news, false, 'каналів немає — і пункту «Новини» немає');
  // канал додано: ще до першого імпорту пункт «Новини» видно, а сторінка каже, що канали вантажаться
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('freshnews', 0)");
  assert.equal((await srv.anon.get('/server-info')).body.news, true);
  const news = (await olena.get('/news')).body;
  assert.deepEqual(news.channels, []);
  assert.equal(news.loading, 1);
  q.run('DELETE FROM tg_channels');
});

/* ---------- Імпорт ---------- */

let channelId;

test('додати канал: невірна назва — 400, імпорт іде у фоні', async () => {
  assert.equal((await admin.post('/admin/telegram', { username: 'x' })).status, 400);
  const r = await admin.post('/admin/telegram', { username: 'https://t.me/s/TestNews' });
  assert.equal(r.status, 201);
  assert.equal((await admin.post('/admin/telegram', { username: '@testnews' })).status, 409, 'регістр не важить');
});

test('після імпорту: канал від імені бота, нові дописи, фото завантажено', async () => {
  pages.set('testnews', newsPage());
  // сторінку виставили після додавання — тож перший фоновий імпорт міг не вдатися; оновлюємо явно
  await tg.importChannel('TestNews');
  const list = (await admin.get('/admin/telegram')).body.items;
  const ch = list.find((c) => c.username === 'TestNews');
  assert.equal(ch.title, 'Тестові & новини');
  assert.equal(ch.last_error, '');
  assert.ok(ch.avatar, 'аватар каналу завантажено');
  channelId = ch.community_id;

  const club = q.get('SELECT * FROM communities WHERE id = ?', channelId);
  assert.equal(club.kind, 'channel');
  assert.equal(club.name, 'Тестові & новини');
  assert.match(club.description, /Опис каналу/);

  const news = (await olena.get('/news?limit=50')).body;
  const texts = news.items.map((p) => p.text);
  assert.ok(!texts.includes('Дуже стара новина'), 'старші за 7 днів не імпортуються');
  assert.ok(!texts.some((t) => /Channel photo/.test(t)), 'службові пропущено');
  assert.equal(news.items.length, 7, 'опитування без тексту й фото пропущено');
  const by = (s) => news.items.find((p) => p.text.startsWith(s));
  assert.equal(by('Головне').text, 'Головне за день\nРядок 2 🔴 "лапки" & посилання');
  assert.equal(by('Головне').as_owner, true);
  assert.equal(by('Головне').owner.id, channelId);
  assert.equal(by('Головне').source, 'https://t.me/testnews/100');
  assert.ok(by('Фото дня').photo, 'фото є');
  assert.ok(fs.existsSync(srv.mediaPath(by('Фото дня').photo.url)));
  assert.match(by('Сюжет').text, /▶ Відео — дивіться в Telegram$/);
  assert.ok(by('Сюжет').photo, 'обкладинка відео');
  assert.equal(by('↪ Переслано від Інший канал').text, '↪ Переслано від Інший канал\n\nПереслано з каналу');
  assert.equal(by('↪ Переслано від Олена К.').text, '↪ Переслано від Олена К.\n\nПереслано від людини');
  assert.equal(by('Секрет').photo, null, 'картинка не завантажилась — допис усе одно є');
  assert.equal(by('Підозріла').photo, null, 'не картинку не зберігаємо');
  assert.ok(Math.abs(by('Головне').created_at - (nowSec() - 3600)) < 5, 'дата — з Telegram');
});

test('повторний імпорт не дублює дописи й підхоплює лише нові', async () => {
  assert.equal(await tg.importChannel('TestNews'), 0);
  pages.set('testnews', newsPage([{ id: 120, date: nowSec() - 60, html: 'Свіжа новина' }]));
  assert.equal(await tg.importChannel('TestNews'), 1);
  const news = (await olena.get('/news?limit=50')).body;
  assert.equal(news.items[0].text, 'Свіжа новина', 'нові — спершу');
  assert.equal(news.items.filter((p) => p.text === 'Свіжа новина').length, 1);
});

test('неіснуючий канал: помилка записується, сервер живий', async () => {
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('no_such_channel', 0)");
  await assert.rejects(tg.importChannel('no_such_channel'), /не знайдено/);
  const ch = (await admin.get('/admin/telegram')).body.items.find((c) => c.username === 'no_such_channel');
  assert.match(ch.last_error, /не знайдено або він не публічний/);
  assert.equal((await olena.get('/news')).body.loading, 0, 'канал з помилкою не «вантажиться» вічно');
  assert.equal((await admin.del('/admin/telegram/no_such_channel')).status, 200);
});

test('/news: список каналів, фільтр за каналом, підписка → новини й у стрічці', async () => {
  const first = (await olena.get('/news?limit=3')).body;
  assert.equal(first.channels.length, 1);
  assert.equal(first.channels[0].username, 'TestNews');
  assert.equal(first.channels[0].subscribed, false);
  assert.ok(first.channels[0].unread >= 3);
  assert.equal((await olena.get('/news?unread=1&limit=3')).body.items.length, 3);
  assert.equal((await olena.post('/news/read', { channel: first.channels[0].id })).status, 200);
  assert.equal((await olena.get('/news')).body.channels[0].unread, 0);
  assert.equal((await olena.get('/news?unread=1&order=random&seed=123')).body.items.length, 0);
  assert.equal(first.items.length, 3);
  const next = (await olena.get('/news?limit=3&offset=3')).body;
  assert.equal(next.channels, undefined, 'список каналів лише на першій сторінці');
  assert.equal((await olena.get(`/news?channel=999999`)).body.items.length, 0);
  assert.equal((await olena.get(`/news?channel=${channelId}`)).body.items.length, 8);

  assert.ok(!(await olena.get('/feed')).body.items.some((p) => p.ext_id || p.as_owner), 'до підписки стрічка без новин');
  assert.equal((await olena.post('/news/999999/subscribe')).status, 404);
  assert.equal((await olena.post(`/news/${channelId}/subscribe`)).body.subscribed, true);
  assert.equal((await olena.get('/news')).body.channels[0].subscribed, true);
  assert.ok((await olena.get('/feed')).body.items.some((p) => p.as_owner && p.owner.id === channelId));
  assert.equal((await olena.del(`/news/${channelId}/subscribe`)).body.subscribed, false);
  assert.ok(!(await olena.get('/feed')).body.items.some((p) => p.as_owner), 'після відписки новин у стрічці немає');
  await olena.post(`/news/${channelId}/subscribe`);
  assert.equal((await srv.anon.get('/server-info')).body.news, true);
});

test('писати в канал не можна навіть підписникам', async () => {
  const r = await olena.post('/wall', form({ text: 'Мій допис у канал', owner_type: 'community', owner_id: channelId }));
  assert.equal(r.status, 403);
  assert.match(r.body.error, /автоматично з Telegram/);
});

test('новину можна коментувати, вподобати й поширити', async () => {
  const p = (await olena.get('/news')).body.items[0];
  assert.equal((await olena.post('/likes', { type: 'post', id: p.id })).body.liked, true);
  assert.equal((await olena.post('/comments', { type: 'post', id: p.id, text: 'Цікаво' })).status, 201);
  assert.equal((await olena.post(`/posts/${p.id}/repost`, {})).status, 201);
});

test('бот: увійти не можна, у пошуку людей і в адмінці його немає, написати чи додати в друзі — теж', async () => {
  const botId = tg.botUser();
  assert.equal((await srv.anon.post('/auth/login', { login: 'telegram', password: 'anything' })).status, 401);
  assert.equal((await olena.get('/users?q=telegram')).body.count, 0);
  assert.ok(!(await admin.get('/admin/users')).body.items.some((u) => u.id === botId));
  assert.equal((await admin.get('/admin/stats')).body.users, 2);
  assert.ok(!(await olena.get('/home')).body.suggestions.some((u) => u.id === botId));
  assert.equal((await olena.post(`/friends/${botId}`)).status, 400);
  assert.equal((await olena.post(`/messages/${botId}`, { text: 'Привіт, боте' })).status, 400);
  assert.equal((await olena.post(`/users/${botId}/poke`)).status, 400);
});

test('вимкнений канал не оновлюється', async () => {
  assert.equal((await admin.patch('/admin/telegram/testnews', { enabled: false })).body.items[0].enabled, false);
  const before = hits.length;
  await tg.runAll();
  assert.equal(hits.length, before, 'жодного запиту в Telegram');
  await admin.patch('/admin/telegram/TestNews', { enabled: true });
  assert.equal((await admin.patch('/admin/telegram/nope', { enabled: true })).status, 404);
});

test('«Підвантажити нові» в «Новинах»: свіжий пост одразу, а щойно перевірений канал Telegram не смикаємо', async () => {
  q.run('UPDATE tg_channels SET checked_at = 0');
  pages.set('testnews', newsPage([{ id: 120, date: nowSec() - 60, html: 'Свіжа новина' }, { id: 121, date: nowSec() - 30, html: 'Щойно з Telegram' }]));
  assert.deepEqual((await olena.post('/news/refresh', { channel: channelId })).body, { added: 1, failed: 0 });
  assert.equal((await olena.get('/news')).body.items[0].text, 'Щойно з Telegram');
  const before = hits.length;
  assert.deepEqual((await olena.post('/news/refresh', {})).body, { added: 0, failed: 0 });
  assert.equal(hits.length, before, 'канал щойно перевіряли — запиту в Telegram немає');
});

test('«Підвантажити нові» з кількома каналами одночасно: added — сума по всіх', async () => {
  const t = nowSec();
  const pair = (posts) => tgPage({ username: 'PairNews', title: 'Пара', posts });
  pages.set('pairnews', pair([{ id: 1, date: t - 100, html: 'Перша з пари' }]));
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('PairNews', ?)", t);
  try {
    assert.equal(await tg.importChannel('PairNews'), 1);
    q.run('UPDATE tg_channels SET checked_at = 0');
    pages.set('pairnews', pair([{ id: 1, date: t - 100, html: 'Перша з пари' }, { id: 2, date: t - 20, html: 'Друга з пари' }]));
    pages.set('testnews', newsPage([{ id: 120, date: t - 60, html: 'Свіжа новина' }, { id: 121, date: t - 30, html: 'Щойно з Telegram' }, { id: 122, date: t - 10, html: 'Ще одна' }]));
    // обидва канали вантажаться одночасно — жоден не має затерти лічбу іншого
    assert.deepEqual((await olena.post('/news/refresh', {})).body, { added: 2, failed: 0 });
  } finally {
    tg.removeChannel('PairNews');
  }
});

test('канал прибрали, поки вантажились його новини: ні спільнота, ні дописи не повертаються', async () => {
  const t = nowSec();
  const gone = (posts) => tgPage({ username: 'GoneNews', title: 'Зниклий канал', posts });
  const add = () => q.run("INSERT INTO tg_channels(username, added_at) VALUES ('GoneNews', ?)", t);
  const left = () => ({
    channel: !!q.get("SELECT 1 FROM tg_channels WHERE username = 'GoneNews'"),
    posts: q.val("SELECT COUNT(*) FROM posts WHERE ext_id LIKE 'tg:gonenews/%'"),
    communities: q.val("SELECT COUNT(*) FROM communities WHERE name = 'Зниклий канал'"),
  });
  const removeOn = (part) => (u) => u.includes(part) && tg.removeChannel('GoneNews');
  pages.set('gonenews', gone([{ id: 1, date: t - 50, html: 'Пост зниклого' }]));
  try {
    // перше завантаження: прибрали, поки читалася сторінка (спільноти ще немає)
    add();
    onPage = removeOn('GoneNews');
    assert.equal(await tg.importChannel('GoneNews'), 0);
    assert.deepEqual(left(), { channel: false, posts: 0, communities: 0 });

    // додали знову й завантажили; прибрали посеред наступного оновлення (спільнота вже була)
    onPage = null;
    add();
    assert.equal(await tg.importChannel('GoneNews'), 1);
    pages.set('gonenews', gone([{ id: 1, date: t - 50, html: 'Пост зниклого' }, { id: 2, date: t - 10, html: 'Ще пост' }]));
    q.run("UPDATE tg_channels SET checked_at = 0 WHERE username = 'GoneNews'");
    onPage = removeOn('GoneNews');
    assert.equal(await tg.importChannel('GoneNews'), 0);
    assert.deepEqual(left(), { channel: false, posts: 0, communities: 0 });

    // і посеред завантаження фото
    onPage = null;
    add();
    pages.set('gonenews', gone([{ id: 3, date: t - 5, html: 'Пост із фото', photo: cdn('gone3') }]));
    onPage = removeOn('gone3');
    assert.equal(await tg.importChannel('GoneNews'), 0);
    assert.deepEqual(left(), { channel: false, posts: 0, communities: 0 });
  } finally {
    onPage = null;
    tg.removeChannel('GoneNews');
  }
});

test('щотижневе прибирання: старі новини зникають разом із фото, поширені лишаються', async () => {
  const items = (await olena.get(`/news?channel=${channelId}&limit=50`)).body.items;
  const reposted = items.find((p) => p.reposts > 0);
  const photoPost = items.find((p) => p.photo && p.id !== reposted.id);
  const photoDisk = srv.mediaPath(photoPost.photo.url);
  // «старіємо» всі новини на 8 днів
  q.run("UPDATE posts SET created_at = created_at - 8 * 86400 WHERE ext_id LIKE 'tg:%'");
  const removed = tg.cleanupOld();
  assert.equal(removed, items.length - 1);
  assert.ok(await gone(photoDisk), 'фото з диска прибрано');
  const left = (await olena.get(`/news?channel=${channelId}&limit=50`)).body.items;
  assert.deepEqual(left.map((p) => p.id), [reposted.id]);
  assert.equal((await olena.get(`/wall?owner_id=${olena.user.id}`)).body.items[0].repost.id, reposted.id, 'поширення живе');
  assert.equal(tg.cleanupOld(), 0, 'повторно нічого не прибирає');
});

test('прибрати канал: дописи зникають, а сам канал лишається, поки є поширений допис', async () => {
  const r = await admin.del('/admin/telegram/TestNews');
  assert.equal(r.status, 200);
  assert.equal(r.body.items.length, 0);
  assert.ok(q.get('SELECT 1 FROM communities WHERE id = ?', channelId), 'поширений допис тримає канал');
  assert.equal((await olena.get('/news')).body.channels.length, 0);
  assert.equal((await admin.del('/admin/telegram/TestNews')).status, 404);
});

test('прибрати канал без поширених дописів — зникає разом з аватаром', async () => {
  pages.set('othernews', tgPage({ username: 'othernews', title: 'Інший', avatar: cdn('avatar2'), posts: [{ id: 5, date: nowSec() - 60, html: 'Текст' }] }));
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('othernews', 0)");
  await tg.importChannel('othernews');
  const ch = (await admin.get('/admin/telegram')).body.items.find((c) => c.username === 'othernews');
  const avatarDisk = srv.mediaPath(ch.avatar);
  assert.ok(fs.existsSync(avatarDisk));
  await admin.del('/admin/telegram/othernews');
  assert.equal(q.get('SELECT 1 FROM communities WHERE id = ?', ch.community_id), undefined);
  assert.ok(await gone(avatarDisk));
});

test('оновити все з адмінки: стан «running», потім підсумок', async () => {
  pages.set('third', tgPage({ username: 'third', title: 'Третій', posts: [{ id: 1, date: nowSec() - 60, html: 'Один' }] }));
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('third', 0)");
  const r = await admin.post('/admin/telegram/refresh');
  assert.equal(r.body.running, true);
  const done = await waitFor(async () => {
    const s = (await admin.get('/admin/telegram')).body;
    return !s.running && s.last_run && s;
  });
  assert.equal(done.last_added, 1);
  assert.equal((await olena.post('/admin/telegram/refresh')).status, 403);
});

test('два одночасні оновлення каналу: одна спільнота, дописи не задвоюються', async () => {
  pages.set('twice', tgPage({ username: 'twice', title: 'Двічі', posts: [{ id: 1, date: nowSec() - 60, html: 'Раз' }] }));
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('twice', 0)");
  await Promise.all([tg.importChannel('twice'), tg.importChannel('twice'), tg.runAll()]);
  assert.equal(q.val("SELECT COUNT(*) FROM communities WHERE name = 'Двічі'"), 1);
  const cid = q.val("SELECT community_id FROM tg_channels WHERE username = 'twice'");
  assert.equal(q.val("SELECT COUNT(*) FROM posts WHERE ext_id = 'tg:twice/1' AND owner_id = ?", cid), 1, 'допис — у тій спільноті, яку показують «Новини»');
  await admin.del('/admin/telegram/twice');
});

test('телефон: через мобільний інтернет — лише з дозволу; «лише текст» — фото докачуються через Wi‑Fi', async () => {
  assert.equal((await admin.get('/admin/telegram')).body.network, null, 'на ноутбуці мережу не знаємо — вантажимо все');
  fs.writeFileSync(netFile, 'mobile');
  let s = (await admin.get('/admin/telegram')).body;
  assert.equal(s.network, 'mobile');
  assert.equal(s.mobile, 'off', 'типово — лише Wi‑Fi');

  const t = nowSec();
  pages.set('mobnews', tgPage({ username: 'mobnews', title: 'Мобільні', avatar: cdn('avatar_m'), posts: [
    { id: 1, date: t - 120, html: 'Просто текст' },
    { id: 2, date: t - 60, html: 'З фото', photo: cdn('photo_m2') },
    { id: 3, date: t - 30, photo: cdn('photo_m3') }, // лише фото, без підпису
  ] }));
  const mark = hits.length;
  assert.equal((await admin.post('/admin/telegram', { username: 'mobnews' })).status, 201);
  s = (await admin.post('/admin/telegram/refresh')).body;
  assert.equal(s.running, false);
  assert.equal(s.waiting, 'wifi');
  assert.deepEqual(hits.slice(mark), [], 'через мобільний інтернет без дозволу в Telegram не ходили');

  assert.equal((await admin.patch('/admin/telegram', { mobile: 'всі' })).status, 400);
  assert.equal((await olena.patch('/admin/telegram', { mobile: 'full' })).status, 403);
  // «лише текст»: дописи є, але без фото й аватара; допис лише з фото — з поясненням, а не порожній
  assert.equal((await admin.patch('/admin/telegram', { mobile: 'text' })).body.mobile, 'text');
  await waitFor(() => q.val("SELECT COUNT(*) FROM posts WHERE ext_id LIKE 'tg:mobnews/%'") === 3);
  await waitFor(async () => !(await admin.get('/admin/telegram')).body.running);
  assert.equal(q.val("SELECT photo_id FROM posts WHERE ext_id = 'tg:mobnews/2'"), null);
  assert.match(q.val("SELECT text FROM posts WHERE ext_id = 'tg:mobnews/3'"), /Фото завантажиться через Wi.Fi/);
  assert.ok(!hits.slice(mark).some((h) => /photo_m|avatar_m/.test(h)), 'фото не завантажували');
  s = (await admin.get('/admin/telegram')).body;
  assert.equal(s.waiting, 'photos');
  assert.equal(s.items.find((c) => c.username === 'mobnews').avatar, null);

  // поки не було Wi‑Fi, ці дописи зникли з останньої сторінки каналу — фото однаково докачуються за збереженою адресою
  pages.set('mobnews', tgPage({ username: 'mobnews', title: 'Мобільні', avatar: cdn('avatar_m'), posts: [{ id: 4, date: t - 10, html: 'Новіше' }] }));
  fs.writeFileSync(netFile, 'wifi');
  tg.networkChanged();
  await waitFor(() => q.val("SELECT photo_id FROM posts WHERE ext_id = 'tg:mobnews/3'") && q.val("SELECT photo_id FROM posts WHERE ext_id = 'tg:mobnews/2'"));
  await waitFor(async () => !(await admin.get('/admin/telegram')).body.running);
  assert.equal(q.val("SELECT text FROM posts WHERE ext_id = 'tg:mobnews/3'"), '', 'з фото пояснення прибрано');
  assert.equal(q.val("SELECT text FROM posts WHERE ext_id = 'tg:mobnews/2'"), 'З фото');
  s = (await admin.get('/admin/telegram')).body;
  assert.equal(s.waiting, null);
  assert.ok(s.items.find((c) => c.username === 'mobnews').avatar);
  assert.equal(q.val("SELECT COUNT(*) FROM posts WHERE ext_id LIKE 'tg:mobnews/%'"), 4, 'дописи не задвоїлися');

  // Wi‑Fi зник, поки читалася сторінка каналу: фото вже не тягнемо мобільним — відкладаємо
  pages.set('mobnews', tgPage({ username: 'mobnews', title: 'Мобільні', posts: [{ id: 5, date: t - 5, html: 'Ще', photo: cdn('photo_m5') }] }));
  onPage = (u) => u === 'mobnews' && fs.writeFileSync(netFile, 'mobile');
  try {
    await tg.importChannel('mobnews');
  } finally {
    onPage = null;
  }
  assert.ok(q.val("SELECT 1 FROM posts WHERE ext_id = 'tg:mobnews/5'"));
  assert.ok(!hits.some((h) => /photo_m5/.test(h)), 'фото посеред зміни мережі не завантажували');
  assert.ok(q.val("SELECT 1 FROM tg_photo_wait WHERE ext_id = 'tg:mobnews/5'"), 'воно чекає на Wi‑Fi');

  // без мережі — нікуди не ходимо
  fs.writeFileSync(netFile, 'none');
  const mark2 = hits.length;
  assert.equal((await admin.post('/admin/telegram/refresh')).body.waiting, 'wifi');
  assert.deepEqual(hits.slice(mark2), []);
  await admin.patch('/admin/telegram', { mobile: 'off' });
  fs.rmSync(netFile, { force: true });
});

test('свої пристрої: канал, який людина прибрала, для неї прибраний, хоч на спільному вузлі його ще читає інша', async () => {
  const { stateOf } = await import('../src/p2p/channels.js');
  pages.set('shared_ch', tgPage({ username: 'shared_ch', title: 'Спільний', posts: [{ id: 1, date: nowSec() - 60, html: 'Текст' }] }));
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('shared_ch', 0)");
  await tg.importChannel('shared_ch');
  const cid = q.val("SELECT community_id FROM tg_channels WHERE username = 'shared_ch'");
  assert.equal((await olena.post(`/news/${cid}/subscribe`)).status, 200, 'Олена читає канал');
  // Олексій прибрав його на іншому своєму пристрої; тут канал лишився, бо його читає Олена
  q.run("INSERT INTO p2p_tg(user_id, username, added, sub, t) VALUES (?, 'shared_ch', 0, 0, ?)", admin.user.id, Date.now());
  const items = stateOf(admin.user.id).filter((it) => it.u.toLowerCase() === 'shared_ch');
  assert.deepEqual(items.map((it) => it.added), [false], 'один стан на канал — «прибрано», а не «додано» й «прибрано» разом');
  assert.equal(stateOf(olena.user.id).find((it) => it.u === 'shared_ch').sub, true);
  q.run("DELETE FROM p2p_tg WHERE username = 'shared_ch'");
  await admin.del('/admin/telegram/shared_ch');
});

test('«Новини» вперемішку: з тим самим seed порядок той самий від сторінки до сторінки, з іншим — інший', async () => {
  const ids = (r) => r.body.items.map((p) => p.id);
  const byDate = ids(await olena.get('/news', { limit: 50 }));
  assert.ok(byDate.length >= 4, `потрібно кілька новин, є ${byDate.length}`);
  const mixed = async (seed, offset, limit) => ids(await olena.get('/news', { order: 'random', seed, offset, limit }));
  const paged = [...(await mixed(7, 0, 2)), ...(await mixed(7, 2, 50))];
  assert.deepEqual([...paged].sort((a, b) => a - b), [...byDate].sort((a, b) => a - b), 'усі новини, кожна раз');
  assert.deepEqual(await mixed(7, 0, 50), paged, 'та сама перестановка за тим самим seed');
  const others = await Promise.all([8, 9, 10, 11, 12].map((s) => mixed(s, 0, 50)));
  assert.ok(others.some((o) => JSON.stringify(o) !== JSON.stringify(paged)), 'новий seed — новий порядок');
  assert.ok([paged, ...others].some((o) => JSON.stringify(o) !== JSON.stringify(byDate)), 'не просто за датою');
});

test('відео з Telegram: увімкнули — сервер забирає файл раз і віддає адресу; завелике — «дивіться в Telegram»', async () => {
  const t = nowSec();
  pages.set('vidnews', tgPage({
    username: 'VidNews',
    title: 'Відео',
    posts: [
      { id: 1, date: t - 100, html: 'Коротке відео', video: true, thumb: cdn('vthumb1'), src: 'https://cdn4.telesco.pe/file/clip1.mp4?token=abc&amp;x=1' },
      { id: 2, date: t - 50, html: 'Довге відео', video: true, thumb: cdn('vthumb2') },
    ],
  }));
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('VidNews', ?)", t);
  try {
    assert.equal(await tg.importChannel('VidNews'), 2);
    const channel = q.val("SELECT community_id FROM tg_channels WHERE username = 'VidNews'");
    const items = (await olena.get('/news', { channel, limit: 10 })).body.items;
    const short = items.find((p) => p.text.startsWith('Коротке'));
    const long = items.find((p) => p.text.startsWith('Довге'));
    assert.ok(short.text.endsWith(tg.VIDEO_MARK) && short.photo, 'обкладинка й позначка відео, як і раніше');

    const before = hits.length;
    const r = await olena.post(`/news/${short.id}/video`);
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.match(r.body.url, /^\/media\/tgvideo\/[0-9a-f]{32}\.mp4$/);
    assert.deepEqual(fs.readFileSync(srv.mediaPath(r.body.url)), CLIP);
    assert.ok(hits.slice(before).includes('https://cdn4.telesco.pe/file/clip1.mp4?token=abc&x=1'), 'свіжа адреса зі сторінки поста, &amp; розкодовано');
    const once = hits.length;
    assert.equal((await olena.post(`/news/${short.id}/video`)).body.url, r.body.url);
    assert.equal(hits.length, once, 'вдруге — вже з диска, без Telegram');

    const big = await olena.post(`/news/${long.id}/video`);
    assert.equal(big.status, 404);
    assert.equal(big.body.telegram, true, 'застосунок запропонує відкрити в Telegram');
    const plain = (await olena.get('/news', { limit: 50 })).body.items.find((p) => !p.text.endsWith(tg.VIDEO_MARK));
    assert.equal((await olena.post(`/news/${plain.id}/video`)).status, 404, 'допис без відео');

    // до своїх відео — своя копія з обкладинкою поста, вдруге не дублюється
    const mine = await olena.post(`/videos/from-news/${short.id}`);
    assert.equal(mine.status, 201, JSON.stringify(mine.body));
    assert.equal(mine.body.title, 'Коротке відео');
    assert.match(mine.body.description, /t\.me\/vidnews\/1$/);
    assert.equal((await olena.post(`/videos/from-news/${short.id}`)).body.id, mine.body.id);
    const copy = q.get('SELECT file, thumb FROM videos WHERE id = ?', mine.body.id);
    assert.ok(copy.thumb, 'обкладинка з поста');
    assert.equal((await olena.post(`/videos/from-news/${long.id}`)).body.telegram, true, 'завелике не додається');

    tg.removeChannel('VidNews');
    assert.ok(!fs.existsSync(srv.mediaPath(r.body.url)), 'канал прибрали — і його відео з диска');
    assert.ok(fs.existsSync(srv.mediaPath(`/media/${copy.file}`)), 'а своя копія лишається');
    assert.equal((await olena.get(`/videos/${mine.body.id}`)).status, 200);
    await olena.del(`/videos/${mine.body.id}`);
  } finally {
    tg.removeChannel('VidNews');
  }
});

/* ---------- Прочитане: прогорнуте й «Видаляти прочитані» ---------- */

function readPage(extra = []) {
  const t = nowSec();
  return tgPage({
    username: 'ReadNews',
    title: 'Читанка',
    posts: [
      { id: 1, date: t - 600, html: 'Перша новина', photo: cdn('read1') },
      { id: 2, date: t - 500, html: 'Друга новина' },
      { id: 3, date: t - 400, html: 'Третя новина', photo: cdn('read3') },
      { id: 4, date: t - 300, html: 'Четверта новина' },
      { id: 5, date: t - 200, html: 'Пʼята новина' },
      { id: 6, date: t - 100, html: 'Шоста новина' },
      ...extra,
    ],
  });
}
let readCh;
let taras;
const unreadIn = async (who, ch) => (await who.get('/news')).body.channels.find((c) => c.id === ch).unread;
const readTexts = async (who) => (await who.get('/news', { channel: readCh, limit: 50 })).body.items.map((p) => p.text);

test('прогорнуте в «Новинах» — прочитане: лічильник меншає, сторінки «Непрочитаних» не зсуваються, у інших — своє', async () => {
  pages.set('readnews', readPage());
  q.run("INSERT INTO tg_channels(username, added_at) VALUES ('ReadNews', ?)", nowSec());
  assert.equal(await tg.importChannel('ReadNews'), 6);
  readCh = q.val("SELECT community_id FROM tg_channels WHERE username = 'ReadNews'");

  const first = (await olena.get('/news', { channel: readCh, limit: 2 })).body;
  assert.equal(first.channels.find((c) => c.id === readCh).unread, 6);
  assert.equal(first.delete_read, false);
  assert.deepEqual(first.items.map((p) => [p.text, p.unread]), [['Шоста новина', true], ['Пʼята новина', true]]);
  // прогорнула дві перші
  const seen = await olena.post('/news/seen', { ids: first.items.map((p) => p.id) });
  assert.equal(seen.status, 200);
  assert.equal(seen.body.unread[readCh], 4);
  const again = (await olena.get('/news', { channel: readCh, limit: 2 })).body.items;
  assert.deepEqual(again.map((p) => !!p.unread), [false, false], 'прочитані більше не позначені');

  // «Непрочитані»: наступна сторінка — після останнього показаного; з offset прочитане зсунуло б її й дві новини пропали б
  const u1 = (await olena.get('/news', { channel: readCh, unread: 1, limit: 2 })).body.items;
  assert.deepEqual(u1.map((p) => p.text), ['Четверта новина', 'Третя новина']);
  await olena.post('/news/seen', { ids: u1.map((p) => p.id) });
  const u2 = (await olena.get('/news', { channel: readCh, unread: 1, limit: 2, after: u1[1].id, after_t: u1[1].created_at })).body;
  assert.deepEqual(u2.items.map((p) => p.text), ['Друга новина', 'Перша новина']);
  assert.equal(u2.channels, undefined, 'наступна сторінка — без списку каналів');
  // вперемішку: так само сторінками після останнього — кожна новина рівно раз
  const ids = [];
  let after = 0;
  for (let i = 0; i < 5; i++) {
    const items = (await olena.get('/news', { channel: readCh, order: 'random', seed: 77, limit: 2, ...(after ? { after } : {}) })).body.items;
    if (!items.length) break;
    ids.push(...items.map((p) => p.id));
    after = items.at(-1).id;
  }
  assert.equal(ids.length, 6);
  assert.equal(new Set(ids).size, 6);
  assert.deepEqual(ids, (await olena.get('/news', { channel: readCh, order: 'random', seed: 77, limit: 6 })).body.items.map((p) => p.id), 'той самий порядок, що й однією сторінкою');

  // сміття, чужі й неіснуючі id — пропускаються
  const mine = q.run("INSERT INTO posts(owner_type, owner_id, author_id, text, created_at) VALUES ('user', ?, ?, 'Мій допис', ?)", olena.user.id, olena.user.id, nowSec()).id;
  assert.equal((await olena.post('/news/seen', { ids: ['x', -1, 999999, mine] })).body.unread[readCh], 2);
  assert.equal(q.val('SELECT COUNT(*) FROM news_seen WHERE post_id = ?', mine), 0);
  assert.deepEqual((await olena.post('/news/seen', { ids: 'не список' })).body.unread[readCh], 2);
  q.run('DELETE FROM posts WHERE id = ?', mine);

  // у іншої людини — усе ще 6
  taras = await srv.register('taras', 'Тарас');
  assert.equal(await unreadIn(taras, readCh), 6);
  // «Позначити канал прочитаним»: прогорнуте до позначки більше не потрібне
  await olena.post('/news/read', { channel: readCh });
  assert.equal(await unreadIn(olena, readCh), 0);
  assert.equal(q.val('SELECT COUNT(*) FROM news_seen s JOIN posts p ON p.id = s.post_id WHERE s.user_id = ? AND p.owner_id = ?', olena.user.id, readCh), 0);
});

test('«Видаляти прочитані»: лише власник; прочитане зникає з фото, закладки й поширене лишаються, з Telegram не повертається', async () => {
  const items = (await olena.get('/news', { channel: readCh, limit: 50 })).body.items;
  const by = (s) => items.find((p) => p.text.startsWith(s));
  const photoDisk = srv.mediaPath(by('Перша').photo.url);
  assert.ok(fs.existsSync(photoDisk));
  assert.equal((await taras.post(`/posts/${by('Друга').id}/bookmark`)).status, 200);
  assert.equal((await admin.post(`/posts/${by('Третя').id}/repost`, {})).status, 201);
  // дві свіжі новини — їх ще ніхто не читав
  pages.set('readnews', readPage([{ id: 7, date: nowSec() - 50, html: 'Сьома новина' }, { id: 8, date: nowSec() - 40, html: 'Восьма новина' }]));
  assert.equal(await tg.importChannel('ReadNews'), 2);

  assert.equal((await olena.patch('/admin/telegram', { delete_read: true })).status, 403, 'лише власник пристрою');
  assert.equal((await admin.patch('/admin/telegram', { delete_read: 'так' })).status, 400);
  assert.equal(await readTexts(olena).then((t) => t.length), 8, 'поки не ввімкнено — нічого не зникає');

  // увімкнули: те, що Олена вже прочитала, зникає одразу — для всіх; збережене Тарасом і поширене Олексієм лишається
  const on = await admin.patch('/admin/telegram', { delete_read: true });
  assert.equal(on.status, 200);
  assert.equal(on.body.delete_read, true);
  assert.ok(on.body.removed >= 4, `стерто ${on.body.removed}`);
  assert.deepEqual(await readTexts(taras), ['Восьма новина', 'Сьома новина', 'Третя новина', 'Друга новина']);
  assert.ok(await gone(photoDisk), 'фото прочитаної новини прибрано з диска');
  assert.equal((await olena.get('/news')).body.delete_read, true);
  assert.equal((await admin.get('/admin/telegram')).body.delete_read, true);

  // Тарас прогорнув «Сьому»: поки він гортає — вона ще є (можна повернутися й зберегти), зникає, коли «Новини» відкривають знову
  const seventh = (await taras.get('/news', { channel: readCh, limit: 50 })).body.items.find((p) => p.text === 'Сьома новина');
  assert.equal((await taras.post('/news/seen', { ids: [seventh.id] })).body.unread[readCh], 3);
  assert.equal(q.val('SELECT COUNT(*) FROM posts WHERE id = ?', seventh.id), 1);
  assert.deepEqual(await readTexts(olena), ['Восьма новина', 'Третя новина', 'Друга новина']);
  // з Telegram прочитане знову не приходить
  q.run('UPDATE tg_channels SET checked_at = 0');
  assert.equal(await tg.importChannel('ReadNews'), 0);
  assert.equal(await readTexts(olena).then((t) => t.length), 3);

  // вимкнули — прочитане лишається
  const off = await admin.patch('/admin/telegram', { delete_read: false });
  assert.deepEqual([off.body.delete_read, off.body.removed], [false, 0]);
  const eighth = (await taras.get('/news', { channel: readCh })).body.items.find((p) => p.text === 'Восьма новина');
  await taras.post('/news/seen', { ids: [eighth.id] });
  assert.deepEqual(await readTexts(olena), ['Восьма новина', 'Третя новина', 'Друга новина']);
  assert.equal(tg.cleanupOld(), 0);
  // щогодинне прибирання теж стирає прочитане, коли галочку ввімкнено
  q.run("UPDATE settings SET value = '1' WHERE key = 'news_delete_read'");
  assert.equal(tg.cleanupOld(), 1);
  assert.deepEqual(await readTexts(olena), ['Третя новина', 'Друга новина']);
  await admin.patch('/admin/telegram', { delete_read: false });
});

test('Очищення Telegram вимагає вибору каналу або всіх, зберігає закладки, поширення та позицію імпорту', async () => {
  pages.set('readnews', readPage([{ id: 9, date: nowSec() - 20, html: 'Девʼята новина' }]));
  assert.equal(await tg.importChannel('ReadNews'), 1);
  const clear = (channel) => admin.post('/admin/telegram/clear', { channel });
  assert.equal((await olena.post('/admin/telegram/clear', { channel: 0 })).status, 403);
  assert.equal((await clear()).status, 400);
  assert.equal((await clear('0')).status, 400);
  assert.equal((await clear(9999999)).status, 404);
  const ordinary = () => q.val("SELECT COUNT(*) FROM posts WHERE ext_id IS NULL OR ext_id NOT LIKE 'tg:%'");
  const before = ordinary();
  const channels = () => q.val('SELECT COUNT(*) FROM tg_channels');
  const count = channels();
  assert.equal((await clear(readCh)).body.removed, 1);
  assert.equal(await tg.importChannel('ReadNews'), 0);
  assert.ok((await clear(0)).body.removed > 0);
  assert.equal((await clear(0)).body.removed, 0);
  assert.deepEqual(await readTexts(olena), ['Третя новина', 'Друга новина']);
  assert.equal(ordinary(), before);
  assert.equal(channels(), count);
});

test('Розважальна добірка додається один раз, призупинені канали лишаються вимкненими', async () => {
  const endpoint = '/admin/telegram/entertainment';
  assert.equal((await taras.post(endpoint, {})).status, 403);
  const picks = (await admin.get('/admin/telegram')).body.entertainment;
  const [first] = picks;
  q.run('INSERT INTO tg_channels(username, enabled, added_at) VALUES (?, 0, ?)', first.username.toUpperCase(), nowSec());
  for (const { username, title } of picks) pages.set(username.toLowerCase(), tgPage({ username, title, posts: [] }));
  assert.equal((await admin.post(endpoint, {})).body.added, picks.length - 1);
  assert.equal((await admin.post(endpoint, {})).body.added, 0);
  assert.equal(q.val('SELECT enabled FROM tg_channels WHERE username = ?', first.username), 0);
  await Promise.all(picks.slice(1).map(({ username }) => tg.importChannel(username)));
});
