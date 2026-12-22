// Подкасти без інтернету: каталог, стрічки й звук віддає свій маленький «сайт» на 127.0.0.1 (PODCAST_LAN=1 дозволяє такі адреси).
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { startServer, waitFor, gone } from './helpers.js';
import { png } from './fixtures.js';

const SOUND = Buffer.concat([Buffer.from('ID3'), Buffer.alloc(200000, 5)]);
const site = { feeds: new Map(), hits: [], slow: null };
let web;
let origin;
let srv;
let config;
let q;
let olena;
let taras;

const item = (n, { guid = `e${n}`, extra = '' } = {}) => `<item><title><![CDATA[Випуск ${n} &amp; гості]]></title><guid isPermaLink="false">${guid}</guid>
  <pubDate>${new Date(Date.UTC(2026, 0, n, 10)).toUTCString()}</pubDate><itunes:duration>1:0${n}:05</itunes:duration>
  <description><![CDATA[<p>Опис ${n}</p><script>alert(1)</script><p>Далі <b>жирне</b></p>]]></description>
  <enclosure length="${SOUND.length}" type="audio/mpeg" url="${origin}/hop/${n}.mp3?a=1&amp;b=2"/>${extra}</item>`;
const feed = (items, head = '') => `<?xml version="1.0" encoding="UTF-8"?><!-- <item> --><rss version="2.0" xmlns:itunes="x"><channel>
  <title>Тестовий подкаст</title><link>https://example.com/show</link><itunes:author>Автор</itunes:author><description>Про &lt;b&gt;все&lt;/b&gt;</description>
  <image><url>${origin}/cover.png</url><title>Не ця назва</title></image>${head}${items.join('')}</channel></rss>`;

before(async () => {
  web = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://x');
    site.hits.push(req.url);
    const { pathname } = url;
    if (pathname === '/search') {
      const results = [{ feedUrl: `${origin}/feed/main`, collectionName: 'Тестовий подкаст', artistName: 'Автор', trackCount: 3, artworkUrl600: 'http://192.168.1.1/x.jpg' }, { collectionName: 'Без стрічки' }];
      return res.end(JSON.stringify({ results: url.searchParams.get('term') === 'нічого' ? [] : results }));
    }
    if (pathname === '/lookup') return res.end(JSON.stringify({ results: url.searchParams.get('id') === '77' ? [{ feedUrl: `${origin}/feed/main` }] : [] }));
    if (pathname === '/cover.png') return res.end(png(900, 900));
    if (pathname.startsWith('/hop/')) return res.writeHead(302, { location: `/sound/${pathname.slice(5)}` }).end();
    if (pathname.startsWith('/sound/')) {
      if (pathname === '/sound/3.mp3') return res.writeHead(200, { 'content-type': 'text/html' }).end('<script>alert(1)</script>');
      const m = /^bytes=(\d+)-(\d*)$/.exec(req.headers.range || '');
      const from = m ? Number(m[1]) : 0;
      const to = m?.[2] ? Number(m[2]) : SOUND.length - 1;
      res.writeHead(m ? 206 : 200, { 'content-type': 'audio/mpeg', 'accept-ranges': 'bytes', 'content-length': to - from + 1, ...(m && { 'content-range': `bytes ${from}-${to}/${SOUND.length}` }) });
      if (!site.slow) return res.end(SOUND.subarray(from, to + 1));
      res.write(SOUND.subarray(from, from + 1000));
      return void site.slow.then(() => res.end(SOUND.subarray(from + 1000, to + 1)));
    }
    if (pathname === '/loop') return res.writeHead(302, { location: '/loop' }).end();
    const body = site.feeds.get(pathname);
    if (body === undefined) return res.writeHead(404).end();
    if (req.headers['if-none-match'] === '"v1"' && pathname === '/feed/etag') return res.writeHead(304).end();
    res.writeHead(200, { 'content-type': 'application/rss+xml', etag: '"v1"', 'content-encoding': 'gzip' }).end(zlib.gzipSync(body));
  });
  await new Promise((ok) => web.listen(0, '127.0.0.1', ok));
  origin = `http://127.0.0.1:${web.address().port}`;
  site.feeds.set('/feed/main', feed([item(3), item(2), item(1), '<item><title>Без звуку</title><guid>none</guid></item>']));
  srv = await startServer({ PODCAST_SEARCH: origin, PODCAST_LAN: '1', P2P: '0' });
  ({ config } = await import('../src/config.js'));
  ({ q } = await import('../src/db.js'));
  olena = await srv.register('olena', 'Олена');
  taras = await srv.register('taras', 'Тарас');
});
after(async () => {
  await srv.close();
  web.closeAllConnections();
  await new Promise((ok) => web.close(ok));
});

