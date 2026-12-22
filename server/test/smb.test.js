// Папка на NAS напряму по SMB. NAS тут — справжній Samba на тимчасовій теці (якщо його встановлено:
// brew install samba або apt install samba; див. samba.js); без нього перевіряється лише розбір адрес.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import { startServer, waitFor } from './helpers.js';
import { video, wav, hasFfmpeg } from './fixtures.js';
import { makeSamba, freePort, noSamba, USER } from './samba.js';

const noFfmpeg = noSamba || (hasFfmpeg ? false : 'ffmpeg не встановлено');

const PASS = 'nas-pass1';

test('адреса NAS: smb://, \\\\nas\\…, //nas/…, порт, логін в адресі', async () => {
  // модулі сервера — лише після startServer: він задає тимчасову теку з даними
  const { parseSmb } = await import('../src/smb.js');
  assert.deepEqual(parseSmb('smb://NAS.local/Video/Фільми/'), { host: 'nas.local', port: 445, share: 'Video', dir: 'Фільми', user: '', url: 'smb://nas.local/Video/Фільми' });
  assert.equal(parseSmb('\\\\nas\\Video\\Кіно 2024').url, 'smb://nas/Video/Кіно 2024');
  assert.equal(parseSmb('//192.168.0.10/Music').url, 'smb://192.168.0.10/Music');
  assert.deepEqual(parseSmb('smb://oleksii@nas:4455/Video'), { host: 'nas', port: 4455, share: 'Video', dir: '', user: 'oleksii', url: 'smb://nas:4455/Video' });
  assert.equal(parseSmb('smb://nas/Video/%D0%9A%D1%96%D0%BD%D0%BE').dir, 'Кіно', 'адреса, скопійована з Finder');
  assert.equal(parseSmb('smb://nas').share, '');
  // збережена адреса розбирається знову в ті самі імена: буквальний «%» у назві папки не декодується вдруге
  const lit = parseSmb('\\\\nas\\Video\\Season%20Final');
  assert.equal(lit.dir, 'Season%20Final', 'шлях Windows — буквальний');
  assert.equal(lit.url, 'smb://nas/Video/Season%2520Final');
  assert.equal(parseSmb(lit.url).dir, 'Season%20Final');
  assert.equal(parseSmb('smb://nas/Video/Season%2520Final').dir, 'Season%20Final');
  const spaced = parseSmb('smb://nas/Video/Pearl%20Jam');
  assert.equal(spaced.dir, 'Pearl Jam');
  assert.equal(spaced.url, 'smb://nas/Video/Pearl Jam', 'читабельно, як і було');
  assert.equal(parseSmb(spaced.url).dir, 'Pearl Jam');
  assert.throws(() => parseSmb('smb://nas/Video/../секрет'), /шлях/);
  assert.throws(() => parseSmb('smb://nas/Video/Season%2F1'), /шлях/);
  assert.throws(() => parseSmb('smb://nas:0/Video'), /порт/);
  assert.throws(() => parseSmb('smb://bad%name@nas/Video'), { status: 400 });
  assert.throws(() => parseSmb('smb://'), /адресу NAS/);
});

let nasd;
let port;
let srv;
let owner;
let olena;
let films;
let music;
let clip;
const big = crypto.randomBytes(6 * 1024 * 1024);

before(async () => {
  srv = await startServer();
  if (noSamba) return;
  owner = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
  clip = hasFfmpeg ? await video('c.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']) : crypto.randomBytes(300000);
  const files = {
    'Video/Мій фільм.mp4': clip,
    'Video/Серіали/Серія 1.mkv': hasFfmpeg ? await video('s.mkv', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'ac3']) : Buffer.from('mkv'),
    'Video/.приховане/таємне.mp4': clip,
    'Video/@eaDir/кадр.mp4': clip,
    'Video/опис.txt': 'не відео',
    'Video/Серіали/Великий.mp4': big,
    'Music/Океан Ельзи/01 - Обійми.wav': wav(1),
  };
  // більше, ніж уміщує одна відповідь NAS на перелік папки (64 КБ)
  for (let i = 1; i <= 700; i++) files[`Video/Багато/Епізод з дуже довгою назвою, щоб сторінок було кілька — ${i}.mp4`] = 'x';
  nasd = await makeSamba({ files, shares: { Video: 'read only = yes', Music: 'read only = yes\n  guest ok = yes' }, pass: PASS });
  port = nasd.port;
});

after(async () => {
  (await import('../src/smb.js')).smbCloseAll();
  await srv?.close();
  await nasd?.close();
});

