/**
 * Здибанка для комп’ютера: вікно з тим самим веб-клієнтом, що й у браузері, збереження офлайн
 * і сам сервер — свій вузол Здибанки.
 *
 * Застосунок сам запускає сервер у фоновому процесі (див. server-host.mjs), як і застосунок на телефоні.
 * У налаштуваннях можна натомість підключитися до сервера в мережі (на іншому комп’ютері, Raspberry Pi, NAS… —
 * тоді застосунок лише клієнт).
 *
 * Клієнт віддається через власну схему zdybanka://app/ (а не file://), тож у нього стала адреса:
 * localStorage не губиться, а збережені файли відкриваються з тієї ж адреси — zdybanka://app/offline/<файл>,
 * з перемотуванням. Під час розробки клієнт і сервер беруться прямо з ../web і ../server,
 * у зібраному застосунку — з bundle/ (див. scripts/bundle.mjs).
 *
 * Змінні оточення (для тестів і розробки):
 *   ZDYBANKA_USER_DATA — інша тека для даних застосунку (збережене, налаштування вікна, localStorage);
 *   запуск з --remote-debugging-port=9333 дає змогу керувати вікном через CDP (UI-тести Manul).
 */
import { app, BrowserWindow, Menu, dialog, ipcMain, nativeTheme, protocol, screen, session, shell } from 'electron';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { OfflineStore, serveFile } from './offline-store.js';
import { ServerHost } from './server-host.mjs';
import { initLang, lang, setLang, tr } from './i18n.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const SCHEME = 'zdybanka';
const ORIGIN = `${SCHEME}://app`;
// Версія до перейменування застосунку мала іншу схему й теку даних: лише щоб забрати звідти своє
// (moveOldData, moveStorage)
const OLD_SCHEME = 'freetter';
const OLD_DATA = 'freetter-desktop';
const ROOT = app.isPackaged ? path.join(here, 'bundle') : path.resolve(here, '..');
const WEB = path.join(ROOT, 'web');
const RECORDER_URL = `${pathToFileURL(path.join(WEB, 'voice.html')).href}?lang=`; // далі — мова: у цього вікна свій localStorage
// config.js вікна: адресу сервера людина вводить сама, мова — як у меню застосунку; решта — щоб запропонувати
// правильний файл нової версії (web/js/update-check.js)
const configJs = () => `window.ZDYBANKA_CONFIG = ${JSON.stringify({
  apiBase: '', app: true, desktop: true, lang,
  version: app.getVersion(),
  arch: app.runningUnderARM64Translation ? 'arm64' : process.arch,
  pkg: process.env.APPIMAGE ? 'AppImage' : '',
  updates: process.env.UPDATE_CHECK !== '0',
})};\n`;
const TYPES = {
  html: 'text/html; charset=utf-8', js: 'text/javascript; charset=utf-8', mjs: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8',
  json: 'application/json', webmanifest: 'application/manifest+json', svg: 'image/svg+xml', png: 'image/png', jpg: 'image/jpeg',
  webp: 'image/webp', gif: 'image/gif', ico: 'image/x-icon', woff2: 'font/woff2', txt: 'text/plain; charset=utf-8',
};

/**
 * Тека даних версії до перейменування — перенести на нове місце, якщо там ще нічого немає. Поки стара версія
 * запущена (її SingletonLock — «комп’ютер-pid» живого процесу), не чіпаємо й працюємо зі старою текою.
 * Повертає теку, з якою працювати.
 */
function moveOldData(to) {
  const from = path.join(app.getPath('appData'), OLD_DATA);
  if (fs.existsSync(to) || !fs.existsSync(from)) return to;
  try {
    const pid = Number(fs.readlinkSync(path.join(from, 'SingletonLock')).split('-').pop());
    if (pid && pid !== process.pid) {
      process.kill(pid, 0);
      return from; // жива — це стара версія, вона ще працює
    }
  } catch (e) {
    if (e.code === 'EPERM') return from; // процес є, але чужий: теж не чіпаємо
  }
  try {
    fs.renameSync(from, to);
    return to;
  } catch (e) {
    console.error(tr('Не вдалося перенести дані попередньої версії:'), e.message);
    return from;
  }
}

app.setPath('userData', process.env.ZDYBANKA_USER_DATA
  ? path.resolve(process.env.ZDYBANKA_USER_DATA)
  : moveOldData(path.join(app.getPath('appData'), 'zdybanka-desktop')));

// Схема не «secure»: інакше Chromium блокував би звернення до сервера в домашній мережі по http (як і сайт у браузері).
// Стара схема — з тими самими правами, що й мала: лише прочитати її localStorage (moveStorage).
const CONFIG_FILE = path.join(app.getPath('userData'), 'desktop.json');

