// «Очистити профіль»: власник стирає з пристрою все й починає з нуля. Сервер ставить позначку й виходить
// з кодом 75, застосунок запускає його знову, а той до відкриття бази прибирає свої файли (src/reset.js).
// Тут застосунок заміняє тест: запускає окремий процес сервера вдруге з тією самою текою.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { client, form, file, waitFor } from './helpers.js';
import { png } from './fixtures.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const procs = [];
const dirs = [];

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

async function start(dataDir, env = {}) {
  const port = await freePort();
  const proc = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', 'server/index.js'], {
    cwd: root,
    env: { ...process.env, PORT: String(port), HOST: '127.0.0.1', DATA_DIR: dataDir, TELEGRAM: '0', MEDIA_COMPRESS: '0', P2P_DISCOVERY: '0', ...env },
    stdio: ['ignore', 'ignore', 'ignore'],
  });
  procs.push(proc);
  const exited = new Promise((resolve) => proc.once('exit', resolve));
  const base = `http://127.0.0.1:${port}`;
  await waitFor(() => fetch(`${base}/api/server-info`).then((r) => r.ok, () => false), { timeout: 20000 });
  return { base, proc, exited, api: client(base) };
}

const tmpDir = () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-reset-'));
  dirs.push(d);
  return d;
};

after(() => {
  for (const p of procs) if (p.exitCode === null) p.kill();
  for (const d of dirs) fs.rmSync(d, { recursive: true, force: true });
});

test('звичайний сервер профіль не очищає: після виходу його ніхто не запустив би', async () => {
  const s = await start(tmpDir());
  assert.equal((await s.api.get('/server-info')).body.can_reset, false);
  const reg = await s.api.post('/auth/register', { login: 'owner', password: 'secret123', first_name: 'Олексій' });
  const owner = client(s.base, reg.body.token);
  const r = await owner.post('/admin/reset', { password: 'secret123' });
  assert.equal(r.status, 409);
  assert.equal(s.proc.exitCode, null, 'сервер працює далі');
  s.proc.kill();
  await s.exited;
});

test('власник очищає профіль: усе своє стерто, чуже в теці лишилося, пристрій знову як новий', async () => {
  const dir = tmpDir();
  fs.writeFileSync(path.join(dir, 'нотатки.txt'), 'не Здибанка'); // тека з даними може бути вибрана людиною
  const s = await start(dir, { HOST_RESTART: '1' });
  assert.equal((await s.api.get('/server-info')).body.can_reset, true);
  const reg = await s.api.post('/auth/register', { login: 'owner', password: 'secret123', first_name: 'Олексій' });
  const owner = client(s.base, reg.body.token);
  const guestReg = await s.api.post('/auth/register', { login: 'guest', password: 'secret123', first_name: 'Гість' });
  const guest = client(s.base, guestReg.body.token);
  assert.equal((await owner.post('/wall', form({ text: 'Мій допис', photo: file('p.png', png(20, 20), 'image/png') }))).status, 201);
  assert.ok(fs.readdirSync(path.join(dir, 'uploads', 'photos')).length > 0);

  // гість став адміністратором — але очистити пристрій усе одно може лише власник
  assert.equal((await owner.post(`/admin/users/${guestReg.body.user.id}/admin`, { is_admin: true })).status, 200);
  assert.equal((await guest.post('/admin/reset', { password: 'secret123' })).status, 403, 'лише власник');
  assert.equal((await guest.post(`/admin/users/${reg.body.user.id}/admin`, { is_admin: false })).status, 400, 'власника не розжалувати');
  assert.equal((await guest.del(`/admin/users/${reg.body.user.id}`)).status, 400, 'і не видалити');
  assert.equal((await guest.get('/me')).body.user.is_owner, false);
  assert.equal((await owner.get('/me')).body.user.is_owner, true);
  // браузер іншого пристрою, підключений до цього, кнопки не бачить і стерти його не може
  const fromLan = { 'x-forwarded-for': '192.168.0.50' };
  assert.equal((await fetch(`${s.base}/api/server-info`, { headers: fromLan }).then((x) => x.json())).can_reset, false);
  const remote = await fetch(`${s.base}/api/admin/reset`, {
    method: 'POST', headers: { ...fromLan, authorization: `Bearer ${reg.body.token}`, 'content-type': 'application/json' }, body: JSON.stringify({ password: 'secret123' }),
  });
  assert.equal(remote.status, 403, 'лише на самому пристрої');
  assert.equal((await owner.post('/admin/reset', { password: 'не той' })).status, 400, 'без правильного пароля — ні');
  assert.equal(s.proc.exitCode, null);

  assert.equal((await owner.post('/admin/reset', { password: 'secret123' })).status, 200);
  assert.equal(await s.exited, 75, 'сервер виходить з кодом «запустіть мене знову»');
  assert.ok(fs.existsSync(path.join(dir, '.reset')), 'позначка лишилася до наступного запуску');

  // Поряд з поточною базою могла лишитися архівна копія під попередньою назвою.
  const legacy = path.join(dir, 'freetter.db');
  fs.copyFileSync(path.join(dir, 'zdybanka.db'), legacy);
  const archive = fs.readFileSync(legacy);
  const again = await start(dir, { HOST_RESTART: '1' });
  assert.deepEqual(fs.readFileSync(legacy), archive, 'архівну базу не підхопили й не змінили');
  const info = (await again.api.get('/server-info')).body;
  assert.equal(info.has_users, false, 'нікого немає — знову перший запуск');
  assert.equal((await client(again.base, reg.body.token).get('/me')).status, 401, 'старий вхід більше не діє');
  assert.deepEqual(fs.readdirSync(path.join(dir, 'uploads', 'photos')), [], 'фото стерто');
  assert.ok(!fs.existsSync(path.join(dir, '.reset')));
  assert.equal(fs.readFileSync(path.join(dir, 'нотатки.txt'), 'utf8'), 'не Здибанка', 'чуже в теці не зачеплено');
  // і на чистому пристрої знову можна стати власником
  const fresh = await again.api.post('/auth/register', { login: 'owner2', password: 'secret123', first_name: 'Олексій' });
  assert.equal(fresh.status, 201);
  assert.equal(fresh.body.user.is_admin, true);
  again.proc.kill();
  await again.exited;
});

