// Пошук дисків у мережі (nasfind.js): адреси своєї підмережі, перевірка порту SMB, імена з NetBIOS і mDNS.
// Справжню мережу тести не перебирають: «мережа» тут — 127.0.0.x і сервер на випадковому порту.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import { startServer } from './helpers.js';

let srv;
let admin;
let olena;
let fake; // «NAS»: приймає TCP-з’єднання на випадковому порту
let fakePort;
let hostsOf, scanPort, findNas, parseNbstat, nbstatQuery, fromMdns, isPrivate;

before(async () => {
  fake = net.createServer((s) => s.destroy());
  await new Promise((r) => fake.listen(0, '127.0.0.1', r));
  fakePort = fake.address().port;
  srv = await startServer();
  // модулі сервера — лише після startServer: він задає тимчасову теку з даними (DATA_DIR), а config.js читає її один раз
  ({ hostsOf, scanPort, findNas, parseNbstat, nbstatQuery, fromMdns, isPrivate } = await import('../src/nasfind.js'));
  admin = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
});

after(async () => {
  fake.close();
  await srv?.close();
});

test('адреси сусідів: своя підмережа без своєї адреси, не більше /24', () => {
  const home = hostsOf([{ address: '192.168.0.50', prefix: 24 }]);
  assert.equal(home.length, 253);
  assert.equal(home[0], '192.168.0.1');
  assert.equal(home.at(-1), '192.168.0.254');
  assert.ok(!home.includes('192.168.0.50'), 'себе не перевіряємо');
  assert.equal(hostsOf([{ address: '10.1.2.3', prefix: 8 }]).length, 253, 'велика мережа — лише своя /24');
  assert.deepEqual(hostsOf([{ address: '192.168.1.10', prefix: 29 }]), ['192.168.1.9', '192.168.1.11', '192.168.1.12', '192.168.1.13', '192.168.1.14']);
  assert.ok(isPrivate('172.20.1.1') && isPrivate('10.0.0.1') && !isPrivate('8.8.8.8') && !isPrivate('172.32.0.1'));
});

test('порт SMB: відкритий знаходиться, закритий — ні', async () => {
  assert.deepEqual(await scanPort(['127.0.0.1'], fakePort), ['127.0.0.1']);
  const closed = net.createServer();
  await new Promise((r) => closed.listen(0, '127.0.0.1', r));
  const port = closed.address().port;
  closed.close();
  assert.deepEqual(await scanPort(['127.0.0.1'], port), []);
});

test('ім’я з NetBIOS: файловий сервер (0x20), а не група', () => {
  const q = nbstatQuery(0x1234);
  assert.equal(q.length, 50);
  assert.equal(q.readUInt16BE(0), 0x1234);
  assert.equal(q.toString('latin1', 13, 15), 'CK', '«*» у кодуванні NetBIOS');
  assert.equal(q.readUInt16BE(46), 0x21, 'NBSTAT');

  const entry = (name, suffix, flags) => {
    const b = Buffer.alloc(18, 0x20);
    b.write(name, 0, 'latin1');
    b[15] = suffix;
    b.writeUInt16BE(flags, 16);
    return b;
  };
  const answer = (entries) => Buffer.concat([
    Buffer.from([0x12, 0x34, 0x84, 0, 0, 0, 0, 1, 0, 0, 0, 0]),
    q.subarray(12, 46), // те саме ім’я, що в питанні
    Buffer.from([0, 0x21, 0, 1, 0, 0, 0, 0, 0, 0]), // тип, клас, TTL, довжина (не перевіряється)
    Buffer.from([entries.length]),
    ...entries,
  ]);
  assert.equal(parseNbstat(answer([entry('WORKGROUP', 0x00, 0x8400), entry('MYCLOUD', 0x00, 0x0400), entry('MYCLOUD', 0x20, 0x0400)])), 'MYCLOUD');
  assert.equal(parseNbstat(answer([entry('WORKGROUP', 0x00, 0x8400), entry('DESKTOP-7', 0x00, 0x0400)])), 'DESKTOP-7', 'без 0x20 — основне ім’я');
  assert.equal(parseNbstat(Buffer.alloc(10)), '');
});

test('mDNS: назва NAS, його адреса .local, IP і порт', () => {
  const records = [
    { name: '_smb._tcp.local', type: 'PTR', data: 'Домашній NAS._smb._tcp.local' },
    { name: '_smb._tcp.local', type: 'PTR', data: 'Без адреси._smb._tcp.local' },
    { name: 'Домашній NAS._smb._tcp.local', type: 'SRV', data: { port: 445, target: 'home-nas.local' } },
    { name: 'home-nas.local', type: 'A', data: '192.168.0.60' },
    { name: '_http._tcp.local', type: 'PTR', data: 'Принтер._http._tcp.local' },
  ];
  assert.deepEqual(fromMdns(records), [{ name: 'Домашній NAS', host: 'home-nas.local', ip: '192.168.0.60', port: 445 }]);
});

test('пошук: знайдені диски з адресою smb://, себе не показує', async () => {
  const r = await findNas({ nets: [{ address: '127.0.0.2', prefix: 30 }], port: fakePort, mdns: false, timeout: 300 });
  assert.equal(r.network, 'lan');
  assert.equal(r.items.length, 1);
  assert.equal(r.items[0].address, '127.0.0.1');
  assert.equal(r.items[0].url, `smb://127.0.0.1:${fakePort}`);
  assert.ok(r.items[0].name, 'ім’я є завжди: NetBIOS, роутер чи хоча б IP');
});

test('запити: лише для адміністратора; без SMB на адресі — зрозуміла помилка', async () => {
  assert.equal((await olena.get('/admin/library/nas')).status, 403);
  assert.equal((await olena.post('/admin/library/nas/shares', { address: '127.0.0.1' })).status, 403);
  const r = await admin.post('/admin/library/nas/shares', { address: `127.0.0.1:${fakePort}` });
  assert.equal(r.status, 400);
  assert.match(r.body.error, /127\.0\.0\.1/);
  assert.equal((await admin.post('/admin/library/nas/shares', { address: '' })).status, 400);
  // папки всередині: лише для адміністратора, лише в спільній папці, без SMB — зрозуміла помилка
  assert.equal((await olena.post('/admin/library/nas/dirs', { url: `smb://127.0.0.1:${fakePort}/Video` })).status, 403);
  assert.match((await admin.post('/admin/library/nas/dirs', { url: `smb://127.0.0.1:${fakePort}` })).body.error, /спільну папку/);
  const dirs = await admin.post('/admin/library/nas/dirs', { url: `smb://127.0.0.1:${fakePort}/Video/Фільми` });
  assert.equal(dirs.status, 400);
  assert.match(dirs.body.error, /127\.0\.0\.1/);
  // справа не в логіні — і адмінка логіна не просить
  const add = await admin.post('/admin/library', { kind: 'video', path: `smb://127.0.0.1:${fakePort}/Video` });
  assert.equal(add.status, 400);
  assert.equal(add.body.login, undefined);
});
