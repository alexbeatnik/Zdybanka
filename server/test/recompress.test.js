// Перестиснення старих відео, коли VIDEO_RES зменшили: сервер робить це сам після перезапуску,
// а `npm run device -- compress` — коли сервер зупинено. Сервер і утиліта — окремими процесами, як у житті.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath } from 'node:url';
import { client, form, file, waitFor, addAccount } from './helpers.js';
import { video, dims, hasFfmpeg } from './fixtures.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const skip = hasFfmpeg ? false : 'ffmpeg не встановлено';
const NODE = [process.execPath, '--disable-warning=ExperimentalWarning'];

const dirs = [];
const running = new Set();
after(async () => {
  for (const s of running) await s.stop();
  dirs.forEach((d) => fs.rmSync(d, { recursive: true, force: true }));
});
function dataDir() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-res-'));
  dirs.push(dir);
  return dir;
}

const freePort = () => new Promise((resolve) => {
  const s = net.createServer().listen(0, '127.0.0.1', () => {
    const { port } = s.address();
    s.close(() => resolve(port));
  });
});

/** Запустити server/index.js на даних з dir; env — додаткові змінні (VIDEO_RES тощо). */
async function startProcess(dir, env = {}) {
  const port = await freePort();
  const child = spawn(NODE[0], [...NODE.slice(1), 'server/index.js'], {
    cwd: ROOT,
    env: { ...process.env, DATA_DIR: dir, PORT: String(port), HOST: '127.0.0.1', TELEGRAM: '0', REGISTRATION: 'open', ...env },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let out = '';
  child.stdout.on('data', (d) => { out += d; });
  child.stderr.on('data', (d) => { out += d; });
  const exited = new Promise((resolve) => child.on('exit', resolve));
  const base = `http://127.0.0.1:${port}`;
  const s = {
    base,
    out: () => out,
    async stop() {
      running.delete(s);
      if (child.exitCode === null) child.kill('SIGTERM');
      await exited;
    },
  };
  running.add(s);
  await waitFor(async () => (await fetch(`${base}/api/server-info`).catch(() => null))?.ok, { timeout: 15000 });
  return s;
}

async function register(base, login) {
  const r = await client(base).post('/auth/register', { login, password: 'secret123', first_name: login });
  assert.equal(r.status, 201, JSON.stringify(r.body));
  return Object.assign(client(base, r.body.token), { user: r.body.user, token: r.body.token });
}

async function signIn(base, login) {
  const r = await client(base).post('/auth/login', { login, password: 'secret123' });
  assert.equal(r.status, 200, JSON.stringify(r.body));
  return Object.assign(client(base, r.body.token), { user: r.body.user, token: r.body.token });
}

/** Той самий користувач на перезапущеному сервері (сеанс зберігся в базі, порт інший). */
const on = (s, who) => Object.assign(client(s.base, who.token), { user: who.user, token: who.token });

const big = () => video('big.mp4', ['-vf', 'scale=1920:1080', '-c:v', 'libx264', '-crf', '5', '-pix_fmt', 'yuv420p', '-c:a', 'aac']);
const onDisk = (dir, url) => path.join(dir, 'uploads', url.replace(/^\/media\//, ''));
const settingRes = (dir) => {
  const db = new DatabaseSync(path.join(dir, 'zdybanka.db'), { readOnly: true });
  try {
    return db.prepare("SELECT value FROM settings WHERE key = 'video_res'").get()?.value;
  } finally {
    db.close();
  }
};

test('сервер сам перестискає старі відео після зменшення VIDEO_RES — один раз', { skip }, async () => {
  const dir = dataDir();

  // було 720p
  const s1 = await startProcess(dir, { VIDEO_RES: '720' });
  const olena = await register(s1.base, 'olena');
  const v = (await olena.post('/videos', form({ video: file('Дача.mp4', await big(), 'video/mp4') }))).body;
  const at720 = await waitFor(async () => {
    const r = (await olena.get(`/videos/${v.id}`)).body;
    return r.status === 'ready' && r;
  }, { timeout: 60000 });
  assert.equal(dims(onDisk(dir, at720.url)), '1280x720');
  await s1.stop();
  assert.equal(settingRes(dir), '720');

  // стало 360p: після перезапуску відео перестискається у фоні, а дивитися його можна й під час цього
  const s2 = await startProcess(dir);
  assert.match(s2.out(), /перестискаю до 360p у фоні \(1 шт\.\)/);
  const at360 = await waitFor(async () => {
    const r = (await on(s2, olena).get(`/videos/${v.id}`)).body;
    return r.url !== at720.url && r;
  }, { timeout: 60000 });
  assert.equal(at360.status, 'ready');
  assert.equal(dims(onDisk(dir, at360.url)), '640x360');
  assert.ok(at360.size < at720.size, `${at360.size} байт замість ${at720.size}`);
  await waitFor(() => /старі відео перестиснуто до 360p/.test(s2.out()), { timeout: 10000 });
  await s2.stop();
  assert.equal(settingRes(dir), '360');

  // наступний запуск нічого не перестискає
  const s3 = await startProcess(dir);
  assert.ok(!/перестискаю/.test(s3.out()), s3.out());
  await s3.stop();
});

test('npm run device -- compress перестискає старі відео з чату, коли сервер зупинено', { skip }, async () => {
  const dir = dataDir();
  const s1 = await startProcess(dir, { VIDEO_RES: '720' });
  const olena = await register(s1.base, 'olena');
  addAccount(dir, 'taras', 'taras');
  const taras = await signIn(s1.base, 'taras');
  const m = (await olena.post(`/messages/${taras.user.id}`, form({ video: file('Привіт.mp4', await big(), 'video/mp4') }))).body;
  const url = await waitFor(async () => {
    const items = (await taras.get(`/messages/${olena.user.id}`)).body.items;
    const msg = items.find((x) => x.id === m.id);
    return msg?.media?.status === 'ready' && msg.media.url;
  }, { timeout: 60000 });
  assert.equal(dims(onDisk(dir, url)), '1280x720');
  await s1.stop();

  const r = spawnSync(NODE[0], [...NODE.slice(1), 'server/device-cli.js', 'compress'], {
    cwd: ROOT, env: { ...process.env, DATA_DIR: dir, TELEGRAM: '0' }, encoding: 'utf8',
  });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /відео з повідомлень 1\/1 .*→/);
  assert.equal(settingRes(dir), '360');
  assert.ok(!fs.existsSync(onDisk(dir, url)), 'файл 720p видалено одразу: сервер зупинено');

  const s2 = await startProcess(dir);
  assert.ok(!/перестискаю/.test(s2.out()), 'сервер не перестискає вдруге');
  const msg = (await on(s2, taras).get(`/messages/${olena.user.id}`)).body.items.find((x) => x.id === m.id);
  assert.equal(dims(onDisk(dir, msg.media.url)), '640x360');
  await s2.stop();
});