const PRIVILEGES = { standard: true, supportFetchAPI: true, corsEnabled: true, stream: true, codeCache: true };
protocol.registerSchemesAsPrivileged([{ scheme: SCHEME, privileges: PRIVILEGES }, { scheme: OLD_SCHEME, privileges: PRIVILEGES }]);

let win = null;
let recorderWindow = null;
let opened = false; // головне вікно вже було
let store = null;
let host = null;

const notFound = () => new Response(tr('Не знайдено'), { status: 404, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
const blank = () => new Response('<!doctype html><meta charset="utf-8">', { headers: { 'Content-Type': 'text/html; charset=utf-8' } });

/**
 * localStorage (вхід, тема, налаштування) прив’язаний до адреси, а версія до перейменування мала іншу схему:
 * один раз переносимо його на нову адресу — у прихованому вікні, ще до головного. Ключі, що вже є на новій, лишаються.
 */
async function moveStorage() {
  const done = path.join(app.getPath('userData'), 'storage-moved');
  if (fs.existsSync(done)) return;
  const w = new BrowserWindow({ show: false, webPreferences: { sandbox: true, contextIsolation: true } });
  try {
    await w.loadURL(`${OLD_SCHEME}://app/blank`);
    const old = await w.webContents.executeJavaScript('JSON.stringify(Object.entries(localStorage))');
    if (old !== '[]') {
      await w.loadURL(`${ORIGIN}/blank`);
      await w.webContents.executeJavaScript(`for (const [k, v] of ${old}) if (localStorage.getItem(k) === null) localStorage.setItem(k, v); true`);
    }
    fs.writeFileSync(done, '');
  } catch (e) {
    console.error(tr('Не вдалося перенести налаштування попередньої версії:'), e.message);
  } finally {
    w.destroy();
  }
}

async function handleRequest(request) {
  const url = new URL(request.url);
  if (url.host !== 'app') return notFound();
  let p;
  try {
    p = decodeURIComponent(url.pathname);
  } catch {
    return notFound();
  }
  if (p.startsWith('/offline/')) {
    const file = store.fileFor(p.slice('/offline/'.length));
    return file ? serveFile(file, request) : notFound();
  }
  if (p === '/blank') return blank();
  if (p === '/' || p === '') p = '/index.html';
  if (p === '/config.js') return new Response(configJs(), { headers: { 'Content-Type': TYPES.js, 'Cache-Control': 'no-store' } });
  const full = path.join(WEB, p);
  if (!full.startsWith(WEB + path.sep)) return notFound();
  try {
    const data = await fs.promises.readFile(full);
    const ext = path.extname(full).slice(1).toLowerCase();
    return new Response(data, { headers: { 'Content-Type': TYPES[ext] || 'application/octet-stream', 'Cache-Control': 'no-cache' } });
  } catch {
    return notFound();
  }
}

/* ---------- Вікно ---------- */

const boundsFile = () => path.join(app.getPath('userData'), 'window.json');

function savedBounds() {
  try {
    const b = JSON.parse(fs.readFileSync(boundsFile(), 'utf8'));
    // вікно мало б опинитися на від’єднаному моніторі — відкриваємо як уперше
    const visible = screen.getAllDisplays().some(({ workArea: a }) => b.x < a.x + a.width - 80 && b.x + b.width > a.x + 80 && b.y >= a.y - 10 && b.y < a.y + a.height - 80);
    return visible ? b : { width: b.width, height: b.height, maximized: b.maximized };
  } catch {
    return { width: 1200, height: 820 };
  }
}

function rememberBounds() {
  if (!win || win.isDestroyed()) return;
  try {
    fs.writeFileSync(boundsFile(), JSON.stringify({ ...win.getNormalBounds(), maximized: win.isMaximized() }));
  } catch {}
}

const isOurs = (u) => String(u).startsWith(`${ORIGIN}/`);
const openOutside = (u) => {
  if (/^https?:\/\//i.test(u)) shell.openExternal(u);
};

/* ---------- Значок: світлий чи темний, як тема системи ---------- */

// Іконка в самому застосунку (icon.icns, icon.png) світла; поки він працює, значок у Dock (macOS) і на панелі
// завдань (Windows, Linux) він міняє сам — за темою системи (картинки — scripts/icons.mjs).
const iconFile = (name) => {
  const f = path.join(here, 'build', `${name}.png`);
  return fs.existsSync(f) ? f : undefined;
};
const windowIcon = () => iconFile(nativeTheme.shouldUseDarkColors ? 'icon-dark' : 'icon') || iconFile('icon');
let dockDark = false; // у Dock поки іконка з застосунку (світла)
function applyIcon() {
  const dark = nativeTheme.shouldUseDarkColors;
  if (process.platform === 'darwin') {
    if (dark === dockDark) return;
    const f = iconFile(dark ? 'dock-dark' : 'dock');
    if (f) app.dock?.setIcon(f);
    dockDark = dark;
  } else {
    const f = windowIcon();
    if (f && win) win.setIcon(f);
  }
}

function createWindow() {
  const b = savedBounds();
  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width || 1200,
    height: b.height || 820,
    minWidth: 360,
    minHeight: 480,
    title: tr('Здибанка'),
    show: false,
    autoHideMenuBar: true,
    backgroundColor: nativeTheme.shouldUseDarkColors ? '#142221' : '#fdf4df',
    icon: windowIcon(),
    webPreferences: {
      preload: path.join(here, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      spellcheck: true,
    },
  });
  if (b.maximized) win.maximize();
  win.once('ready-to-show', () => win.show());
  win.on('close', rememberBounds);
  win.on('closed', () => {
    win = null;
  });

  const wc = win.webContents;
  wc.on('did-start-navigation', ({ isMainFrame, isSameDocument }) => {
    if (isMainFrame && !isSameDocument) recorderWindow?.destroy();
  });
  wc.on('render-process-gone', () => recorderWindow?.destroy());
  // посилання назовні (новини, «завантажити файл») — у звичайному браузері; нових вікон застосунок не відкриває
  wc.setWindowOpenHandler(({ url }) => {
    openOutside(url);
    return { action: 'deny' };
  });
  wc.on('will-navigate', (e, url) => {
    if (isOurs(url)) return;
    e.preventDefault();
    openOutside(url);
  });
  // кнопки «назад / вперед» на мишці (Windows, Linux)
  win.on('app-command', (_e, cmd) => {
    if (cmd === 'browser-backward' && wc.navigationHistory.canGoBack()) wc.navigationHistory.goBack();
    if (cmd === 'browser-forward' && wc.navigationHistory.canGoForward()) wc.navigationHistory.goForward();
  });
  wc.on('context-menu', (_e, p) => contextMenu(p));
  win.loadURL(`${ORIGIN}/index.html`);
}

/** Контекстне меню: копіювати, вставити, підказки правопису, посилання. */
function contextMenu(p) {
  const items = [];
  if (p.misspelledWord) {
    for (const s of p.dictionarySuggestions.slice(0, 5)) items.push({ label: s, click: () => win.webContents.replaceMisspelling(s) });
    if (items.length) items.push({ type: 'separator' });
  }
  if (p.linkURL && /^https?:/i.test(p.linkURL)) {
    items.push({ label: tr('Відкрити в браузері'), click: () => shell.openExternal(p.linkURL) });
    items.push({ label: tr('Копіювати посилання'), role: 'copyLink' });
    items.push({ type: 'separator' });
  }
  if (p.isEditable) {
    items.push(
      { label: tr('Вирізати'), role: 'cut', enabled: p.editFlags.canCut },
      { label: tr('Копіювати'), role: 'copy', enabled: p.editFlags.canCopy },
      { label: tr('Вставити'), role: 'paste', enabled: p.editFlags.canPaste },
      { type: 'separator' },
      { label: tr('Виділити все'), role: 'selectAll' },
    );
  } else if (p.selectionText.trim()) items.push({ label: tr('Копіювати'), role: 'copy' });
  if (p.mediaType === 'image' && p.srcURL) items.push({ label: tr('Копіювати зображення'), click: () => win.webContents.copyImageAt(p.x, p.y) });
  while (items.at(-1)?.type === 'separator') items.pop();
  if (items.length) Menu.buildFromTemplate(items).popup({ window: win });
}

function buildMenu() {
  app.setAboutPanelOptions({ applicationName: tr('Здибанка'), applicationVersion: app.getVersion(), copyright: '© 2026 Oleksii Poliakov\nApache 2.0', website: 'https://github.com/alexbeatnik/Zdybanka' });
  const mac = process.platform === 'darwin';
  const back = () => win?.webContents.navigationHistory.canGoBack() && win.webContents.navigationHistory.goBack();
  const forward = () => win?.webContents.navigationHistory.canGoForward() && win.webContents.navigationHistory.goForward();
  const template = [
    ...(mac ? [{
      label: tr('Здибанка'),
      submenu: [
        { label: tr('Про Здибанку'), role: 'about' },
        { type: 'separator' },
        { label: tr('Сховати Здибанку'), role: 'hide' },
        { label: tr('Сховати інші'), role: 'hideOthers' },
        { label: tr('Показати всі'), role: 'unhide' },
        { type: 'separator' },
        { label: tr('Вийти зі Здибанки'), role: 'quit' },
      ],
    }] : [{ label: tr('Файл'), submenu: [{ label: tr('Вийти'), role: 'quit' }] }]),
    {
      label: tr('Правка'),
      submenu: [
        { label: tr('Скасувати'), role: 'undo' },
        { label: tr('Повторити'), role: 'redo' },
        { type: 'separator' },
        { label: tr('Вирізати'), role: 'cut' },
        { label: tr('Копіювати'), role: 'copy' },
        { label: tr('Вставити'), role: 'paste' },
        { label: tr('Виділити все'), role: 'selectAll' },
      ],
    },
    {
      label: tr('Вигляд'),
      submenu: [
        { label: tr('Назад'), accelerator: mac ? 'Cmd+[' : 'Alt+Left', click: back },
        { label: tr('Вперед'), accelerator: mac ? 'Cmd+]' : 'Alt+Right', click: forward },
        { label: tr('Збережене'), accelerator: 'CmdOrCtrl+Shift+S', click: () => win?.webContents.executeJavaScript("location.hash = '#/offline'") },
        { type: 'separator' },
        { label: tr('Оновити'), role: 'reload' },
        { label: tr('Інструменти розробника'), role: 'toggleDevTools' },
        { type: 'separator' },
        { label: tr('Звичайний розмір'), role: 'resetZoom' },
        { label: tr('Збільшити'), role: 'zoomIn' },
        { label: tr('Зменшити'), role: 'zoomOut' },
        { type: 'separator' },
        { label: tr('На весь екран'), role: 'togglefullscreen' },
      ],
    },
    {
      label: tr('Вікно'),
      submenu: [
        { label: tr('Згорнути'), role: 'minimize' },
        { label: tr('Закрити'), role: 'close' },
        ...(mac ? [{ type: 'separator' }, { label: tr('Усі вікна наперед'), role: 'front' }] : []),
      ],
    },
  ];
  Menu.setApplicationMenu(Menu.buildFromTemplate(template));
}

/* ---------- Збережене: міст для вікна ---------- */

function send(channel, data) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, data);
}

