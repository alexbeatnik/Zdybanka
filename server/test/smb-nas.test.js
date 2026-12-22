// Різні NAS і те, що з ними буває: лише SMB 3 із шифруванням, старий SMB 1, незвичні імена файлів, фільми понад 4 ГБ,
// файл зник чи змінився, пароль на NAS змінили, NAS зник посеред оновлення списку музики; папка з фото на NAS.
// NAS — справжній Samba (див. samba.js); без нього ці тести пропускаються.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { startServer, waitFor } from './helpers.js';
import { video, wav, hasFfmpeg, png, still, withOrientation, dims } from './fixtures.js';
import { makeSamba, faultProxy, noSamba, USER } from './samba.js';

const PASS = 'nas-pass1';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const GB = 1024 * 1024 * 1024;

// імена, які бувають у справжніх фільмотеках: символи, що мають значення в адресах, апострофи, емодзі,
// «й» і «ї», записані двома знаками (так їх зберігає Mac), і назва на межі довжини (255 байтів)
const NAMES = [
  'Тест #1 & 2 + 50% = 100%.mp4',
  'Кіно (2024) [1080p] {реж. версія}; а,б=в @дім ~1 ^2 !.mp4',
  'Мавка’s story — «Лісова пісня» \'99.mp4',
  'Котики 🐈‍⬛🎬.mp4',
  'Мій кий і їжак'.normalize('NFD') + '.mp4',
  `${'Дуже довга назва '.repeat(7)}`.slice(0, 120) + '.mp4',
];
const DEEP = 'Сезон #2 (100%) & більше';

let srv;
let owner;
let olena;
let nas;
let proxy;
let clip;
let signedUrl;
const big = crypto.randomBytes(4 * 1024 * 1024);
const marker = crypto.randomBytes(1024 * 1024);
const FIVE_GB = 5 * GB;
const AT = 4.5 * GB;

