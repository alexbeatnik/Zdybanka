// Погана мережа між сервером і NAS: повільний Wi‑Fi, обрив посеред фільму, тиша, NAS, що прокидається.
// NAS — справжній Samba (див. samba.js), між ним і сервером — проксі, що й вдає таку мережу.
import { test, before, after, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { startServer, waitFor } from './helpers.js';
import { makeSamba, faultProxy, noSamba, USER } from './samba.js';

const PASS = 'nas-pass1';
const big = crypto.randomBytes(8 * 1024 * 1024);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let srv;
let owner;
let olena;
let nas;
let proxy;
let films;
let fileUrl;

before(async () => {
  srv = await startServer();
  if (noSamba) return;
  owner = await srv.register('oleksii', 'Олексій', 'Поляков');
  olena = await srv.register('olena', 'Олена', 'Коваль');
  nas = await makeSamba({
    files: { 'Video/Фільм.mp4': big, 'Video/Серіали/Серія 1.mp4': 'x' },
    shares: { Video: 'read only = yes' },
    pass: PASS,
  });
  proxy = await faultProxy(nas.port);
  const r = await owner.post('/device/library', { name: 'Фільми', path: `smb://127.0.0.1:${proxy.port}/Video`, kind: 'video', user: USER, password: PASS });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  films = r.body;
  const { signedUrl } = await import('../src/library.js');
  fileUrl = srv.base + signedUrl('file', films.id, 'Фільм.mp4');
});

afterEach(() => proxy?.reset());

after(async () => {
  (await import('../src/smb.js')).smbCloseAll();
  await srv?.close();
  await proxy?.close();
  await nas?.close();
});

const browse = (p) => olena.get(`/library/${films.id}/browse`, p ? { path: p } : undefined);
const timed = async (fn) => {
  const t = Date.now();
  const r = await fn();
  return { ...r, ms: Date.now() - t };
};
const range = async (from, to) => {
  const r = await fetch(fileUrl, { headers: { range: `bytes=${from}-${to}` } });
  return { status: r.status, buf: Buffer.from(await r.arrayBuffer()) };
};
/** Почати дивитися фільм: прочитати перші bytes і лишити відповідь відкритою. */
async function watching(bytes) {
  const res = await fetch(fileUrl);
  const reader = res.body.getReader();
  let got = 0;
  while (got < bytes) {
    const { value, done } = await reader.read();
    if (done) break;
    got += value.length;
  }
  return {
    reader,
    get got() {
      return got;
    },
    /** дочитати до кінця; кидає, якщо відповідь обірвалася */
    async rest() {
      for (;;) {
        const { value, done } = await reader.read();
        if (done) return got;
        got += value.length;
      }
    },
  };
}
/** NAS знову відповідає (після попереднього тесту). */
const healthy = () => waitFor(async () => (await browse()).status === 200, { timeout: 25000, step: 250 });

test('повільний Wi‑Fi (8 КБ/с): поки дані від NAS ідуть, він не «завис» — запит у черзі за фільмом дочікується', { skip: noSamba }, async () => {
  await healthy();
  proxy.set({ rate: 8 * 1024, latency: 20 });
  // одне читання з NAS — 64 КБ: на такій швидкості це 8 секунд, і весь цей час NAS щось надсилає
  const part = timed(() => range(0, 65535));
  await sleep(700);
  const list = await timed(() => browse());
  const p = await part;
  assert.equal(p.status, 206);
  assert.ok(p.buf.equals(big.subarray(0, 65536)));
  assert.ok(p.ms > 6000, `справді повільно: ${p.ms} мс`);
  assert.equal(list.status, 200, `перелік папки: ${list.body?.error}`);
});

test('NAS прокидається (диск розкручується ~10 с): запит дочікується відповіді, а не «не відповідає»', { skip: noSamba }, async () => {
  await healthy();
  proxy.hold(10000);
  const r = await timed(() => range(0, 1023));
  assert.equal(r.status, 206);
  assert.ok(r.buf.equals(big.subarray(0, 1024)));
  assert.ok(r.ms > 9000, `${r.ms} мс`);
});

test('NAS перезавантажили, поки нічого не грало: наступний запит — без помилки й без очікування', { skip: noSamba }, async () => {
  await healthy();
  const opened = proxy.opened;
  proxy.cut();
  await sleep(200);
  const r = await timed(() => browse());
  assert.equal(r.status, 200, r.body?.error);
  assert.ok(r.ms < 3000, `${r.ms} мс`);
  assert.equal(proxy.opened, opened + 1, 'нове з’єднання з NAS');
});

test('обрив посеред фільму: відео обривається одразу, а не висить; запит у черзі — теж не висить; з місця зупинки грає далі', { skip: noSamba }, async () => {
  await healthy();
  proxy.set({ rate: 1024 * 1024 });
  const film = await watching(1024 * 1024);
  const queued = timed(() => browse('Серіали')); // стоїть у черзі до NAS за читанням фільму
  await sleep(150);
  proxy.cut();
  const t = Date.now();
  await assert.rejects(film.rest(), 'відповідь обірвалася, а не «дограла»');
  assert.ok(Date.now() - t < 5000, `обрив помітили за ${Date.now() - t} мс`);
  const q = await queued;
  assert.ok(q.ms < 5000, `запит у черзі чекав ${q.ms} мс`);
  assert.equal(q.status, 200, `запит у черзі: ${q.body?.error}`);
  proxy.reset();
  const rest = await range(film.got, big.length - 1);
  assert.equal(rest.status, 206);
  assert.ok(rest.buf.equals(big.subarray(film.got)), 'з місця зупинки — ті самі байти');
});

test('мережа замовкла посеред фільму: відео обривається за ≤15 с, інші запити не чекають; зв’язок повернувся — усе працює', { skip: noSamba }, async () => {
  await healthy();
  proxy.set({ rate: 1024 * 1024 });
  const film = await watching(512 * 1024);
  proxy.mute();
  const t = Date.now();
  await sleep(300);
  const others = await Promise.all([1, 2, 3].map(() => timed(() => browse())));
  for (const r of others) {
    assert.equal(r.status, 503);
    assert.ok(r.ms < 7000, `запит чекав ${r.ms} мс`);
  }
  await assert.rejects(film.rest());
  assert.ok(Date.now() - t < 20000, `обрив помітили за ${Date.now() - t} мс`);
  proxy.unmute();
  const back = Date.now();
  await healthy();
  assert.ok(Date.now() - back < 15000, `ожило за ${Date.now() - back} мс`);
});

test('старе з’єднання мовчить, а нові NAS приймає (NAS перезавантажився непомітно): після одного зависання — знову працює', { skip: noSamba }, async () => {
  await healthy();
  proxy.freezeOld();
  const first = await timed(() => browse());
  assert.equal(first.status, 503);
  assert.ok(first.ms < 20000, `перший запит чекав ${first.ms} мс`);
  const back = Date.now();
  await healthy();
  assert.ok(Date.now() - back < 15000, `ожило за ${Date.now() - back} мс`);
});

test('одночасні перші запити до NAS відкривають одне з’єднання', { skip: noSamba }, async () => {
  const { smbCloseAll, smbStat } = await import('../src/smb.js');
  smbCloseAll();
  const opened = proxy.opened;
  const folder = { path: 'smb://127.0.0.1:' + proxy.port + '/Video', smb_user: USER, smb_pass: PASS };
  const stats = await Promise.all([smbStat(folder), smbStat(folder), smbStat(folder)]);
  assert.ok(stats.every((st) => st.isDir));
  assert.equal(proxy.opened, opened + 1);
});

test('швидкість: і на дроті, і на Wi‑Fi із затримкою фільм 1080p іде швидше, ніж його дивляться', { skip: noSamba }, async () => {
  await healthy();
  const speed = async () => {
    const t = Date.now();
    const r = await range(0, big.length - 1);
    assert.ok(r.buf.equals(big));
    return big.length / 1024 / 1024 / ((Date.now() - t) / 1000);
  };
  // Медіана трьох послідовних читань: разова пауза під час інших тестів не визначає результат.
  const median = async () => [await speed(), await speed(), await speed()].sort((a, b) => a - b)[1];
  const wire = await median();
  proxy.set({ latency: 2 }); // ~4 мс туди й назад — звичайний домашній Wi‑Fi
  const wifi = await median();
  console.log(`# NAS: дріт ${wire.toFixed(1)} МБ/с, Wi‑Fi (4 мс) ${wifi.toFixed(1)} МБ/с`);
  // пороги з запасом: тести йдуть паралельно й ділять процесор (на вільній машині — ~35 і ~9 МБ/с)
  assert.ok(wire > 8, `дріт: ${wire.toFixed(1)} МБ/с`);
  assert.ok(wifi > 3, `Wi‑Fi: ${wifi.toFixed(1)} МБ/с — фільм 1080p (~3 МБ/с) мав би йти без зупинок`);
});