let main; // id подкасту

test('пошук: лише подкасти зі стрічкою, чужих картинок не беремо; повторний запит — з пам’яті', async () => {
  const r = await olena.get('/podcasts/search', { q: 'тест' });
  assert.equal(r.status, 200);
  assert.deepEqual(r.body.items, [{ feed: `${origin}/feed/main`, title: 'Тестовий подкаст', author: 'Автор', image: '', count: 3, subscribed: false }]);
  const before = site.hits.length;
  await taras.get('/podcasts/search', { q: 'ТЕСТ' });
  assert.equal(site.hits.length, before);
  assert.deepEqual((await olena.get('/podcasts/search', { q: 'нічого' })).body.items, []);
  assert.equal((await srv.anon.get('/podcasts/search', { q: 'тест' })).status, 401);
});

test('подкаст: опис без HTML, обкладинка на сервері, випуски без звуку пропущено', async () => {
  const p = (await olena.post('/podcasts', { feed: `${origin}/feed/main` })).body;
  main = p.id;
  assert.equal(p.title, 'Тестовий подкаст');
  assert.equal(p.about, 'Про все');
  assert.match(p.cover, /^\/media\/podcasts\/\w+\.(jpg|png)$/);
  assert.ok(fs.existsSync(srv.mediaPath(p.cover)));
  const { body } = await olena.get(`/podcasts/${main}`);
  assert.deepEqual(body.items.map((e) => e.title), ['Випуск 3 & гості', 'Випуск 2 & гості', 'Випуск 1 & гості']);
  const [e] = body.items;
  assert.equal(e.duration, 3785);
  assert.equal(e.about, 'Опис 3\nalert(1)Далі жирне'); // теги прибрано, лишився звичайний текст
  assert.deepEqual((await olena.get(`/podcasts/${main}`, { order: 'old', limit: 1 })).body.items.map((x) => x.title), ['Випуск 1 & гості']);
  assert.equal((await olena.get(`/podcasts/${main}`, { q: 'ВИПУСК 2' })).body.count, 1);
  assert.equal((await olena.get(`/podcasts/${main}`, { q: '%' })).body.count, 0);
});

test('посилання з Apple Podcasts відкриває той самий подкаст; не подкаст — зрозуміла помилка', async () => {
  assert.equal((await olena.post('/podcasts', { feed: 'https://podcasts.apple.com/ua/podcast/test/id77' })).body.id, main);
  assert.equal((await olena.post('/podcasts', { feed: 'https://podcasts.apple.com/ua/podcast/test/id78' })).status, 404);
  assert.equal((await olena.post('/podcasts', { feed: `${origin}/search` })).status, 422);
  assert.equal((await olena.post('/podcasts', { feed: `${origin}/loop` })).status, 502);
  assert.equal((await olena.post('/podcasts', { feed: 'file:///etc/passwd' })).status, 400);
  assert.equal((await olena.post('/podcasts', {})).status, 400);
});

test('домашня мережа закрита: ні стрічка, ні звук туди не ведуть', async () => {
  const { isPublic } = await import('../src/outside.js');
  for (const ip of ['127.0.0.1', '10.0.0.1', '172.20.1.1', '192.168.1.1', '169.254.169.254', '100.64.0.1', '0.0.0.0', '::1', '::', 'fe80::1', 'fd12::1', '::ffff:127.0.0.1', '::ffff:7f00:1', '::ffff:c0a8:101', '64:ff9b::c0a8:101', 'не адреса']) assert.equal(isPublic(ip), false, ip);
  for (const ip of ['8.8.8.8', '1.1.1.1', '172.32.0.1', '2606:4700::1111', '64:ff9b::808:808']) assert.equal(isPublic(ip), true, ip);
  const [e] = (await olena.get(`/podcasts/${main}`, { order: 'old' })).body.items;
  config.podcastLan = false;
  try {
    const hits = site.hits.length;
    for (const host of [origin, origin.replace('127.0.0.1', 'localhost'), origin.replace('127.0.0.1', '0x7f.1'), origin.replace('127.0.0.1', '[::ffff:127.0.0.1]')]) {
      assert.equal((await olena.post('/podcasts', { feed: `${host}/feed/other` })).status, 400, host);
    }
    assert.equal((await fetch(srv.base + e.url)).status, 400);
    assert.equal(site.hits.length, hits, 'жодного запиту в домашню мережу');
  } finally {
    config.podcastLan = true;
  }
});