// Основне вікно працює з HTTP-серверами в домашній мережі. Для getUserMedia
// використовуємо окрему локальну сторінку без доступу до мережі та основного мосту.
function openRecorder(dark) {
  if (recorderWindow) return null;
  const child = new BrowserWindow({
    parent: win, modal: true, show: false, width: 460, height: 424, useContentSize: true, resizable: false,
    autoHideMenuBar: true, title: tr('Голосове повідомлення'),
    webPreferences: {
      preload: path.join(here, 'voice-preload.cjs'), partition: 'voice',
      sandbox: true, contextIsolation: true, nodeIntegration: false,
    },
  });
  recorderWindow = child;
  const wc = child.webContents;
  wc.setWindowOpenHandler(() => ({ action: 'deny' }));
  wc.on('will-navigate', (event) => event.preventDefault());
  child.once('ready-to-show', () => child.show());
  return new Promise((resolve) => {
    let result = null;
    function finish(value) {
      if (child.isDestroyed()) return;
      result = value;
      child.destroy();
    }
    wc.ipc.on('voice:finish', (event, value) => {
      if (event.senderFrame !== wc.mainFrame || !wc.getURL().startsWith(RECORDER_URL)) return;
      finish(value);
    });
    child.once('closed', () => {
      recorderWindow = null;
      resolve(result);
    });
    wc.once('render-process-gone', () => finish({ error: tr('Запис перервано') }));
    child.loadURL(RECORDER_URL + lang).then(() => {
      if (!wc.isDestroyed()) wc.send('voice:begin', !!dark);
    }, () => finish({ error: tr('Не вдалося відкрити вікно запису') }));
  });
}

