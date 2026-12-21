// Мережевий диск, який під’єднувала система (/Volumes/…), — на пряме підключення, з тією самою історією.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startServer } from './helpers.js';
import { wav } from './fixtures.js';
import { makeSamba, noSamba, USER } from './samba.js';

const PASS = 'nas-pass1';
const DISK = 'ZdTestDisk'; // такого диска в /Volumes немає — як після перезавантаження
const nfd = (s) => s.normalize('NFD');

let srv;
let admin;
let olena;
let nasd;
let db;
let direct;
const ids = {};

before(async () => {
  srv = await startServer();
  db = (await import('../src/db.js')).q;
  direct = await import('../src/nasdirect.js');
  admin = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
  if (noSamba) return;
  nasd = await makeSamba({
    files: {
      [`${DISK}/Video/Мій край.mp4`]: 'x'.repeat(5000),
      [`${DISK}/Video/Серія 1.mp4`]: 'x'.repeat(5000),
      [`${DISK}/Музика й пісні/Їжак.wav`]: wav(1),
      'Other/a.txt': 'x',
    },
    shares: { [DISK]: 'read only = yes', Other: 'read only = yes' },
    pass: PASS,
  });
});

after(async () => {
  (await import('../src/smb.js')).smbCloseAll();
  await srv?.close();
  await nasd?.close();
});

const folder = (name, path, kind) => db.run('INSERT INTO library_folders(name, path, kind, created_at) VALUES (?, ?, ?, 1)', name, path, kind).id;
const row = (id) => ({ ...db.get('SELECT path, smb_user FROM library_folders WHERE id = ?', id) });

test('мережеві диски з mount: macOS і Linux; USB та локальні — ні', () => {
  const m = direct.parseMounts([
    '/dev/disk3s1s1 on / (apfs, sealed, local, read-only, journaled)',
    '//olena@NAS.local/Wizard_Cloud on /Volumes/Wizard_Cloud (smbfs, nodev, nosuid, mounted by olena)',
    '//HOME;olena:x@My%20NAS._smb._tcp.local/%D0%9A%D1%96%D0%BD%D0%BE%202024 on /Volumes/Кіно 2024 (smbfs, nodev)',
    '/dev/disk4s1 on /Volumes/USB (exfat, local, nodev, nosuid)',
    '//192.168.0.10/Video on /mnt/nas type cifs (rw,relatime,username=olena)',
  ].join('\n'));
  assert.deepEqual([...m], [
    ['/Volumes/Wizard_Cloud', { host: 'nas.local', server: '', share: 'Wizard_Cloud', user: 'olena' }],
    ['/Volumes/Кіно 2024', { host: '', server: 'My NAS', share: 'Кіно 2024', user: 'olena' }],
    ['/mnt/nas', { host: '192.168.0.10', server: '', share: 'Video', user: '' }],
  ]);
});

test('на якому диску папка: під’єднаний, зниклий з /Volumes, звичайна тека', async () => {
  const mounts = async () => direct.parseMounts('//olena@nas.local/Video on /Volumes/Video (smbfs, nodev)');
  assert.deepEqual(await direct.systemDisk('/Volumes/Video/Фільми', mounts), { root: '/Volumes/Video', name: 'Video', host: 'nas.local', server: '', share: 'Video', user: 'olena' });
  assert.equal(await direct.systemDisk('/Volumes/Video', mounts).then((d) => d.root), '/Volumes/Video');
  assert.equal((await direct.systemDisk(`/Volumes/${DISK}/Video`, mounts)).name, DISK, 'не під’єднано — лише назва');
  assert.equal(await direct.systemDisk(srv.dataDir, mounts), null);
  assert.equal(await direct.systemDisk('smb://nas.local/Video', mounts), null);
});

test('де диск у мережі: за назвою спільної папки; «-1» від macOS не заважає', { skip: noSamba }, async () => {
  const url = `smb://127.0.0.1:${nasd.port}`;
  const disk = (name) => ({ root: `/Volumes/${name}`, name, share: '', host: '', server: '', user: '' });
  const find = async () => ({ items: [{ name: 'Мій NAS', url }] });
  assert.deepEqual(await direct.findDisk(disk(DISK), find), [{ name: 'Мій NAS', url: `${url}/${DISK}` }]);
  assert.deepEqual(await direct.findDisk(disk(`${DISK}-1`), find), [{ name: 'Мій NAS', url: `${url}/${DISK}` }]);
  assert.deepEqual(await direct.findDisk(disk('USB'), find), [], 'такої спільної папки на NAS немає');
  const known = await direct.findDisk({ ...disk('Video'), host: 'nas.local', share: 'Video' }, () => assert.fail('адреса відома — мережу не перебираємо'));
  assert.deepEqual(known, [{ name: 'nas.local', url: 'smb://nas.local/Video' }]);
});