test('звук: лише за підписаним посиланням, з перемотуванням; сторінку замість звуку не віддаємо', async () => {
  const [e3, , e1] = (await olena.get(`/podcasts/${main}`)).body.items;
  const part = await fetch(srv.base + e1.url, { headers: { range: 'bytes=100-199' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 100-199/${SOUND.length}`);
  assert.equal(part.headers.get('content-type'), 'audio/mpeg');
  assert.equal((await part.arrayBuffer()).byteLength, 100);
  assert.deepEqual(Buffer.from(await (await fetch(srv.base + e1.url)).arrayBuffer()), SOUND);
  assert.equal((await fetch(srv.base + e1.url.replace(/s=.*/, 's=x'))).status, 403);
  assert.equal((await fetch(srv.base + e1.url.replace(`/0/${e1.episode}?`, `/0/${e3.episode}?`))).status, 403);
  const page = await fetch(srv.base + e3.url);
  assert.equal(page.status, 502);
  assert.doesNotMatch(await page.text(), /script/);
});

test('підписка — своя в кожного; нові випуски з’являються, прибрані зі стрічки зникають', async () => {
  assert.equal((await olena.put(`/podcasts/${main}/sub`, {})).body.subscribed, true);
  assert.deepEqual((await olena.get('/podcasts')).body.items.map((p) => p.id), [main]);
  assert.deepEqual((await taras.get('/podcasts')).body.items, []);
  site.feeds.set('/feed/main', feed([item(4), item(3), item(2)]));
  q.run('UPDATE podcasts SET checked_at = 0 WHERE id = ?', main);
  await olena.get('/podcasts'); // оновлює підписки у фоні
  await waitFor(() => q.val('SELECT COUNT(*) FROM podcast_episodes WHERE guid = ?', 'e4') === 1);
  assert.deepEqual((await olena.get('/podcasts')).body.latest.map((e) => e.title.slice(0, 8)), ['Випуск 4', 'Випуск 3', 'Випуск 2']);
});

test('де зупинилися: продовжити з того місця, дослухане — «прослухано»', async () => {
  const { items: [e4, , e2] } = (await olena.get(`/podcasts/${main}`)).body;
  const url = (e) => `/podcasts/episodes/${e.episode}/progress`;
  assert.deepEqual((await olena.put(url(e4), { position: 600, duration: 3600 })).body, { position: 600, done: false });
  assert.deepEqual((await olena.get('/podcasts')).body.started.map((e) => [e.id, e.resume_at]), [[e4.id, 600]]);
  assert.deepEqual((await taras.get('/podcasts')).body.started, []);
  assert.deepEqual((await olena.put(url(e4), { position: 3595, duration: 3600 })).body, { position: 0, done: true });
  assert.deepEqual((await olena.put(url(e2), { position: 0, duration: 0, done: true })).body, { position: 0, done: true });
  assert.deepEqual((await olena.get('/podcasts')).body.started, []);
  for (const position of [-1, 'x', 1e9]) assert.equal((await olena.put(url(e4), { position, duration: 1 })).status, 400);
  for (const invalid of [{ position: null }, { duration: 'x' }, { done: 'false' }]) {
    assert.equal((await olena.put(url(e4), { position: 5, ...invalid })).status, 400);
  }
  assert.equal((await olena.put('/podcasts/episodes/99999/progress', { position: 1 })).status, 404);
});

test('збереження: файл один на всіх, грає без сайту й зникає, коли його прибрав останній', async () => {
  const e = (await olena.get(`/podcasts/${main}`)).body.items.find((x) => x.title.startsWith('Випуск 2'));
  const url = `/podcasts/episodes/${e.episode}/saved`;
  assert.equal((await olena.put(url, {})).body.save, 'saving');
  assert.equal((await taras.put(url, {})).status, 200);
  await waitFor(async () => (await olena.get('/podcasts/saved')).body.items[0]?.save === 'saved');
  const saved = (await taras.get('/podcasts/saved')).body;
  assert.deepEqual([saved.count, saved.size], [1, SOUND.length]);
  assert.deepEqual((await taras.put(url, {})).body, { save: 'saved', size: SOUND.length });
  const file = path.join(srv.dataDir, 'uploads', q.val('SELECT file FROM podcast_episodes WHERE id = ?', e.episode));
  assert.deepEqual(fs.readFileSync(file), SOUND);
  const hits = site.hits.length;
  const part = await fetch(srv.base + e.url, { headers: { range: 'bytes=0-9' } });
  assert.equal(part.status, 206);
  assert.equal((await part.arrayBuffer()).byteLength, 10);
  assert.equal(site.hits.length, hits);
  await olena.del(url);
  assert.ok(fs.existsSync(file));
  assert.equal((await olena.get(`/podcasts/${main}`)).body.items.find((x) => x.id === e.id).size, 0);
  assert.equal((await olena.get('/podcasts/saved')).body.count, 0);
  await taras.del(url);
  assert.ok(await gone(file));
});

test('збереження можна скасувати; не звук — зрозуміла причина й нова спроба', async () => {
  const { items } = (await olena.get(`/podcasts/${main}`)).body;
  const [e4, e3] = items;
  let release;
  site.slow = new Promise((ok) => { release = ok; });
  await olena.put(`/podcasts/episodes/${e4.episode}/saved`, {});
  const dir = path.join(srv.dataDir, 'uploads', 'podcasts');
  await waitFor(() => fs.readdirSync(dir).some((f) => f.endsWith('.part')));
  await olena.del(`/podcasts/episodes/${e4.episode}/saved`);
  await waitFor(() => !fs.readdirSync(dir).some((f) => f.endsWith('.part')));
  release();
  site.slow = null;
  assert.equal(q.val('SELECT file FROM podcast_episodes WHERE id = ?', e4.episode), null);

  await olena.put(`/podcasts/episodes/${e3.episode}/saved`, {});
  const failed = await waitFor(async () => (await olena.get('/podcasts/saved')).body.items.find((x) => x.save === 'failed'));
  assert.match(failed.error, /не звук/);
  assert.equal((await olena.put(`/podcasts/episodes/${e3.episode}/saved`, {})).body.save, 'saving');
  await waitFor(async () => (await olena.get('/podcasts/saved')).body.items[0].save === 'failed');
  await olena.del(`/podcasts/episodes/${e3.episode}/saved`);
});

test('повторне збереження після скасування в черзі завантажує файл один раз', async () => {
  site.feeds.set('/feed/queue', feed([item(5), item(6), item(7)]));
  const { id } = (await olena.post('/podcasts', { feed: `${origin}/feed/queue` })).body;
  const { items } = (await olena.get(`/podcasts/${id}`)).body;
  const urls = items.map((e) => `/podcasts/episodes/${e.episode}/saved`);
  let release;
  site.slow = new Promise((ok) => { release = ok; });
  try {
    for (const url of urls) await olena.put(url, {});
    await olena.del(urls[2]);
    await olena.put(urls[2], {});
    release();
    await waitFor(async () => (await olena.get('/podcasts/saved')).body.items.filter((e) => e.save === 'saved').length === 3);
    assert.equal(site.hits.filter((u) => u === '/sound/5.mp3').length, 1);
  } finally {
    release();
    site.slow = null;
    for (const url of urls) await olena.del(url);
  }
});

test('обірвана стрічка не стирає попередні випуски', async () => {
  const kept = site.feeds.get('/feed/main');
  const prior = (await olena.get(`/podcasts/${main}`)).body.items.map((e) => e.id);
  try {
    site.feeds.set('/feed/main', feed([item(5)]).split('</channel>')[0]);
    q.run('UPDATE podcasts SET checked_at = 0 WHERE id = ?', main);
    const { body } = await olena.get(`/podcasts/${main}`);
    assert.ok(body.podcast.error);
    assert.deepEqual(body.items.map((e) => e.id), prior);
  } finally {
    site.feeds.set('/feed/main', kept);
  }
});

test('сайт не відповідає — показуємо, що є, і причину; без змін стрічка не перечитується', async () => {
  const kept = site.feeds.get('/feed/main');
  site.feeds.delete('/feed/main');
  q.run('UPDATE podcasts SET checked_at = 0 WHERE id = ?', main);
  const { body } = await olena.get(`/podcasts/${main}`);
  assert.equal(body.count, 3);
  assert.match(body.podcast.error, /404/);
  site.feeds.set('/feed/main', kept);

  site.feeds.set('/feed/etag', feed([item(1)]));
  const { id } = (await olena.post('/podcasts', { feed: `${origin}/feed/etag` })).body;
  q.run('UPDATE podcasts SET checked_at = 0 WHERE id = ?', id);
  assert.equal((await olena.get(`/podcasts/${id}`)).body.podcast.error, '');
  assert.ok(q.val('SELECT checked_at FROM podcasts WHERE id = ?', id) > 0);
});

test('прибирання: видалили людину — зникають лише її файли; забуті подкасти зникають, потрібні лишаються', async () => {
  const { sweepPodcasts } = await import('../src/podcasts.js');
  const e = (await olena.get(`/podcasts/${main}`)).body.items.find((x) => x.title.startsWith('Випуск 2'));
  await taras.put(`/podcasts/episodes/${e.episode}/saved`, {});
  await waitFor(async () => (await taras.get('/podcasts/saved')).body.items[0]?.save === 'saved');
  const file = path.join(srv.dataDir, 'uploads', q.val('SELECT file FROM podcast_episodes WHERE id = ?', e.episode));
  (await import('../src/routes/device.js')).deleteUserCompletely(taras.user.id);
  assert.ok(await gone(file));
  q.run('UPDATE podcasts SET checked_at = 1');
  sweepPodcasts();
  assert.deepEqual(q.all('SELECT id FROM podcasts').map((p) => p.id), [main]);
});

test('розбір стрічок: тривалість, кодування, зіпсований і зловмисний XML', async () => {
  const { parseFeed, feedText, seconds } = await import('../src/podcasts.js');
  assert.deepEqual(['1:02:03', '62:03', '90', '', 'пів години', '1:2:3:4', undefined].map(seconds), [3723, 3723, 90, 0, 0, 0, 0]);
  const cp1251 = Buffer.concat([Buffer.from('<?xml version="1.0" encoding="windows-1251"?><a>'), Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xb3, 0xf2])]);
  assert.match(feedText(cp1251), /Привіт$/);
  assert.equal(parseFeed('<html><body>Не подкаст</body></html>'), null);
  assert.equal(parseFeed(''), null);
  assert.equal(parseFeed(feed([])), null);
  const twice = parseFeed(feed([item(1), item(1), item(2, { extra: '<guid>інший</guid>' })]));
  assert.deepEqual(twice.items.map((e) => e.guid), ['e2', 'e1']);
  assert.equal(parseFeed(feed([item(1, { guid: ' ' }), item(2, { guid: ' ' })])).items.length, 2);
  // незакриті теги, лапки й дуже глибоке вкладення не мають ні ламати, ні вішати розбір
  const t = Date.now();
  parseFeed(feed([item(1)]).replace('</guid>', ''));
  parseFeed(`<rss><channel><title>x</title>${'<a>'.repeat(200000)}`);
  parseFeed(`<rss><channel><title>x</title><item><description>${'<'.repeat(300000)}`);
  parseFeed(`<rss><channel><title>x</title>${'<a b="'.repeat(200000)}`);
  parseFeed(`<rss><channel><title>x</title><item><enclosure ${'a'.repeat(300000)}`);
  assert.ok(Date.now() - t < 3000, `${Date.now() - t} мс`);
});

test('PODCASTS=0: розділу немає', async () => {
  assert.equal((await olena.get('/server-info')).body.podcasts, true);
  const [e] = (await olena.get(`/podcasts/${main}`)).body.items;
  config.podcasts = false;
  try {
    assert.equal((await olena.get('/server-info')).body.podcasts, false);
    assert.equal((await olena.get('/podcasts')).status, 404);
    assert.equal((await fetch(srv.base + e.url)).status, 404);
  } finally {
    config.podcasts = true;
  }
});
