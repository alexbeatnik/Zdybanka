// Перевірка вже зібраного застосунку (а не вихідного коду): запускається, показує вікно, сам стає сервером і
// зупиняє його, коли виходить. Ловить те, чого не бачать інші тести: файл, який забули покласти в збірку.
//
//   cd desktop && npm run bundle && npx electron-builder --dir && cd .. && node e2e/packaged.mjs
//
// Шлях до застосунку знаходиться сам у desktop/dist або задається першим аргументом. На Linux без екрана — xvfb-run.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dist = path.join(root, 'desktop', 'dist');
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const PLACES = {
  darwin: [`mac-${process.arch}`, 'mac'].map((d) => `${d}/Здибанка.app/Contents/MacOS/Здибанка`),
  win32: ['win-unpacked/Здибанка.exe'],
  linux: ['linux-unpacked/zdybanka-desktop'],
};
const bin = process.argv[2] || PLACES[process.platform]?.map((p) => path.join(dist, p)).find((p) => fs.existsSync(p));
if (!bin) {
  console.error(`У ${dist} немає зібраного застосунку`);
  process.exit(1);
}

const port = Number(process.env.E2E_OWN_PORT || 3194);
const cdp = `http://127.0.0.1:${process.env.E2E_CDP_PORT || 9337}`;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-packaged-'));
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function waitFor(fn, what, ms = 60000) {
  const end = Date.now() + ms;
  while (Date.now() < end) {
    const v = await fn().catch(() => null);
    if (v) return v;
    await sleep(300);
  }
  throw new Error(`Не дочекалися: ${what}`);
}
const info = () => fetch(`http://127.0.0.1:${port}/api/server-info`).then((r) => r.json());
const page = async () => (await (await fetch(`${cdp}/json/list`)).json()).find((t) => t.url.startsWith('zdybanka://app/index.html'));

/** Виконати JS у вікні й дочекатися значення. */
async function evaluate(expression) {
  const ws = new WebSocket((await page()).webSocketDebuggerUrl);
  await new Promise((resolve, reject) => { ws.onopen = resolve; ws.onerror = reject; });
  const m = await new Promise((resolve) => {
    ws.onmessage = (e) => resolve(JSON.parse(e.data));
    ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression, awaitPromise: true, returnByValue: true } }));
  });
  ws.close();
  if (m.result?.exceptionDetails) throw new Error(m.result.exceptionDetails.exception?.description || m.result.exceptionDetails.text);
  return m.result.result.value;
}
const check = (ok, text) => {
  if (!ok) throw new Error(text);
  console.log(`  ✓ ${text}`);
};

const args = [`--remote-debugging-port=${new URL(cdp).port}`, ...(process.platform === 'linux' ? ['--no-sandbox'] : [])];
const app = spawn(bin, args, { env: { ...process.env, ZDYBANKA_USER_DATA: dir, ZDYBANKA_LANG: 'en', UPDATE_CHECK: '0', TELEGRAM: '0', P2P_DISCOVERY: '0' }, stdio: 'inherit' });
const gone = new Promise((r) => app.once('exit', r));
let code = 0;
try {
  await waitFor(page, 'вікно застосунку');
  await waitFor(() => evaluate("!!document.querySelector('.auth_lang')"), 'перша сторінка');
  check(await evaluate("document.documentElement.lang === 'en' && /server/i.test(document.body.innerText)"), 'вікно відкрилося, англійською');
  const s = await evaluate(`zdybankaDesktop.server.configure({ mode: 'local', port: ${port} }).then(() => zdybankaDesktop.server.start())`);
  check(s.state === 'running', `сервер у застосунку працює на порту ${port}${s.error ? `: ${s.error}` : ''}`);
  check((await info()).version === version, `версія сервера — ${version}`);
  check(await evaluate(`fetch('http://127.0.0.1:${port}/api/server-info').then((r) => r.json()).then((i) => i.registration_open)`), 'вікно може створити перший акаунт');
  check((await fetch(`http://127.0.0.1:${port}/js/app.js`)).ok, 'веб-клієнт на місці');
} catch (e) {
  console.error(`\n${e.message}`);
  code = 1;
}
app.kill();
await Promise.race([gone, sleep(10000)]);
if (!code && await info().catch(() => null)) {
  console.error('Застосунок закрито, а його сервер працює далі');
  code = 1;
}
if (app.exitCode === null && app.signalCode === null) app.kill('SIGKILL');
await sleep(500);
fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 500 });
console.log(code ? '\nЗБІРКА: Є ПОМИЛКИ' : '\nЗБІРКА: усе гаразд');
process.exit(code);