test('закрита реєстрація: перший акаунт на порожньому пристрої створюють лише на ньому самому', async () => {
  const s = await start(tmpDir(), { HOST_RESTART: '1', REGISTRATION: 'closed' });
  const fromLan = { 'x-forwarded-for': '192.168.0.50', 'content-type': 'application/json' };
  const lan = (url, body) => fetch(`${s.base}/api${url}`, { method: body ? 'POST' : 'GET', headers: fromLan, body: body && JSON.stringify(body) })
    .then(async (r) => ({ status: r.status, body: await r.json() }));
  const who = { login: 'stranger', password: 'secret123', first_name: 'Чужий' };
  assert.equal((await lan('/server-info')).body.registration_open, false, 'з іншого пристрою в мережі — закрито');
  assert.equal((await lan('/auth/register', who)).status, 403, 'сусід у мережі не стане власником');
  assert.equal((await s.api.get('/server-info')).body.registration_open, true, 'на самому пристрої — можна');
  const reg = await s.api.post('/auth/register', { login: 'owner', password: 'secret123', first_name: 'Олексій' });
  assert.equal(reg.status, 201);
  assert.equal(reg.body.user.is_owner, true);
  assert.equal((await s.api.post('/auth/register', who)).status, 403, 'далі — лише адміністратор додає людей');
  s.proc.kill();
  await s.exited;
});

test('база з версії до перейменування застосунку (freetter.db) після запуску — під новою назвою, з усіма даними', async () => {
  const dir = tmpDir();
  const s = await start(dir);
  const reg = await s.api.post('/auth/register', { login: 'owner', password: 'secret123', first_name: 'Олексій' });
  assert.equal(reg.status, 201);
  s.proc.kill('SIGKILL'); // як вимкнений комп'ютер: свіже лишається в журналі (-wal), його теж треба перенести
  await s.exited;
  for (const tail of ['', '-wal', '-shm']) {
    if (fs.existsSync(path.join(dir, `zdybanka.db${tail}`))) fs.renameSync(path.join(dir, `zdybanka.db${tail}`), path.join(dir, `freetter.db${tail}`));
  }
  assert.ok(fs.existsSync(path.join(dir, 'freetter.db-wal')), 'журнал є');

  const s2 = await start(dir);
  const login = await s2.api.post('/auth/login', { login: 'owner', password: 'secret123' });
  assert.equal(login.status, 200, 'той самий профіль');
  assert.deepEqual(fs.readdirSync(dir).filter((f) => f.includes('.db')).sort(), ['zdybanka.db', 'zdybanka.db-shm', 'zdybanka.db-wal']);
  s2.proc.kill();
  await s2.exited;
});