const nas = (share = 'Video') => `smb://127.0.0.1:${port}/${share}`;
const fetchUrl = (url, opts) => fetch(srv.base + url, opts);

test('додати папку: що не так з NAS — людською мовою', { skip: noSamba }, async () => {
  const add = (body) => owner.post('/device/library', { kind: 'video', ...body }).then((r) => [r.status, r.body.error]);
  assert.deepEqual(await add({ path: nas(), user: USER, password: 'не той' }), [400, 'NAS не прийняв логін чи пароль']);
  assert.equal((await owner.post('/device/library', { kind: 'video', path: nas(), user: USER, password: 'не той' })).body.login, true, 'вкладка попросить логін');
  const [, noShare] = await add({ path: nas('Кіно'), user: USER, password: PASS });
  assert.match(noShare, /немає спільної папки «Кіно»\. Є: Video, Music/);
  assert.match((await add({ path: `smb://127.0.0.1:${port}`, user: USER, password: PASS }))[1], /Вкажіть і спільну папку: smb:\/\/127\.0\.0\.1\/Video/);
  assert.match((await add({ path: `${nas()}/Немає такої`, user: USER, password: PASS }))[1], /Такої папки на NAS немає/);
  assert.match((await add({ path: `${nas()}/опис.txt`, user: USER, password: PASS }))[1], /файл, а не папка/);
  assert.match((await add({ path: `smb://127.0.0.1:${await freePort()}/Video` }))[1], /не приймає SMB-підключень/);
  assert.match((await add({ path: 'smb://nas-nemae.invalid/Video' }))[1], /Не знайшли «nas-nemae\.invalid»/);
});

test('знайдений диск: його спільні папки з логіном; неправильний пароль — просимо ще раз', { skip: noSamba }, async () => {
  const shares = (body) => owner.post('/device/library/nas/shares', { address: `127.0.0.1:${port}`, ...body });
  const ok = await shares({ user: USER, password: PASS });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.shares.map((x) => x.name).sort(), ['Music', 'Video'], 'службових (IPC$) немає');
  assert.equal(ok.body.shares.find((x) => x.name === 'Video').url, nas('Video'));
  assert.deepEqual((await shares({ user: USER, password: 'не той' })).body, { login: 'NAS не прийняв логін чи пароль' });
  // зайти в спільну папку й обрати папку в ній: службове приховано, скільки відео в самій папці
  const dirs = (url, auth = { user: USER, password: PASS }) => owner.post('/device/library/nas/dirs', { url, ...auth }).then((r) => r.body);
  const video = await dirs(nas('Video'));
  assert.deepEqual(video.dirs.map((d) => d.name), ['Багато', 'Серіали']);
  assert.equal(video.dirs[1].url, `${nas('Video')}/Серіали`);
  assert.deepEqual([video.videos, video.audios], [1, 0], '«Мій фільм.mp4»; опис.txt не рахується');
  assert.deepEqual((await dirs(video.dirs[1].url)).dirs, [], 'вглиб');
  assert.match((await dirs(nas('Video'), {})).login, /[Гг]ост/, 'гостям Video закрита — просимо логін');
  assert.deepEqual((await dirs(nas('Music'), {})).dirs.map((d) => d.name), ['Океан Ельзи'], 'відкрита для гостей');
  assert.equal((await olena.post('/device/library/nas/shares', { address: `127.0.0.1:${port}` })).status, 403);
});

test('додати папку з NAS: пароль нікому не віддається', { skip: noSamba }, async () => {
  assert.equal((await olena.post('/device/library', { path: nas(), kind: 'video', user: USER, password: PASS })).status, 403);
  const r = await owner.post('/device/library', { name: 'Фільми', path: `\\\\127.0.0.1:${port}\\Video\\`, kind: 'video', user: USER, password: PASS });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  films = r.body;
  assert.equal(films.path, nas(), 'адреса в одному вигляді');
  assert.equal(films.nas, true);
  assert.equal(films.user, USER);
  assert.equal(films.error, '');
  assert.equal((await owner.post('/device/library', { path: nas(), kind: 'video', user: USER, password: PASS })).status, 409);
  const list = JSON.stringify((await owner.get('/device/library')).body);
  assert.ok(!list.includes(PASS), 'пароля немає навіть у налаштуваннях');
  assert.deepEqual((await olena.get('/library')).body.items, [{ id: films.id, name: 'Фільми', kind: 'video' }]);
});