function bindIpc() {
  const mainFrame = (e) => win && e.sender === win.webContents && e.senderFrame === e.sender.mainFrame && isOurs(e.senderFrame.url);
  ipcMain.handle('voice:start', (e, dark) => mainFrame(e) ? openRecorder(dark) : null);
  ipcMain.on('voice:cancel', (e) => { if (mainFrame(e)) recorderWindow?.destroy(); });
  // відповідаємо лише нашій сторінці
  const handle = (channel, fn) => ipcMain.handle(channel, (e, ...args) => {
    if (!isOurs(e.senderFrame?.url)) throw new Error(tr('Заборонено'));
    return fn(...args);
  });
  handle('offline:list', () => store.list());
  handle('offline:download', async (job) => {
    try {
      return { ok: true, item: await store.download(job || {}) };
    } catch (e) {
      return { ok: false, error: e.message, cancelled: !!e.cancelled };
    }
  });
  handle('offline:cancel', (key) => store.cancel(String(key)));
  handle('offline:remove', (key) => store.remove(String(key)));
  handle('offline:clear', () => store.clear());
  handle('offline:settings', (s) => (s ? store.setSettings(s) : { settings: store.list().settings }));
  handle('offline:open-folder', () => shell.openPath(store.files));

  /** Мову вибрано у вікні: меню — одразу, сервер на цьому комп’ютері — з наступного запуску. */
  handle('lang:set', (l) => {
    if (setLang(CONFIG_FILE, String(l))) buildMenu();
  });

  handle('server:status', () => host.status());
  handle('server:configure', (c) => host.configure(c || {}));
  handle('server:start', () => host.start());
  handle('server:restart', () => host.restart());
  handle('server:stop', () => host.stop().then(() => host.status()));
  /** Дочекатися, поки сервер, який запускається разом із застосунком, буде готовий. */
  handle('server:ready', () => host.starting || host.status());
  handle('server:log', () => host.log.join('\n'));
  handle('server:open-data', () => shell.openPath(host.dataDir));
  handle('server:pick-dir', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: tr('Тека з даними сервера'),
      buttonLabel: tr('Вибрати'),
      defaultPath: host.dataDir,
      properties: ['openDirectory', 'createDirectory'],
    });
    return r.canceled ? '' : r.filePaths[0];
  });
  ipcMain.on('offline:touch', (e, key) => {
    if (isOurs(e.senderFrame?.url)) store.touch(String(key));
  });
}