test('перехід: неправильний пароль нічого не змінює; правильний — усі папки диска, історія лишається', { skip: noSamba }, async () => {
  ids.films = folder('Фільми', `/Volumes/${DISK}/Video`, 'video');
  ids.music = folder('Музика', `/Volumes/${DISK}/${nfd('Музика й пісні')}`, 'audio');
  ids.gone = folder('Старе', `/Volumes/${DISK}/Немає`, 'video');
  ids.local = folder('Тека', srv.dataDir, 'video');
  // macOS віддавала «й» і «ї» двома знаками — такими шляхи й збереглися
  const watch = 'INSERT INTO disk_watch(user_id, folder_id, path, position, duration, done, next_path, updated_at) VALUES (?, ?, ?, ?, 100, ?, ?, ?)';
  const now = Math.floor(Date.now() / 1000);
  db.run(watch, olena.user.id, ids.films, nfd('Мій край.mp4'), 40, 0, nfd('Серія 1.mp4'), now);
  db.run(watch, olena.user.id, ids.films, 'зниклий.mp4', 10, 0, null, now - 5);
  db.run('INSERT INTO library_tracks(folder_id, path, size, mtime, tagged, title) VALUES (?, ?, 1, 1, 1, ?)', ids.music, nfd('Їжак.wav'), 'Їжак');

  // папка недоступна: адміністратору — натяк, що її можна підключити напряму, решті — лише причина
  const off = await admin.get(`/library/${ids.films}/browse`);
  assert.deepEqual([off.status, off.body.system], [503, true]);
  assert.equal((await olena.get(`/library/${ids.films}/browse`)).body.system, undefined);
  const items = (await admin.get('/admin/library')).body.items;
  assert.deepEqual(items.map((f) => [f.id, f.system]), [[ids.films, true], [ids.music, true], [ids.gone, true], [ids.local, false]].sort((a, b) => items.findIndex((f) => f.id === a[0]) - items.findIndex((f) => f.id === b[0])));

  const address = `smb://127.0.0.1:${nasd.port}/${DISK}`;
  const go = (id, body, who = admin) => who.post(`/admin/library/${id}/direct`, body);
  assert.equal((await go(ids.films, { address }, olena)).status, 403);
  assert.equal((await go(ids.local, { address })).status, 400, 'звичайна тека');
  assert.match((await go(ids.films, {})).body.error, /Вкажіть адресу NAS/);
  const bad = await go(ids.films, { address, user: USER, password: 'не той' });
  assert.deepEqual([bad.status, bad.body.login], [400, true]);
  assert.equal(row(ids.films).path, `/Volumes/${DISK}/Video`, 'нічого не змінилося');

  const ok = await go(ids.films, { address, user: USER, password: PASS });
  assert.equal(ok.status, 200, JSON.stringify(ok.body));
  assert.deepEqual(ok.body.moved.sort(), ['Музика', 'Фільми']);
  assert.deepEqual(ok.body.left.map((x) => x.name), ['Старе']);
  assert.match(ok.body.left[0].error, /Такої папки на NAS немає/);
  assert.deepEqual(row(ids.films), { path: `${address}/Video`, smb_user: USER });
  assert.deepEqual(row(ids.music), { path: `${address}/Музика й пісні`, smb_user: USER });
  assert.equal(row(ids.gone).path, `/Volumes/${DISK}/Немає`);
  assert.equal(row(ids.local).path, srv.dataDir);

  const list = await olena.get(`/library/${ids.films}/browse`);
  assert.equal(list.status, 200);
  assert.equal(list.body.files.find((f) => f.path === 'Мій край.mp4').watch.position, 40, 'місце, де зупинилися, — на тому самому файлі');
  const seen = db.all('SELECT path, next_path FROM disk_watch WHERE folder_id = ? ORDER BY updated_at DESC', ids.films).map((r) => ({ ...r }));
  assert.deepEqual(seen, [{ path: 'Мій край.mp4', next_path: 'Серія 1.mp4' }, { path: 'зниклий.mp4', next_path: null }]);
  await srv.idle();
  const tracks = (await olena.get('/library/tracks')).body.items;
  assert.deepEqual(tracks.map((t) => t.path), ['Їжак.wav'], 'пісня одна, а не дві з різними «ї»');
  assert.equal((await fetch(srv.base + tracks[0].url)).status, 200);

  assert.match((await go(ids.films, { address })).body.error, /вже підключається напряму/);
});

test('вписали адресу самої папки, а не диска; лише NAS без спільної папки', { skip: noSamba }, async () => {
  const nas = `127.0.0.1:${nasd.port}`;
  for (const address of [`smb://${nas}/${DISK}/Video`, nas]) {
    db.run('DELETE FROM library_folders');
    const id = folder('Фільми', `/Volumes/${DISK}/Video`, 'video');
    const r = await admin.post(`/admin/library/${id}/direct`, { address, user: USER, password: PASS });
    assert.equal(r.status, 200, JSON.stringify(r.body));
    assert.equal(row(id).path, `smb://${nas}/${DISK}/Video`);
  }
});