before(async () => {
  srv = await startServer();
  if (noSamba) return;
  owner = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
  clip = hasFfmpeg ? await video('c.mp4', ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac']) : crypto.randomBytes(300000);
  const files = {
    'Video/Фільм.mp4': big,
    'Video/Короткий.mp4': clip,
    [`Video/${DEEP}/Серія 1.mp4`]: clip,
    'Відео й музика/Кліп.mp4': clip,
    'Music/Гурт/01 - Перша.wav': wav(1),
    'Music/Гурт/02 - Друга.wav': wav(1, 550),
    'Music/Інший гурт/01 - Третя.wav': wav(1, 660),
  };
  if (hasFfmpeg) {
    files['Photos/Боком.jpg'] = withOrientation(still('b.jpg', 'testsrc2=size=400x200'), 6);
    files['Photos/Скан.tif'] = still('s.tif', 'smptebars=size=800x600');
    files['Photos/Літо/Море.png'] = png(300, 200);
  }
  for (const n of NAMES) files[`Video/Імена/${n}`] = clip;
  nas = await makeSamba({
    files,
    shares: { Video: 'read only = yes', 'Відео й музика': 'read only = yes', Music: 'read only = yes\n  guest ok = yes', Photos: 'read only = yes' },
    pass: PASS,
  });
  // фільм на 5 ГБ: розріджений файл, на диску займає лише мегабайт позначки на 4,5 ГБ
  const fd = fs.openSync(nas.file('Video/Великий 5 ГБ.mp4'), 'w');
  fs.ftruncateSync(fd, FIVE_GB);
  fs.writeSync(fd, marker, 0, marker.length, AT);
  fs.closeSync(fd);
  proxy = await faultProxy(nas.port);
  ({ signedUrl } = await import('../src/library.js'));
});

after(async () => {
  (await import('../src/smb.js')).smbCloseAll();
  await srv?.close();
  await proxy?.close();
  await nas?.close();
});

const direct = (share = 'Video') => `smb://127.0.0.1:${nas.port}/${share}`;
const via = (share = 'Video') => `smb://127.0.0.1:${proxy.port}/${share}`;
async function addFolder(body) {
  const r = await owner.post('/device/library', { kind: 'video', user: USER, password: PASS, ...body });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return r.body;
}
const fileUrl = (folder, rel) => srv.base + signedUrl('file', folder.id, rel);
const bytes = async (url, range) => {
  const r = await fetch(url, range ? { headers: { range } } : {});
  return { status: r.status, headers: r.headers, buf: Buffer.from(await r.arrayBuffer()) };
};

let films;
let slow; // та сама папка «Video», але через проксі — мережею, якою можна керувати

test('незвичні імена файлів і папок: видно як є, відкриваються, перемотуються; ffmpeg читає їх через адресу', { skip: noSamba }, async () => {
  films = await addFolder({ name: 'Фільми', path: direct() });
  const list = (await olena.get(`/library/${films.id}/browse`, { path: 'Імена' })).body;
  assert.deepEqual(list.files.map((f) => f.name).sort(), [...NAMES].sort());
  for (const f of list.files) {
    const play = await olena.post(`/library/${films.id}/play`, { path: f.path });
    assert.equal(play.status, 200, `${f.name}: ${JSON.stringify(play.body)}`);
    const whole = await bytes(srv.base + play.body.original);
    assert.equal(whole.status, 200, f.name);
    assert.ok(whole.buf.equals(clip), `${f.name}: той самий файл`);
    const part = await bytes(srv.base + play.body.original, 'bytes=100-199');
    assert.ok(part.buf.equals(clip.subarray(100, 200)), f.name);
    if (hasFfmpeg) {
      // ffmpeg дізнався тривалість і розмір кадру — отже, прочитав файл за адресою з цими символами
      assert.equal(play.body.width, 640, `${f.name}: ${JSON.stringify(play.body)}`);
      const thumb = await fetch(srv.base + f.thumb);
      assert.equal(thumb.status, 200, `${f.name}: кадр-обкладинка`);
    }
  }
  // папка з такими ж символами — і перехід у неї, і файл у ній
  const root = (await olena.get(`/library/${films.id}/browse`)).body;
  assert.ok(root.dirs.some((d) => d.name === DEEP));
  const deep = (await olena.get(`/library/${films.id}/browse`, { path: DEEP })).body;
  assert.deepEqual(deep.files.map((f) => f.name), ['Серія 1.mp4']);
  assert.deepEqual(deep.crumbs, [{ name: DEEP, path: DEEP }]);
  assert.ok((await bytes(fileUrl(films, `${DEEP}/Серія 1.mp4`))).buf.equals(clip));
  // спільна папка з пробілами й кирилицею в назві
  const mixed = await addFolder({ name: 'Змішане', path: direct('Відео й музика') });
  assert.deepEqual((await olena.get(`/library/${mixed.id}/browse`)).body.files.map((f) => f.name), ['Кліп.mp4']);
});

test('фільм понад 4 ГБ: розмір правильний, перемотування за 4 ГБ — ті самі байти', { skip: noSamba }, async () => {
  const root = (await olena.get(`/library/${films.id}/browse`)).body;
  assert.equal(root.files.find((f) => f.name === 'Великий 5 ГБ.mp4').size, FIVE_GB);
  const url = fileUrl(films, 'Великий 5 ГБ.mp4');
  const head = await fetch(url, { method: 'HEAD' });
  assert.equal(head.headers.get('content-length'), String(FIVE_GB));
  const at = await bytes(url, `bytes=${AT}-${AT + marker.length - 1}`);
  assert.equal(at.status, 206);
  assert.equal(at.headers.get('content-range'), `bytes ${AT}-${AT + marker.length - 1}/${FIVE_GB}`);
  assert.ok(at.buf.equals(marker), 'позначка на 4,5 ГБ');
  const tail = await bytes(url, 'bytes=-16');
  assert.ok(tail.buf.equals(Buffer.alloc(16)));
  // і з середини позначки до її кінця, щоб читання почалося не на межі шматка
  const mid = await bytes(url, `bytes=${AT + 12345}-${AT + marker.length - 1}`);
  assert.ok(mid.buf.equals(marker.subarray(12345)));
});

test('файл зник з NAS після того, як папку відкрили: «не знайдено», а не «диск недоступний»', { skip: noSamba }, async () => {
  const url = fileUrl(films, 'Короткий.mp4');
  assert.equal((await fetch(url)).status, 200);
  fs.renameSync(nas.file('Video/Короткий.mp4'), nas.file('Video/.Короткий.mp4'));
  try {
    const gone = await fetch(url);
    assert.equal(gone.status, 404, await gone.text());
    assert.equal((await olena.post(`/library/${films.id}/play`, { path: 'Короткий.mp4' })).status, 404);
    const sub = await olena.get(`/library/${films.id}/browse`, { path: 'Немає такої' });
    assert.equal(sub.status, 404, JSON.stringify(sub.body));
    // папку на NAS перейменували — уся «Фільми» зникла
    fs.renameSync(nas.file(`Video/${DEEP}`), nas.file(`Video/${DEEP} (стара)`));
    const old = await olena.get(`/library/${films.id}/browse`, { path: DEEP });
    assert.equal(old.status, 404);
  } finally {
    fs.renameSync(nas.file('Video/.Короткий.mp4'), nas.file('Video/Короткий.mp4'));
    if (fs.existsSync(nas.file(`Video/${DEEP} (стара)`))) fs.renameSync(nas.file(`Video/${DEEP} (стара)`), nas.file(`Video/${DEEP}`));
  }
  assert.equal((await fetch(url)).status, 200, 'файл повернувся — знову грає');
});

test('файл на NAS став коротшим, поки його дивляться: відповідь закінчується, а не висить', { skip: noSamba }, async () => {
  slow = await addFolder({ name: 'Через Wi‑Fi', path: via() });
  proxy.set({ rate: 1024 * 1024 });
  try {
    const res = await fetch(fileUrl(slow, 'Фільм.mp4'));
    assert.equal(res.headers.get('content-length'), String(big.length));
    const reader = res.body.getReader();
    let got = 0;
    while (got < 512 * 1024) got += (await reader.read()).value.length;
    fs.truncateSync(nas.file('Video/Фільм.mp4'), 1024 * 1024);
    const t = Date.now();
    const end = await (async () => {
      try {
        for (;;) {
          const { value, done } = await reader.read();
          if (done) return 'done';
          got += value.length;
        }
      } catch {
        return 'обірвано';
      }
    })();
    assert.ok(Date.now() - t < 4000, `чекали ${Date.now() - t} мс`);
    // Content-Length обіцяв більше: браузер має побачити обрив, а не «увесь файл»
    assert.equal(end, 'обірвано');
    assert.ok(got < big.length);
  } finally {
    proxy.reset();
    fs.writeFileSync(nas.file('Video/Фільм.mp4'), big);
  }
  assert.ok((await bytes(fileUrl(slow, 'Фільм.mp4'))).buf.equals(big));
});

test('пароль на NAS змінили: зрозуміло, що не так; власник вписує новий — папка працює, історія перегляду лишається', { skip: noSamba }, async () => {
  const mine = slow;
  await olena.post(`/library/${mine.id}/progress`, { path: 'Фільм.mp4', position: 60, duration: 600 });
  nas.password('новий-пароль-2');
  try {
    proxy.cut(); // NAS перезавантажили після зміни пароля: з’єднання нове, а з ним — і вхід
    const r = await olena.get(`/library/${mine.id}/browse`);
    assert.equal(r.status, 503);
    assert.match(r.body.error, /NAS не прийняв логін чи пароль/);
    const item = (await owner.get('/device/library')).body.items.find((f) => f.id === mine.id);
    assert.match(item.error, /не прийняв логін чи пароль/);
    assert.equal(item.login, true, 'вкладка запропонує вписати новий пароль');
    // новий пароль — у ту саму папку, без «прибрати й додати знову»
    const wrong = await owner.patch(`/device/library/${mine.id}`, { user: USER, password: 'знову не той' });
    assert.equal(wrong.status, 400);
    assert.equal(wrong.body.login, true);
    const ok = await owner.patch(`/device/library/${mine.id}`, { user: USER, password: 'новий-пароль-2' });
    assert.equal(ok.status, 200, JSON.stringify(ok.body));
    assert.equal(ok.body.error, '');
    assert.equal(ok.body.login, false);
    assert.equal((await olena.get(`/library/${mine.id}/browse`)).status, 200);
    assert.equal((await olena.get(`/library/${mine.id}/progress`, { path: 'Фільм.mp4' })).body.watch.position, 60);
    assert.ok(!JSON.stringify((await owner.get('/device/library')).body).includes('новий-пароль-2'), 'пароль не віддається');
    assert.equal((await olena.patch(`/device/library/${mine.id}`, { user: USER, password: 'x' })).status, 403);
  } finally {
    nas.password(PASS);
    proxy.cut();
  }
});

test('NAS зник посеред оновлення списку музики: пісні зі списку не зникають; повернувся — список той самий', { skip: noSamba }, async () => {
  const music = await addFolder({ name: 'Музика', path: via('Music'), kind: 'audio', user: '', password: '' });
  const tracks = () => olena.get('/library/tracks').then((r) => r.body);
  const all = await waitFor(async () => { const t = await tracks(); return t.items?.length === 3 && !t.scan?.running && t; }, { timeout: 30000 });
  const names = all.items.map((t) => t.title).sort();
  assert.deepEqual(names, ['Друга', 'Перша', 'Третя']);
  // NAS вимкнули: список оновлюється — і не може прочитати нічого
  await nas.stop();
  try {
    proxy.cut();
    await owner.post('/device/library/rescan');
    const after = await waitFor(async () => { const t = await tracks(); return !t.scan?.running && t; }, { timeout: 30000 });
    assert.deepEqual(after.items.map((t) => t.title).sort(), names, 'пісні лишилися');
    const item = (await owner.get('/device/library')).body.items.find((f) => f.id === music.id);
    assert.match(item.error, /не приймає|обірвав|не відповідає/);
  } finally {
    await nas.start();
  }
  await owner.post('/device/library/rescan');
  const back = await waitFor(async () => { const t = await tracks(); return !t.scan?.running && t; }, { timeout: 30000 });
  assert.deepEqual(back.items.map((t) => t.title).sort(), names);
  const song = await fetch(srv.base + back.items[0].url);
  assert.equal(song.status, 200);
});

test('папка з фото на NAS: мініатюри (повернуті за EXIF), TIFF — JPEG для перегляду, оригінал байт у байт', { skip: noSamba || !hasFfmpeg }, async () => {
  const photos = await addFolder({ name: 'Фото з NAS', path: direct('Photos'), kind: 'photo' });
  assert.equal(photos.kind, 'photo');
  const list = (await olena.get(`/library/${photos.id}/browse`)).body;
  assert.deepEqual(list.dirs.map((d) => d.name), ['Літо']);
  assert.deepEqual(list.files.map((f) => f.name), ['Боком.jpg', 'Скан.tif']);
  const by = Object.fromEntries(list.files.map((f) => [f.name, f]));
  const size = (buf) => {
    const f = path.join(os.tmpdir(), `zdybanka-nas-photo-${process.pid}.img`);
    fs.writeFileSync(f, buf);
    try { return dims(f); } finally { fs.rmSync(f, { force: true }); }
  };

  // ffmpeg читає знімок з NAS: мініатюра вже повернута, як на телефоні
  const thumb = await bytes(srv.base + by['Боком.jpg'].thumb);
  assert.equal(thumb.status, 200);
  assert.equal(thumb.headers.get('content-type'), 'image/jpeg');
  assert.equal(size(thumb.buf), '200x400');
  const orig = await bytes(srv.base + by['Боком.jpg'].orig);
  assert.ok(orig.buf.equals(fs.readFileSync(nas.file('Photos/Боком.jpg'))), 'оригінал — той самий файл');

  // TIFF браузер не покаже — для перегляду сервер робить JPEG
  const view = await bytes(srv.base + by['Скан.tif'].url);
  assert.equal(view.status, 200);
  assert.equal(view.headers.get('content-type'), 'image/jpeg');
  assert.equal(size(view.buf), '800x600');

  const sub = (await olena.get(`/library/${photos.id}/browse`, { path: 'Літо' })).body;
  assert.deepEqual(sub.files.map((f) => f.name), ['Море.png']);
  assert.equal((await bytes(srv.base + sub.files[0].thumb)).status, 200);
  assert.equal((await owner.del(`/device/library/${photos.id}`)).status, 200);
});

test('NAS лише з SMB 3.1.1, обов’язковими підписом і шифруванням: усе відкривається, відео те саме до байта', { skip: noSamba }, async () => {
  await nas.stop();
  await nas.start('  server min protocol = SMB3_11\n  server signing = mandatory\n  server smb encrypt = required');
  // папку додали ще до того, як NAS став суворим: з’єднання нове, а з ним — підпис і шифрування
  const r = await olena.get(`/library/${films.id}/browse`);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const check = await owner.post('/device/library', { path: `${direct()}/${DEEP}`, kind: 'video', user: USER, password: PASS });
  assert.equal(check.status, 201, JSON.stringify(check.body));
  const url = fileUrl(films, 'Фільм.mp4');
  assert.ok((await bytes(url)).buf.equals(big));
  assert.ok((await bytes(url, 'bytes=1000000-1999999')).buf.equals(big.subarray(1000000, 2000000)));
  // гостя такий NAS не пускає (гість не має ключа для шифрування) — і це сказано людською мовою
  const guest = await owner.post('/device/library', { path: direct('Music'), kind: 'audio' });
  assert.equal(guest.status, 400);
  assert.match(guest.body.error, /гост/i, guest.body.error);
});

test('старий NAS лише з SMB 1: сказано, що ввімкнути', { skip: noSamba }, async () => {
  await nas.stop();
  await nas.start('  server min protocol = NT1\n  server max protocol = NT1');
  const r = await owner.post('/device/library', { path: direct(), kind: 'video', user: USER, password: PASS });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /SMB 2 і 3/, r.body.error);
});

test('NAS лише з SMB 2.0 (2006 року): сказано, що ввімкнути', { skip: noSamba }, async () => {
  await nas.stop();
  await nas.start('  server min protocol = SMB2_02\n  server max protocol = SMB2_02');
  const r = await owner.post('/device/library', { path: direct(), kind: 'video', user: USER, password: PASS });
  assert.equal(r.status, 400);
  assert.equal(r.body.error, 'NAS говорить лише застарілою версією SMB (1 чи 2.0). Увімкніть у його налаштуваннях SMB 3 або SMB 2');
});