/* ---------- Запуск ---------- */

if (!app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (!win) return;
    if (win.isMinimized()) win.restore();
    win.focus();
  });

  app.whenReady().then(async () => {
    initLang(CONFIG_FILE, app.getPreferredSystemLanguages()[0] || app.getLocale());
    store = new OfflineStore(path.join(app.getPath('userData'), 'offline'), {
      onChange: (list) => send('offline:changed', list),
      onProgress: (p) => send('offline:progress', p),
    });
    host = new ServerHost({
      entry: path.join(ROOT, 'server', 'index.js'),
      webDir: WEB,
      configFile: CONFIG_FILE,
      dataDir: path.join(app.getPath('userData'), 'server'),
      onChange: (st) => send('server:changed', st),
    });
    // сервер на цьому комп’ютері запускається одразу, поки відкривається вікно
    if (host.config.mode === 'local') host.start();
    protocol.handle(SCHEME, handleRequest);
    protocol.handle(OLD_SCHEME, blank);
    session.defaultSession.setPermissionRequestHandler((_wc, perm, cb) => {
      cb(['notifications', 'fullscreen', 'clipboard-sanitized-write'].includes(perm));
    });
    session.fromPartition('voice').setPermissionRequestHandler((wc, perm, cb, details) => {
      if (perm !== 'media' || !recorderWindow || wc !== recorderWindow.webContents || !details.isMainFrame || !wc.getURL().startsWith(RECORDER_URL)
        || details.mediaTypes?.length !== 1 || details.mediaTypes[0] !== 'audio') return cb(false);
      dialog.showMessageBox(recorderWindow, {
        type: 'question', message: tr('Дозволити запис голосового повідомлення з мікрофона?'),
        buttons: [tr('Скасувати'), tr('Дозволити')], defaultId: 1, cancelId: 0,
      }).then(({ response }) => cb(response === 1 && !wc.isDestroyed() && wc.getURL().startsWith(RECORDER_URL)), () => cb(false));
    });
    try {
      if (process.platform !== 'darwin') session.defaultSession.setSpellCheckerLanguages(['uk', 'en-US']);
    } catch {}
    bindIpc();
    buildMenu();
    applyIcon();
    nativeTheme.on('updated', applyIcon);
    await moveStorage();
    createWindow();
    opened = true;
    app.on('activate', () => {
      if (!win) createWindow();
    });
  });

  // до головного вікна закривається лише приховане з moveStorage — це ще не вихід, інакше перший запуск на Windows і Linux
  // скінчився б, нічого не показавши
  app.on('window-all-closed', () => {
    if (process.platform !== 'darwin' && opened) app.quit();
  });

  // перед виходом — дати серверу спокійно закрити базу
  let quitting = false;
  app.on('before-quit', (e) => {
    if (quitting || !host?.child) return;
    e.preventDefault();
    quitting = true;
    host.stop().finally(() => app.quit());
  });
}
