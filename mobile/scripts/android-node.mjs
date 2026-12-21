// Android: телефон — повний вузол Здибанки зі своєю базою (той самий сервер, що й на ноутбуці).
//   node scripts/android-node.mjs www     — екран запуску в mobile/www: чекає, поки вузол на телефоні запуститься, і відкриває його;
//   node scripts/android-node.mjs bundle  — сервер, веб-клієнт і залежності → android/app/src/main/assets/zdybanka.zip,
//                                           Node (scripts/build-node-android.sh) → android/app/src/main/jniLibs/<abi>/libnode.so,
//                                           ffmpeg (scripts/build-ffmpeg-android.sh), якщо зібраний, → туди ж.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const mobile = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const root = path.resolve(mobile, '..');
const PORT = 3000; // як LocalNode.PORT
const cmd = process.argv[2];

if (cmd === 'www') {
  const www = path.join(mobile, 'www');
  fs.rmSync(www, { recursive: true, force: true });
  fs.mkdirSync(www, { recursive: true });
  const logo = fs.readFileSync(path.join(root, 'web', 'img', 'icon.svg'), 'utf8').replace(/<\?xml[^>]*>\s*/, '');
  fs.writeFileSync(path.join(www, 'index.html'), `<!doctype html>
<!-- Згенеровано mobile/scripts/android-node.mjs — не редагуйте вручну. -->
<html lang="uk">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<title>Здибанка</title>
<style>
  html, body { height: 100%; margin: 0; }
  body { display: grid; place-content: center; justify-items: center; gap: 14px; background: #f4f6f3; color: #1d2b26;
    font: 15px/1.4 system-ui, sans-serif; text-align: center; padding: 24px; box-sizing: border-box; }
  svg { width: 72px; height: 72px; border-radius: 18px; }
  small { color: #66756f; max-width: 300px; }
  #state { font-weight: 600; max-width: 300px; }
  button { font: inherit; font-weight: 600; border: 0; border-radius: 10px; padding: 11px 18px; background: #045756; color: #fff; }
  button[hidden], pre[hidden] { display: none; }
  button.gray { background: #e3e8e4; color: #1d2b26; }
  .row { display: flex; gap: 10px; flex-wrap: wrap; justify-content: center; }
  pre { max-width: 320px; max-height: 30vh; overflow: auto; margin: 0; padding: 10px; border-radius: 10px; background: #e3e8e4;
    font: 11px/1.35 ui-monospace, monospace; white-space: pre-wrap; word-break: break-word; text-align: left; }
</style>
</head>
<body>
${logo.trim()}
<div id="state">Запускаємо Здибанку…</div>
<small id="hint"></small>
<button type="button" id="remove" hidden>Видалити попередню версію</button>
<pre id="log" hidden></pre>
<div class="row">
  <button type="button" id="retry" hidden>Спробувати ще раз</button>
  <button type="button" class="gray" id="copy" hidden>Скопіювати звіт</button>
</div>
<script>
  // Вузол на телефоні (LocalNode) щойно стартував — чекаємо, поки він відповість, і відкриваємо його.
  // Місце вузла (порт) може тримати інший застосунок — найчастіше попередня версія Здибанки (з іншим
  // ідентифікатором вона ставилася окремо від цієї): тоді не відкриваємо її, а пропонуємо видалити.
  // Вузол так і не відповів — показуємо чому (window.ZdybankaNode.report із застосунку): людина копіює звіт і надсилає.
  const NODE = 'http://127.0.0.1:${PORT}';
  let started = Date.now();
  const $ = (id) => document.getElementById(id);
  // код завершення понад 128 — вузол зупинив сигнал
  const SIGNALS = { 132: 'процесор телефона не знає однієї з інструкцій (SIGILL)', 134: 'аварійна зупинка (SIGABRT)',
    135: 'помилка доступу до файлу в пам’яті (SIGBUS)', 137: 'Android зупинив його примусово (SIGKILL)', 139: 'звернення до недозволеної пам’яті (SIGSEGV)' };
  const report = () => {
    try {
      return window.ZdybankaNode ? JSON.parse(window.ZdybankaNode.report()) : null;
    } catch {
      return null;
    }
  };
  const reason = (r) => r.error || (r.code > 128 ? 'Сервер зупинився: ' + (SIGNALS[r.code] || 'сигнал ' + (r.code - 128)) + '.'
    : r.code >= 0 ? 'Сервер зупинився з кодом ' + r.code + '.' : '');
  $('remove').onclick = () => {
    // міст застосунку з'являється на сторінці з наступного завантаження — якщо його ще немає, перезавантажити
    if (window.ZdybankaOld) window.ZdybankaOld.remove();
    else location.reload();
  };
  $('retry').onclick = () => {
    window.ZdybankaNode?.retry();
    started = Date.now();
    show('Запускаємо Здибанку…', '');
  };
  $('copy').onclick = async () => {
    const text = 'Здибанка: звіт про запуск\\n' + JSON.stringify(report() || {}, null, 2);
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      const t = document.createElement('textarea');
      t.value = text;
      document.body.append(t);
      t.select();
      document.execCommand('copy');
      t.remove();
    }
    $('copy').textContent = 'Звіт скопійовано';
  };
  function show(state, hint, o = {}) {
    $('state').textContent = state;
    $('hint').textContent = hint;
    $('remove').hidden = !o.remove;
    $('retry').hidden = !o.retry;
    $('copy').hidden = !o.copy;
    $('log').hidden = !o.log;
    $('log').textContent = o.log || '';
  }
  const lastLines = (r) => (r?.log || '').trim().split('\\n').slice(-12).join('\\n');
  async function wait() {
    let app = null;
    try {
      app = (await (await fetch(NODE + '/api/server-info', { cache: 'no-store' })).json()).app;
    } catch {}
    if (app === 'zdybanka') {
      location.replace(NODE + '/');
      return;
    }
    if (app === 'freetter') {
      show('На телефоні ще працює попередня версія Здибанки — через неї ця не може запуститися',
        'Щоб нічого з телефона не загубилося, спершу на комп’ютері з новою Здибанкою в тій самій мережі Wi‑Fi натисніть «Поруч» → «Синхронізувати пристрої». '
        + 'Потім видаліть попередню версію, а цей телефон приєднайте до свого профілю.', { remove: true });
    } else if (app !== null) {
      show('Місце Здибанки на телефоні зайняла інша програма', 'Закрийте її — і Здибанка запуститься.');
    } else {
      const r = report();
      const waited = Date.now() - started;
      if (!r && waited > 5000 && !sessionStorage.getItem('zd_reloaded')) {
        // міст застосунку з'являється з наступного завантаження сторінки
        sessionStorage.setItem('zd_reloaded', '1');
        location.reload();
        return;
      }
      if (r?.gave_up) {
        show('Здибанка не змогла запуститися на цьому телефоні',
          (reason(r) + ' Скопіюйте звіт і надішліть його тому, хто дав вам Здибанку.').trim(),
          { retry: true, copy: true, log: lastLines(r) });
      } else if (waited > 60000) {
        show('Здибанка запускається задовго', (reason(r || {}) + ' Якщо так і не відкриється — скопіюйте звіт і надішліть його тому, хто дав вам Здибанку.').trim(),
          { retry: true, copy: !!r, log: lastLines(r) });
      } else if (waited > 20000) {
        show('Здибанка ще запускається…', 'Перший запуск після встановлення чи оновлення трохи довший.');
      }
    }
    setTimeout(wait, app ? 1000 : 300);
  }
  wait();
</script>
</body>
</html>
`);
  console.log('Екран запуску: mobile/www');
} else if (cmd === 'bundle') {
  const main = path.join(mobile, 'android', 'app', 'src', 'main');
  if (!fs.existsSync(main)) throw new Error('Спершу: npx cap add android');
  // що потрібно серверу: його код, веб-клієнт і залежності без dev (npm ls знає дерево)
  const stage = path.join(mobile, '.bundle', 'zdybanka');
  fs.rmSync(path.dirname(stage), { recursive: true, force: true });
  fs.mkdirSync(stage, { recursive: true });
  const copy = (rel) => fs.cpSync(path.join(root, rel), path.join(stage, rel), { recursive: true, filter: (p) => !p.endsWith('.DS_Store') });
  for (const rel of ['package.json', 'server/index.js', 'server/src', 'web']) copy(rel);
  const deps = execFileSync('npm', ['ls', '--omit=dev', '--all', '--parseable'], { cwd: root, encoding: 'utf8' })
    .split('\n').map((p) => p.trim()).filter((p) => p && p !== root).map((p) => path.relative(root, p));
  for (const rel of new Set(deps)) if (rel.startsWith('node_modules')) copy(rel);
  const zip = path.join(main, 'assets', 'zdybanka.zip');
  fs.mkdirSync(path.dirname(zip), { recursive: true });
  fs.rmSync(zip, { force: true });
  execFileSync('zip', ['-qrX', zip, '.'], { cwd: stage });
  // версія — за вмістом файлів, а не архіву (у ньому ще й час змін): застосунок розпаковує сервер, лише коли він змінився
  const hash = crypto.createHash('sha256');
  for (const f of fs.readdirSync(stage, { recursive: true }).sort()) {
    const full = path.join(stage, f);
    if (fs.statSync(full).isFile()) hash.update(`${f}\0`).update(fs.readFileSync(full));
  }
  const version = hash.digest('hex').slice(0, 16);
  fs.writeFileSync(path.join(main, 'assets', 'zdybanka.version'), `${version}\n`);
  console.log(`Сервер: assets/zdybanka.zip (${(fs.statSync(zip).size / 1024 / 1024).toFixed(1)} МБ, ${deps.length} пакетів), версія ${version}`);

  // Node і ffmpeg (scripts/build-ffmpeg-android.sh: libffmpeg.so, libffprobe.so, libavcodec.so…) — усе з node-bin/<abi>;
  // старі файли з jniLibs прибираються, щоб у застосунок не потрапило те, чого вже не збирають
  let any = false;
  for (const abi of ['arm64-v8a', 'x86_64']) {
    const src = path.join(mobile, 'node-bin', abi);
    if (!fs.existsSync(path.join(src, 'libnode.so'))) continue;
    const dest = path.join(main, 'jniLibs', abi);
    fs.rmSync(dest, { recursive: true, force: true });
    fs.mkdirSync(dest, { recursive: true });
    const libs = fs.readdirSync(src).filter((f) => /^lib.+\.so$/.test(f)).sort();
    let size = 0;
    for (const f of libs) {
      fs.copyFileSync(path.join(src, f), path.join(dest, f));
      size += fs.statSync(path.join(src, f)).size;
    }
    const ffmpeg = libs.includes('libffmpeg.so') ? 'з ffmpeg' : 'без ffmpeg (scripts/build-ffmpeg-android.sh) — AVI, MKV й обкладинок на телефоні не буде';
    console.log(`Node ${ffmpeg}: jniLibs/${abi}, ${libs.length} файлів (${(size / 1024 / 1024).toFixed(1)} МБ)`);
    any = true;
  }
  if (!any) console.warn('⚠ Немає mobile/node-bin/<abi>/libnode.so — зберіть Node: scripts/build-node-android.sh');
} else {
  console.error('Команди: www | bundle');
  process.exit(1);
}
