import http from 'node:http';
import os from 'node:os';
import { config } from './src/config.js';
import { createApp } from './src/app.js';
import { attachRealtime } from './src/realtime.js';
import { q } from './src/db.js';
import { startMediaWorker } from './src/media.js';
import { resumeDiskVideos } from './src/diskvideos.js';
import { startTelegram } from './src/telegram.js';
import { startFamilyReminders } from './src/family-reminders.js';
import { startMusic } from './src/music.js';
import { startPodcasts } from './src/podcasts.js';
import { setSelfUrl } from './src/library.js';
import { startP2P, stopP2P, sayGoodbye } from './src/p2p/net.js';
import { setRestart, RESTART_CODE } from './src/reset.js';
import { tr } from './src/i18n.js';

const app = createApp();
const server = http.createServer(app);
server.requestTimeout = 0; // великі відео на повільному Wi-Fi вантажаться довго
server.headersTimeout = 120000;
const wss = attachRealtime(server);
wss.on('error', () => {}); // ws повторює помилки HTTP-сервера, вони обробляються нижче

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(tr`\n  Порт ${config.port} уже зайнятий: схоже, Здибанка або інша програма вже запущені.`);
    console.error(tr`  Відкрийте http://localhost:${config.port} або запустіть на іншому порту: PORT=3001 npm start\n`);
  } else if (err.code === 'EACCES') {
    console.error(tr`\n  Немає дозволу на порт ${config.port}. Візьміть порт від 1024, наприклад: PORT=3000 npm start\n`);
  } else {
    console.error(err);
  }
  process.exit(1);
});

server.listen(config.port, config.host, () => {
  const users = q.val('SELECT COUNT(*) FROM users WHERE is_bot = 0');
  console.log(tr`\n  ${config.siteName}: сервер запущено.`);
  console.log(tr`  Дані: ${config.dataDir}\n`);
  console.log(tr('  Відкрийте в браузері:'));
  console.log(`    http://localhost:${config.port}`);
  for (const list of Object.values(os.networkInterfaces())) {
    for (const a of list || []) {
      if (a.family === 'IPv4' && !a.internal) console.log(tr`    http://${a.address}:${config.port}   ← для інших пристроїв у мережі`);
    }
  }
  if (!users) console.log(tr('\n  Користувачів ще немає — перший зареєстрований стане власником пристрою (адміністратором).'));
  console.log('');
  // запущено із застосунку для комп’ютера (desktop/): сказати йому, що сервер готовий
  process.parentPort?.postMessage({ type: 'ready', port: server.address().port });
  // ffmpeg читає файли з NAS через сам сервер — за адресою, на якій той слухає
  const { address, port } = server.address();
  const self = ['0.0.0.0', '::', ''].includes(address) ? '127.0.0.1' : address;
  setSelfUrl(`http://${self.includes(':') ? `[${self}]` : self}:${port}`);
  startMediaWorker();
  resumeDiskVideos();
  startTelegram();
  startMusic();
  startPodcasts();
  startFamilyReminders();
  startP2P(server.address().port);
});

const mobile = process.env.HOST_ACTIVITY === '1';
let closing = false;
const shutdown = (code = 0) => {
  if (closing) return;
  closing = true;
  console.log(tr('\nЗупинка…'));
  stopP2P();
  if (mobile) {
    server.close();
    for (const ws of wss.clients) ws.terminate();
    server.closeAllConnections();
    // Порт уже закрито. Повідомити сусідів, не чекаючи недоступних пристроїв.
    setTimeout(() => process.exit(code), 400).unref();
    sayGoodbye().finally(() => process.exit(code));
  } else {
    server.close(() => process.exit(code));
    setTimeout(() => process.exit(code), 2000).unref();
  }
};
process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());
// Android може прибрати процес Activity без onStop. Канал від батьківського процесу тоді закривається.
if (mobile) {
  process.stdin.once('end', () => shutdown());
  process.stdin.resume();
}
setRestart(() => shutdown(RESTART_CODE)); // «Очистити профіль»: застосунок запустить сервер знову