test('папка на NAS: розміри, вкладені папки, службове приховано, велика папка — уся', { skip: noSamba }, async () => {
  const root = (await olena.get(`/library/${films.id}/browse`)).body;
  assert.deepEqual(root.dirs.map((d) => d.name), ['Багато', 'Серіали']);
  assert.deepEqual(root.files.map((f) => [f.name, f.size]), [['Мій фільм.mp4', clip.length]]);
  assert.ok(root.files[0].mtime > 0);
  const many = (await olena.get(`/library/${films.id}/browse`, { path: 'Багато' })).body;
  assert.equal(many.files.length, 700);
  assert.match(many.files[699].name, /— 700\.mp4$/, 'природний порядок');
  for (const p of ['..', '../Music', 'Серіали/../..', '.приховане', '@eaDir']) {
    const r = await olena.get(`/library/${films.id}/browse`, { path: p });
    assert.ok([400, 404].includes(r.status), `${p}: ${r.status}`);
  }
  assert.equal((await olena.post(`/library/${films.id}/play`, { path: 'опис.txt' })).status, 404);
});

test('відео з NAS: перемотування (Range), HEAD, ETag; файл той самий до байта', { skip: noSamba }, async () => {
  const r = (await olena.post(`/library/${films.id}/play`, { path: 'Мій фільм.mp4' })).body;
  assert.equal(r.status, 'ready');
  assert.equal(r.mode, 'direct');
  assert.equal(r.size, clip.length);

  const full = await fetchUrl(r.url);
  assert.equal(full.status, 200);
  assert.equal(full.headers.get('content-type'), 'video/mp4');
  assert.equal(full.headers.get('accept-ranges'), 'bytes');
  assert.ok(Buffer.from(await full.arrayBuffer()).equals(clip));

  const part = await fetchUrl(r.url, { headers: { range: 'bytes=1000-1999' } });
  assert.equal(part.status, 206);
  assert.equal(part.headers.get('content-range'), `bytes 1000-1999/${clip.length}`);
  assert.ok(Buffer.from(await part.arrayBuffer()).equals(clip.subarray(1000, 2000)));
  const tail = await fetchUrl(r.url, { headers: { range: 'bytes=-100' } });
  assert.ok(Buffer.from(await tail.arrayBuffer()).equals(clip.subarray(-100)));

  const head = await fetchUrl(r.url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(clip.length));
  assert.equal((await fetchUrl(r.url, { headers: { range: `bytes=${clip.length + 10}-` } })).status, 416);
  // fetch до умовного запиту сам додає Cache-Control: no-cache — тому як браузер, через http.get
  const cached = await new Promise((resolve) => http.get(srv.base + r.url, { headers: { 'if-none-match': full.headers.get('etag') } }, (x) => { x.resume(); resolve(x.statusCode); }));
  assert.equal(cached, 304);

  // браузер перемотав і кинув запит посередині — з’єднання з NAS це не ламає
  const ctl = new AbortController();
  const big = await fetchUrl(r.url, { signal: ctl.signal });
  await big.body.getReader().read();
  ctl.abort();
  const again = await fetchUrl(r.url, { headers: { range: 'bytes=0-9' } });
  assert.ok(Buffer.from(await again.arrayBuffer()).equals(clip.subarray(0, 10)));
  assert.equal((await fetchUrl(r.url.replace(/s=[^&]+/, 's=AAAA'))).status, 403, 'без підпису NAS не відкривається');
});

test('кілька читань з NAS одночасно (браузер, ffmpeg, інші люди) — з’єднання не рветься', { skip: noSamba }, async () => {
  const url = (await olena.post(`/library/${films.id}/play`, { path: 'Серіали/Великий.mp4' })).body.original;
  const parts = await Promise.all([0, 1, 2, 3, 4, 5].map(async (i) => {
    const from = i * 1024 * 1024;
    const x = await fetchUrl(url, { headers: { range: `bytes=${from}-${from + 1024 * 1024 - 1}` } });
    return Buffer.from(await x.arrayBuffer());
  }));
  assert.ok(Buffer.concat(parts).equals(big));
  const whole = await Promise.all([fetchUrl(url), fetchUrl(url), olena.get(`/library/${films.id}/browse`, { path: 'Багато' })]);
  assert.ok(Buffer.from(await whole[0].arrayBuffer()).equals(big));
  assert.ok(Buffer.from(await whole[1].arrayBuffer()).equals(big));
  assert.equal(whole[2].body.files.length, 700);
});

