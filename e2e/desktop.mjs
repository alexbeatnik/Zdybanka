// UI-тести застосунку для комп’ютера (desktop/, Electron) у Manul.
//
//   npm run test:desktop
//
// Скрипт піднімає тестовий сервер (як npm run test:e2e: демо-дані, тестовий «диск»), запускає застосунок
// з окремою текою даних і портом CDP і проганяє сценарії з e2e/desktop/ по черзі в його вікні.
// Між сценаріями він сам вимикає й знову вмикає сервер — так перевіряється офлайн-режим, —
// а відтворення збереженого перевіряє через CDP. Потрібні Manul, ffmpeg і `npm install` у desktop/.
// Інші порти — E2E_PORT (сервер), E2E_OWN_PORT (сервер застосунку), E2E_CDP_PORT; не видаляти дані — E2E_KEEP=1.
import { spawn, spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const desktopDir = path.join(root, 'desktop');
const port = process.env.E2E_PORT || '3197';
const ownPort = process.env.E2E_OWN_PORT || '3196';
const cdpPort = process.env.E2E_CDP_PORT || '9335';
const cdp = `http://127.0.0.1:${cdpPort}`;
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-desktop-'));
const userData = path.join(tmp, 'app');
const nodeArgs = ['--disable-warning=ExperimentalWarning'];
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let electronBin;
try {
  electronBin = createRequire(path.join(desktopDir, 'package.json'))('electron');
} catch {
  console.error('Electron не встановлено: виконайте npm install у теці desktop/');
  process.exit(1);
}
if (spawnSync('ffmpeg', ['-version']).status !== 0) {
  console.error('Для цих тестів потрібен ffmpeg: сервер стискає копії для збереження');
  process.exit(1);
}

/* ---------- «Диск» і дані сервера ---------- */

const nas = path.join(tmp, 'nas');
const ff = (out, args) => {
  fs.mkdirSync(path.dirname(path.join(nas, out)), { recursive: true });
  const r = spawnSync('ffmpeg', ['-v', 'error', '-y', ...args, path.join(nas, out)]);
  if (r.status !== 0) throw new Error(`ffmpeg: ${r.stderr}`);
};
// фільм 1280×720 — щоб було що стискати до 360p; FLAC і MP3 320 кбіт/с — щоб було що стискати в AAC
ff('Фільми/Літо в Карпатах.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '8', '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest']);
ff('Ще відео/Свято.mp4', ['-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=15', '-t', '2', '-pix_fmt', 'yuv420p']);
// для вбудованого плеєра: MKV з H.264, двома доріжками AC3 і субтитрами — і H.265 (як фільми BDRip), якщо ffmpeg уміє libx265
const srtIn = path.join(tmp, 'in.srt');
fs.writeFileSync(srtIn, '1\n00:00:01,000 --> 00:00:09,000\nСубтитри з фільму\n');
ff('Ще відео/Серія.mkv', ['-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=25', '-f', 'lavfi', '-i', 'sine=frequency=440', '-f', 'lavfi', '-i', 'sine=frequency=880',
  '-i', srtIn, '-t', '20', '-map', '0:v', '-map', '1:a', '-map', '2:a', '-map', '3:s', '-c:v', 'libx264', '-g', '25', '-pix_fmt', 'yuv420p', '-c:a', 'ac3', '-c:s', 'srt',
  '-metadata:s:a:0', 'language=ukr', '-metadata:s:a:1', 'language=eng', '-metadata:s:s:0', 'language=ukr']);
const x265 = String(spawnSync('ffmpeg', ['-hide_banner', '-encoders']).stdout).includes('libx265');
if (x265) {
  ff('Ще відео/Фільм H.265.mkv', ['-f', 'lavfi', '-i', 'testsrc2=size=1920x800:rate=24', '-f', 'lavfi', '-i', 'sine=frequency=330', '-t', '12',
    '-c:v', 'libx265', '-preset', 'ultrafast', '-x265-params', 'log-level=error:keyint=24', '-pix_fmt', 'yuv420p10le', '-c:a', 'eac3']);
}
ff('Музика/Океан Ельзи/01 - Обійми.flac', ['-f', 'lavfi', '-i', 'sine=frequency=440', '-t', '20', '-c:a', 'flac', '-metadata', 'artist=Океан Ельзи', '-metadata', 'title=Обійми']);
ff('Музика/Океан Ельзи/02 - Без бою.mp3', ['-f', 'lavfi', '-i', 'sine=frequency=523', '-t', '15', '-c:a', 'libmp3lame', '-b:a', '320k', '-metadata', 'artist=Океан Ельзи', '-metadata', 'title=Без бою']);

const env = { ...process.env, DATA_DIR: path.join(tmp, 'data'), PORT: port, HOST: '127.0.0.1', NAS_DIR: nas, TELEGRAM: '0' };
const seed = spawnSync(process.execPath, [...nodeArgs, 'server/seed.js'], { cwd: root, env, encoding: 'utf8' });
if (seed.status !== 0) {
  console.error(seed.stdout, seed.stderr);
  process.exit(1);
}

async function waitFor(fn, what, ms = 20000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    try {
      const v = await fn();
      if (v) return v;
    } catch {}
    await sleep(200);
  }
  throw new Error(`Не дочекалися: ${what}`);
}
const up = (p) => fetch(`http://127.0.0.1:${p}/api/server-info`).then((r) => r.ok);

let server = null;
async function startServer() {
  server = spawn(process.execPath, [...nodeArgs, 'e2e/server.mjs'], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'] });
  await waitFor(() => up(port), `сервер на порту ${port}`);
}
async function stopServer() {
  if (!server) return;
  const s = server;
  server = null;
  const gone = new Promise((r) => s.once('exit', r));
  s.kill();
  await gone;
}

/* ---------- Застосунок і CDP ---------- */

let app = null;
const MAIN = 'zdybanka://app/index.html'; // головне вікно (а не приховане, яким застосунок переносить старі налаштування)
async function startApp(dir = userData, extraEnv = {}) {
  app = spawn(electronBin, [desktopDir, `--remote-debugging-port=${cdpPort}`], { env: { ...process.env, ZDYBANKA_USER_DATA: dir, ZDYBANKA_LANG: 'uk', UPDATE_CHECK: '0', ...extraEnv }, stdio: 'ignore' });
  await waitFor(async () => (await (await fetch(`${cdp}/json/list`)).json()).some((t) => t.url.startsWith(MAIN)), 'вікно застосунку');
}
async function stopApp() {
  if (!app) return;
  const a = app;
  app = null;
  const gone = new Promise((r) => a.once('exit', r));
  a.kill();
  await gone;
}

/** Виконати JS у вікні застосунку. */
async function evaluate(expression) {
  const list = await (await fetch(`${cdp}/json/list`)).json();
  const ws = new WebSocket(list.find((t) => t.url.startsWith(MAIN)).webSocketDebuggerUrl);
  await new Promise((r, j) => {
    ws.onopen = r;
    ws.onerror = j;
  });
  const res = await new Promise((resolve) => {
    ws.onmessage = (e) => {
      const m = JSON.parse(e.data);
      if (m.id === 1) resolve(m.result);
    };
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  ws.close();
  if (res.exceptionDetails) throw new Error(res.exceptionDetails.exception?.description || 'помилка в сторінці');
  return res.result.value;
}

const manul = process.env.MANUL || 'manul';
function hunt(file) {
  const args = ['run', '--cdp', cdp, '--target', 'url=zdybanka://app', '--isolate=false', '--timeout', '20s',
    '--var', `server=127.0.0.1:${port}`, '--var', `own_port=${ownPort}`, ...process.argv.slice(2), `desktop/${file}`];
  const r = spawnSync(manul, args, { cwd: here, stdio: 'inherit' });
  if (r.error) throw new Error(`Не вдалося запустити Manul (${manul}): ${r.error.message}`);
  if (r.status !== 0) throw new Error(`Сценарій ${file} не пройшов`);
}

const failures = [];
function check(ok, text) {
  console.log(`${ok ? '  ✓' : '  ✗'} ${text}`);
  if (!ok) failures.push(text);
}

/* ---------- Сценарії ---------- */

/** Перший запуск начисто: застосунок сам запускає свій сервер, нічого не питаючи; зайнятий порт 3000 — бере інший. */
async function firstLaunch() {
  const dir = path.join(tmp, 'first');
  const blocker = net.createServer();
  await new Promise((r) => blocker.once('error', r).listen(3000, '0.0.0.0', r)); // зайнятий кимось іншим — теж годиться
  await startApp(dir, { P2P_DISCOVERY: '0' }); // тестовий вузол не оголошує себе в справжній мережі
  const text = await waitFor(() => evaluate(`document.body.innerText`).then((t) => (/стане його власником/.test(t) ? t : '')), 'реєстрація першого користувача');
  check(!/Сервер уже є в мережі/.test(text), 'перший запуск — без вибору сервера, одразу реєстрація');
  const cfg = JSON.parse(fs.readFileSync(path.join(dir, 'desktop.json'), 'utf8')).server;
  check(cfg.mode === 'local' && cfg.port > 3000 && (await up(cfg.port)), `свій сервер запустився на вільному порту й запам’ятав його (${JSON.stringify(cfg)})`);

  // свій профіль уже є на іншому пристрої: тут лише логін і пароль, далі — «Поруч» і «Це я»
  check(/Приєднати цей пристрій/.test(text), 'на першому запуску можна приєднати пристрій до свого профілю');
  await evaluate(`document.querySelector('[data-act="auth-join"]').click()`);
  const join = await evaluate(`({ name: !!document.querySelector('input[name=first_name]').offsetParent, button: document.querySelector('[data-form=register] [type=submit]').textContent })`);
  check(!join.name && join.button === 'Далі', `приєднання питає лише логін і пароль (${JSON.stringify(join)})`);
  await evaluate(`(() => { const f = document.querySelector('[data-form=register]'); f.login.value = 'owner'; f.password.value = 'secret123'; f.requestSubmit(); })()`);
  const onNearby = await waitFor(() => evaluate(`location.hash.startsWith('#/nearby') && /натисніть «Це я» біля себе/.test(document.body.innerText)`), '«Поруч»').catch(() => false);
  check(onNearby, 'після реєстрації — «Поруч» з підказкою, як приєднати пристрій («Це я»)');
  const reg = await fetch(`http://127.0.0.1:${cfg.port}/api/auth/register`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ login: 'stranger', password: 'secret123', first_name: 'Чужий' }),
  });
  check(reg.status === 403, `хтось інший у мережі не зареєструється на цьому пристрої (${reg.status})`);

  // «Очистити профіль»: усе стерто, сервер запустився знову, застосунок — знову на першому запуску
  await evaluate(`location.hash = '#/settings'`);
  await waitFor(() => evaluate(`!!document.querySelector('[data-act="device-reset"]')`), 'кнопка «Очистити профіль» у налаштуваннях');
  await evaluate(`document.querySelector('[data-act="device-reset"]').click()`);
  await waitFor(() => evaluate(`!!document.querySelector('input[name=reset_password]')`), 'вікно очищення профілю');
  await evaluate(`(() => { document.querySelector('input[name=reset_password]').value = 'secret123'; [...document.querySelectorAll('.box_controls .btn')].find((b) => b.textContent === 'Очистити все').click(); })()`);
  await waitFor(() => evaluate(`/стане його власником/.test(document.body.innerText)`), 'після очищення — знову перший запуск', 90000);
  const info = await fetch(`http://127.0.0.1:${cfg.port}/api/server-info`).then((r) => r.json());
  check(info.has_users === false, 'профіль очищено: на пристрої нікого, сервер працює на тому самому порту');
  await stopApp();
  blocker.close();
  check(!(await up(cfg.port).catch(() => false)), 'після виходу із застосунку його сервер зупинився');
}

/**
 * Застосунок, яким він був до перейменування (схема freetter://), зберіг вхід і тему у своєму localStorage:
 * нова версія переносить їх на свою адресу один раз, під новими назвами ключів.
 */
async function oldSettings() {
  const dir = path.join(tmp, 'old');
  const script = path.join(tmp, 'old-app.cjs');
  fs.writeFileSync(script, `const { app, protocol, BrowserWindow } = require('electron');
app.setPath('userData', ${JSON.stringify(dir)});
protocol.registerSchemesAsPrivileged([{ scheme: 'freetter', privileges: { standard: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true } }]);
app.whenReady().then(async () => {
  protocol.handle('freetter', () => new Response('<!doctype html>', { headers: { 'Content-Type': 'text/html' } }));
  const w = new BrowserWindow({ show: false });
  await w.loadURL('freetter://app/index.html');
  await w.webContents.executeJavaScript("localStorage.setItem('ft_theme', 'dark'); localStorage.setItem('ft_server', 'http://127.0.0.1:${port}'); true");
  app.quit();
});`);
  const old = spawn(electronBin, [script], { stdio: 'ignore' });
  await new Promise((r) => old.once('exit', r));
  fs.writeFileSync(path.join(dir, 'desktop.json'), JSON.stringify({ server: { mode: 'remote' } }));
  await startApp(dir);
  const ls = await waitFor(() => evaluate(`document.readyState === 'complete' && JSON.stringify({ theme: localStorage.getItem('zd_theme'), server: localStorage.getItem('zd_server'), old: Object.keys(localStorage).filter((k) => k.startsWith('ft_')), dark: document.documentElement.dataset.theme })`), 'вікно після перенесення');
  const got = JSON.parse(ls);
  check(got.theme === 'dark' && got.server === `http://127.0.0.1:${port}` && !got.old.length && got.dark === 'dark',
    `тема й адреса сервера зі старої версії — на місці, під новими назвами (${ls})`);
  check(fs.existsSync(path.join(dir, 'storage-moved')), 'переносить один раз');
  await stopApp();
}

async function main() {
  await firstLaunch();
  await startServer();
  await oldSettings();
  // далі — людина вибрала в налаштуваннях сервер деінде в мережі
  fs.mkdirSync(userData, { recursive: true });
  fs.writeFileSync(path.join(userData, 'desktop.json'), JSON.stringify({ server: { mode: 'remote' } }));
  await startApp();
  console.log(`Тестовий сервер: http://127.0.0.1:${port}; застосунок: CDP ${cdp}; дані: ${tmp}`);

  hunt('1_save.hunt');
  const files = fs.readdirSync(path.join(userData, 'offline', 'files'));
  const mp4 = files.filter((f) => f.endsWith('.mp4')).map((f) => path.join(userData, 'offline', 'files', f));
  const dims = mp4.map((f) => spawnSync('ffprobe', ['-v', 'error', '-select_streams', 'v:0', '-show_entries', 'stream=width,height', '-of', 'csv=s=x:p=0', f], { encoding: 'utf8' }).stdout.trim());
  check(dims.length === 1 && dims[0] === '640x360', `збережене відео — 640×360 (${dims.join(', ') || 'немає'})`);
  // MP3 320 кбіт/с стискається до 96; FLAC з тестовим тоном і так легший за 192 — береться як є
  check(files.filter((f) => /\.(m4a|flac)$/.test(f)).length === 2 && files.some((f) => f.endsWith('.m4a')), `обидві пісні збережено (${files.join(', ')})`);

  // сервер зник — застосунок відкривається в офлайн-режимі
  await stopServer();
  await evaluate('location.reload()').catch(() => {});
  await sleep(1500);
  hunt('2_offline.hunt');
  const song = await evaluate(`new Promise((resolve) => setTimeout(() => resolve({
    playing: document.body.classList.contains('player_playing'), time: document.querySelector('.pl_time')?.textContent }), 1200))`);
  check(song.playing && !/^0:00 /.test(song.time || ''), `музика грає з диска без сервера (${JSON.stringify(song)})`);
  const video = await evaluate(`new Promise((resolve) => {
    const v = document.querySelector('video');
    v.muted = true;
    v.play().then(() => setTimeout(() => resolve({ src: v.src, t: v.currentTime, w: v.videoWidth, music: document.body.classList.contains('player_playing') }), 1200), (e) => resolve({ error: e.message }));
  })`);
  check(video.src?.startsWith('zdybanka://app/offline/') && video.t > 0.3 && video.w === 640, `відео грає з диска без сервера (${JSON.stringify(video)})`);
  check(video.music === false, 'увімкнули відео — музика стала на паузу, разом вони не грають');

  // сервер повернувся
  await startServer();
  hunt('3_back_online.hunt');

  // відео не зупиняється, коли йдеш на іншу сторінку: грає далі у вікні в кутку, а «Повернутися» продовжує його
  // на своїй сторінці з того самого місця (Manul не натискає вбудовані кнопки відео, тож запускаємо його тут)
  const dock = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    const until = async (fn, ms = 20000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const r = fn(); if (r) return r; }
      return null;
    };
    const link = (re) => [...document.querySelectorAll('#page_body a')].find((a) => re.test(a.textContent));
    location.hash = '#/videos?tab=disk';
    (await until(() => link(/^\\s*Фільми\\s*$/)))?.click();
    (await until(() => link(/Літо в Карпатах/)))?.click();
    const v = await until(() => document.querySelector('#page_body .vp_player video'));
    if (!v) return { error: 'немає відео' };
    v.muted = true;
    await v.play();
    await sleep(800);
    location.hash = '#/feed';
    await until(() => document.title.startsWith('Стрічка'));
    const t1 = v.currentTime;
    await sleep(800);
    const inDock = !!v.closest('.video_dock');
    const playing = !v.paused;
    const t2 = v.currentTime;
    document.querySelector('.vd_back').click();
    const back = await until(() => !document.querySelector('.video_dock') && document.querySelector('#page_body .vp_player video'));
    await sleep(800);
    const t3 = back?.currentTime;
    const playingBack = !!back && !back.paused;
    // поставили на паузу й пішли в «Стрічку»: відео чекає в кутку, а пункт меню «Відео» веде назад до нього
    back.pause();
    const t4 = back.currentTime;
    document.querySelector('a.nav_item[data-menu="feed"]').click();
    await until(() => document.title.startsWith('Стрічка'));
    const waiting = !!back.closest('.video_dock') && back.paused;
    document.querySelector('a.nav_item[data-menu="videos"]').click();
    const again = await until(() => !document.querySelector('.video_dock') && document.querySelector('#page_body .vp_player video'));
    await sleep(300);
    return { inDock, playing, t1, t2, back: !!back, t3, playingBack,
      t4, waiting, again: !!again, hash: decodeURIComponent(location.hash), t5: again?.currentTime, pausedAgain: again?.paused };
  })()`);
  check(dock.inDock && dock.playing && dock.t2 > dock.t1, `відео грає далі у вікні в кутку, коли перейшов у «Стрічку» (${JSON.stringify(dock)})`);
  check(dock.back && dock.playingBack && dock.t3 >= dock.t2, `«Повернутися» — відео продовжується на своїй сторінці з того самого місця (${JSON.stringify(dock)})`);
  check(dock.waiting && dock.again && /Літо в Карпатах/.test(dock.hash) && dock.pausedAgain && Math.abs(dock.t5 - dock.t4) < 0.1,
    `відео на паузі не губиться: «Відео» в меню повертає до нього, на тій самій секунді (${JSON.stringify(dock)})`);

  // історія перегляду: зупинився на 6-й секунді й пішов — на «Диску» є «Продовжити перегляд», і фільм іде звідти
  const hist = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    const until = async (fn, ms = 20000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const r = fn(); if (r) return r; }
      return null;
    };
    const link = (re) => [...document.querySelectorAll('#page_body a')].find((a) => re.test(a.textContent));
    document.querySelector('.vd_close')?.click();
    location.hash = '#/videos?tab=disk';
    (await until(() => link(/^\\s*Фільми\\s*$/)))?.click();
    (await until(() => link(/Літо в Карпатах/)))?.click();
    const v = await until(() => document.querySelector('#page_body .vp_player video'));
    v.muted = true;
    await v.play();
    v.currentTime = 6;
    await sleep(400);
    v.pause();
    await sleep(800);
    location.hash = '#/feed';
    await until(() => document.title.startsWith('Стрічка'));
    document.querySelector('.vd_close')?.click();
    location.hash = '#/videos?tab=disk';
    const row = await until(() => document.querySelector('.disk_continue'));
    const text = row?.textContent.replace(/\\s+/g, ' ').trim();
    row?.querySelector('a.video_card').click();
    const back = await until(() => document.querySelector('#page_body .disk_resume') && document.querySelector('#page_body .vp_player video'));
    await until(() => back && back.readyState >= 1 && back.currentTime > 1, 5000);
    return { text, note: document.querySelector('.disk_resume')?.textContent.replace(/\\s+/g, ' ').trim(), t: back?.currentTime };
  })()`);
  check(/Продовжити перегляд/.test(hist.text) && /Літо в Карпатах/.test(hist.text) && /залишилося/.test(hist.text),
    `недодивлене видно на «Диску» в «Продовжити перегляд» (${JSON.stringify(hist)})`);
  check(/Продовжуємо з 0:06/.test(hist.note) && Math.abs(hist.t - 6) < 1, `фільм продовжується з того місця, де зупинився (${JSON.stringify(hist)})`);

  // вбудований плеєр: MKV з AC3 грає в самому застосунку як є (1280×720, не 360p), перемотується, доріжки й субтитри вибираються;
  // H.265 10 біт (як BDRip-фільми) — теж
  const stream = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    const until = async (fn, ms = 20000) => {
      for (const end = Date.now() + ms; Date.now() < end; await sleep(200)) { const r = fn(); if (r) return r; }
      return null;
    };
    const link = (re) => [...document.querySelectorAll('#page_body a')].find((a) => re.test(a.textContent));
    const open = async (re) => {
      document.querySelector('.vd_close')?.click();
      const old = document.querySelector('#page_body .vp_player video');
      old?.pause();
      location.hash = '#/videos?tab=disk';
      await until(() => document.querySelector('#page_body .disk_roots') && !document.querySelector('#page_body .vp_player'));
      (await until(() => link(/^\\s*Ще відео\\s*$/)))?.click();
      (await until(() => link(re)))?.click();
      const v = await until(() => { const x = document.querySelector('#page_body .vp_player video[data-key]'); return x !== old && x; });
      if (!v) return null;
      v.muted = true;
      await v.play().catch(() => {});
      await until(() => v.currentTime > 0.5, 15000);
      return v;
    };
    const v = await open(/Серія/);
    if (!v) return { error: 'немає вбудованого плеєра' };
    const first = { src: v.src.slice(0, 5), t: v.currentTime, w: v.videoWidth, h: v.videoHeight, about: document.querySelector('.disk_about')?.textContent };
    v.currentTime = 14;
    await until(() => !v.seeking && v.currentTime > 14.2, 15000);
    const seek = { t: v.currentTime, paused: v.paused };
    const pick = (k, val) => { const s = document.querySelector('.vp_tracks select[data-k=' + k + ']'); s.value = val; s.dispatchEvent(new Event('change', { bubbles: true })); return s.options.length; };
    const audios = pick('audio', '1');
    await sleep(300);
    await until(() => v.currentTime > 14.6 && !v.paused, 15000);
    const afterAudio = { t: v.currentTime, paused: v.paused };
    v.currentTime = 2;
    await until(() => !v.seeking && v.currentTime >= 2, 15000);
    pick('subs', 's0');
    const cue = await until(() => v.textTracks[0]?.activeCues?.[0]?.text, 10000);
    v.pause();
    localStorage.removeItem('zd_audio_lang');
    localStorage.removeItem('zd_subs_lang');
    let hevc = null;
    if (${x265}) {
      const h = await open(/Фільм H\\.265/);
      hevc = h ? { t: h.currentTime, w: h.videoWidth, about: document.querySelector('.disk_about')?.textContent, err: h.error?.message } : { error: 'не відкрилося' };
      h?.pause();
    }
    return { first, seek, audios, afterAudio, cue, hevc };
  })()`);
  check(stream.first?.src === 'blob:' && stream.first.t > 0.5 && stream.first.w === 1280 && /як є/.test(stream.first.about || ''),
    `MKV з AC3 грає у вбудованому плеєрі як є, 1280×720 (${JSON.stringify(stream)})`);
  check(stream.seek?.t > 14.2 && !stream.seek.paused, `перемотка вперед, куди ще не завантажено (${JSON.stringify(stream.seek)})`);
  check(stream.audios === 2 && stream.afterAudio?.t > 14.6 && !stream.afterAudio.paused, `інша звукова доріжка — з того самого місця (${JSON.stringify(stream)})`);
  check(stream.cue === 'Субтитри з фільму', `субтитри з MKV показуються (${JSON.stringify(stream.cue)})`);
  if (x265) check(stream.hevc?.t > 0.5 && stream.hevc.w === 1920 && !stream.hevc.err, `H.265 10 біт грає (${JSON.stringify(stream.hevc)})`);

  // фото можна перетягнути з комп’ютера на нове повідомлення; кинуте повз — не відкривається замість застосунку
  const drop = await evaluate(`(async () => {
    const sleep = (ms) => new Promise((ok) => setTimeout(ok, ms));
    location.hash = '#/feed';
    for (let i = 0; i < 50 && !document.querySelector('.post_form'); i++) await sleep(200);
    const c = document.createElement('canvas');
    c.width = 320; c.height = 240;
    c.getContext('2d').fillRect(0, 0, 320, 240);
    const blob = await new Promise((ok) => c.toBlob(ok, 'image/jpeg', 0.9));
    const dt = new DataTransfer();
    dt.items.add(new File([blob], 'фото.jpg', { type: 'image/jpeg' }));
    const form = document.querySelector('.post_form');
    const over = new DragEvent('dragover', { bubbles: true, cancelable: true, dataTransfer: dt });
    form.querySelector('textarea').dispatchEvent(over);
    const lit = form.classList.contains('drop_on');
    form.querySelector('textarea').dispatchEvent(new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt }));
    for (let i = 0; i < 50 && !form.querySelector('.post_form_atts img'); i++) await sleep(100);
    const outside = new DragEvent('drop', { bubbles: true, cancelable: true, dataTransfer: dt });
    document.querySelector('#topbar').dispatchEvent(outside);
    return { lit, attached: !!form.querySelector('.post_form_atts img'), outsideBlocked: outside.defaultPrevented, hash: location.hash };
  })()`);
  check(drop.lit && drop.attached, `фото перетягується з комп’ютера на нове повідомлення (${JSON.stringify(drop)})`);
  check(drop.outsideBlocked && drop.hash === '#/feed', `файл, кинутий повз, не відкривається замість застосунку (${JSON.stringify(drop)})`);

  // цей комп’ютер — сервер
  hunt('4_own_server.hunt');
  check(await up(ownPort), `сервер застосунку відповідає на порту ${ownPort}`);
  const cfg = JSON.parse(fs.readFileSync(path.join(userData, 'desktop.json'), 'utf8'));
  check(cfg.server.mode === 'local' && cfg.server.port === Number(ownPort), 'вибір «Цей комп’ютер — сервер» запам’ятався');
}

let code = 0;
try {
  await main();
} catch (e) {
  console.error(`\n${e.message}`);
  code = 1;
}
if (app) {
  await stopApp();
  // сервер застосунку зупиняється разом із ним
  if (!code) check(!(await up(ownPort).catch(() => false)), 'після виходу із застосунку його сервер зупинився');
}
await stopServer();
if (failures.length) code = 1;
if (process.env.E2E_KEEP) console.log(`Дані тестового запуску: ${tmp}`);
else fs.rmSync(tmp, { recursive: true, force: true });
console.log(code ? '\nЗАСТОСУНОК: Є ПОМИЛКИ' : '\nЗАСТОСУНОК: усе гаразд');
process.exit(code);
