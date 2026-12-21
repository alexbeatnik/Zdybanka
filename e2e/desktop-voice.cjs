// Ізольований профіль Electron. Тест дозволяє запис тільки з тестового джерела Chromium.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const { pathToFileURL } = require('node:url');
const { setTimeout: sleep } = require('node:timers/promises');
const desktop = path.resolve(__dirname, '../desktop');
const fake = 'use-fake-device-for-media-stream';

if (!process.versions.electron) {
  const bin = require('node:module').createRequire(path.join(desktop, 'package.json'))('electron');
  const dir = fs.mkdtempSync(path.join(require('node:os').tmpdir(), 'zdybanka-voice-'));
  try {
    fs.writeFileSync(path.join(dir, 'storage-moved'), '');
    const child = require('node:child_process').spawnSync(bin, ['--' + fake, __filename], {
      env: { ...process.env, ZDYBANKA_USER_DATA: dir, ZDYBANKA_LANG: 'uk', UPDATE_CHECK: '0', P2P_DISCOVERY: '0' }, stdio: 'inherit', timeout: 45000,
    });
    if (child.error) throw child.error;
    process.exitCode = child.status ?? 1;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
  }
} else {
  const { app, dialog } = require('electron');
  assert(app.commandLine.hasSwitch(fake) && process.env.ZDYBANKA_USER_DATA);
  let recorder, allow = true, requests = 0;
  dialog.showMessageBox = async (_, options) => {
    assert.match(options.message, /мікрофона/);
    requests++;
    return { response: allow ? 1 : 0 };
  };

  async function waitFor(check) {
    const end = Date.now() + 8000;
    while (!(await check())) {
      if (Date.now() > end) throw Error('Час очікування вичерпано: ' + check);
      await sleep(80);
    }
  }

  async function test(main) {
    const run = (script) => main.executeJavaScript(script);
    const voice = (script) => recorder.executeJavaScript(script);
    async function start() {
      recorder = null;
      await run(`(async () => {
        const { recordVoice } = await import('./js/components/voice.js');
        window.result = null;
        recordVoice(document.body, ({ file }) => {
          window.result = { type: file.type, size: file.size };
        }).then(() => { window.result ??= 'cancel'; }, (e) => { window.result = e.message; });
      })()`);
    }
    const recording = () => recorder && !recorder.isDestroyed() &&
      voice("document.querySelector('.voice_record')?.dataset.state === 'recording'");
    const result = () => run('window.result');
    await start();
    await waitFor(recording);
    assert(await voice("isSecureContext && !window.zdybankaDesktop"));
    await voice("document.querySelector('.voice_pause').click()");
    assert(await voice("document.querySelector('.voice_record').dataset.state === 'paused'"));
    await voice("document.querySelector('.voice_pause').click()");
    await sleep(700);
    await voice("document.querySelector('.voice_stop').click()");
    await waitFor(() => voice("!!document.querySelector('.voice_record audio')"));
    await voice("document.querySelector('.box_controls .btn:not(.btn_gray)').click()");
    await waitFor(result);
    const file = await result();
    assert.match(file.type, /^audio\//);
    assert(file.size > 100);

    await start();
    await waitFor(recording);
    await run("window.zdybankaDesktop.voice.cancel()");
    await waitFor(result);
    assert.equal(await result(), 'cancel');

    allow = false;
    await start();
    await waitFor(result);
    assert.match(await result(), /мікрофона/);
    assert.equal(requests, 3);
    console.log('✓ Electron — запис, пауза, вкладення, скасування та відмова в доступі');
  }

  app.on('browser-window-created', (_, win) => {
    const wc = win.webContents;
    wc.once('did-finish-load', () => {
      if (wc.getURL().startsWith('file:')) recorder = wc;
      if (wc.getURL().startsWith('zdybanka://app/index.html')) {
        test(wc).then(() => app.exit(0), (e) => { console.error(e); app.exit(1); });
      }
    });
  });
  import(pathToFileURL(path.join(desktop, 'main.mjs')).href);
}