test('MKV з NAS перепаковується, кадр-обкладинка є: ffmpeg читає NAS через сам сервер', { skip: noFfmpeg }, async () => {
  const play = () => olena.post(`/library/${films.id}/play`, { path: 'Серіали/Серія 1.mkv' }).then((x) => x.body);
  const first = await play();
  assert.equal(first.mode, 'remux', JSON.stringify(first));
  const ready = await waitFor(async () => { const x = await play(); return x.status === 'ready' && x; }, { timeout: 60000 });
  const mp4 = await fetchUrl(ready.url);
  assert.equal(mp4.status, 200);
  assert.ok((await mp4.arrayBuffer()).byteLength > 1000);
  const sub = (await olena.get(`/library/${films.id}/browse`, { path: 'Серіали' })).body;
  const thumb = await fetchUrl(sub.files.find((f) => f.name === 'Серія 1.mkv').thumb);
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
});

test('музика з NAS гостем: у загальному списку, слухається', { skip: noSamba }, async () => {
  const r = await owner.post('/device/library', { path: nas('Music'), kind: 'audio' });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  music = r.body;
  assert.equal(music.user, '', 'без логіна — гість');
  const tracks = await waitFor(async () => { const t = (await olena.get('/library/tracks')).body; return t.items?.length && !t.scan?.running && t; }, { timeout: 30000 });
  const t = tracks.items[0];
  assert.deepEqual([t.artist, t.title], ['Океан Ельзи', 'Обійми']);
  const song = await fetchUrl(t.url);
  assert.equal(song.status, 200);
  assert.equal(Number(song.headers.get('content-length')), fs.statSync(nasd.file('Music/Океан Ельзи/01 - Обійми.wav')).size);
});

test('NAS вимкнули — зрозуміла помилка; увімкнули — усе знову працює', { skip: noSamba }, async () => {
  await nasd.stop();
  const off = await olena.get(`/library/${films.id}/browse`);
  assert.equal(off.status, 503);
  assert.match(off.body.error, /^Диск «Фільми» недоступний: NAS 127\.0\.0\.1 не приймає SMB-підключень/);
  assert.match((await owner.get('/device/library')).body.items[0].error, /не приймає/);
  await nasd.start();
  const on = await olena.get(`/library/${films.id}/browse`);
  assert.equal(on.status, 200);
  assert.equal(on.body.files.length, 1);
});

// NAS заснув чи зник з Wi‑Fi без розриву з’єднання: він не відмовляє, а мовчить. Раніше запит чекав без кінця,
// а за ним у черзі — усі інші; у браузері (і WebView на телефоні) 6 таких запитів вішали весь застосунок.
test('NAS завис, а не вимкнувся: на нього чекає лише один запит і не довше 15 с, решта — одразу; ожив — усе працює', { skip: noSamba }, async () => {
  const browse = () => olena.get(`/library/${films.id}/browse`);
  const timed = async (p) => {
    const t = Date.now();
    const r = await p;
    return { status: r.status, error: r.body.error, ms: Date.now() - t };
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  assert.equal((await browse()).status, 200); // з’єднання з NAS уже є
  nasd.pause(); // smbd і його процеси на з’єднання — в одній групі
  try {
    // 1. з’єднання є, NAS замовк: перший запит чекає, ті, що в черзі за ним, — ні
    const first = timed(browse());
    await sleep(300);
    const queued = await Promise.all(Array.from({ length: 7 }, () => timed(browse())));
    for (const r of queued) {
      assert.equal(r.status, 503);
      assert.ok(r.ms < 7000, `запит у черзі чекав ${r.ms} мс`);
    }
    const one = await first;
    assert.equal(one.status, 503);
    assert.match(one.error, /^Диск «Фільми» недоступний: NAS 127\.0\.0\.1 не відповідає/);
    assert.ok(one.ms < 20000, `перший запит чекав ${one.ms} мс`);
    // щойно з’ясувалося, що NAS мовчить, — нові запити не чекають зовсім
    const now = await timed(browse());
    assert.equal(now.status, 503);
    assert.ok(now.ms < 1000, `новий запит чекав ${now.ms} мс`);

    // 2. NAS приймає нове з’єднання, але не відповідає на вхід (так буває з NAS, що заснув)
    await sleep(10500);
    const login = timed(browse());
    await sleep(300);
    const others = await Promise.all(Array.from({ length: 3 }, () => timed(browse())));
    for (const r of others) {
      assert.equal(r.status, 503);
      assert.ok(r.ms < 7000, `запит чекав на вхід до NAS ${r.ms} мс`);
    }
    const l = await login;
    assert.equal(l.status, 503);
    assert.ok(l.ms < 20000, `вхід до NAS чекав ${l.ms} мс`);
  } finally {
    nasd.resume();
  }
  // 3. ожив — за кілька секунд усе знову працює, без перезапуску сервера
  await waitFor(async () => (await browse()).status === 200, { timeout: 25000 });
  assert.equal((await browse()).body.files.length, 1);
});
