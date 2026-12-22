// UI-тести Здибанки у браузері Manul.
//
//   npm run test:e2e                      усі тести
//   npm run test:e2e -- --tags smoke      лише основні сценарії
//   npm run test:e2e -- --html-report     з HTML-звітом у e2e/reports/
//
// Скрипт піднімає окремий сервер на тимчасових демо-даних (ваші дані не чіпаються, Telegram підмінено),
// генерує файли для завантаження й тестовий «диск» з відео й музикою, запускає `manul run tests/` і прибирає за собою.
// Потрібен Manul: pip install manul-browser (або npm install -g manul-browser).
// Інший шлях до manul — змінна MANUL; інший порт — E2E_PORT; не видаляти дані — E2E_KEEP=1.
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { png, wav } from '../server/test/fixtures.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..');
const port = process.env.E2E_PORT || '3199';
const site = `http://127.0.0.1:${port}`;
const empty = `http://127.0.0.1:${Number(port) + 40}`; // порожній пристрій: обліковий запис створюють лише на такому (register.hunt)
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-e2e-'));
const fixtures = path.join(tmp, 'fixtures');
const env = { ...process.env, DATA_DIR: path.join(tmp, 'data'), PORT: port, HOST: '127.0.0.1', WEB_LANG: 'uk', UPDATE_CHECK: '0' }; // мова браузера тут різна, а сценарії шукають українські тексти
const nodeArgs = ['--disable-warning=ExperimentalWarning'];

/* ---------- Файли для завантаження ---------- */

fs.mkdirSync(fixtures, { recursive: true });
fs.writeFileSync(path.join(fixtures, 'sunset.png'), png(1600, 1000, (x, y) => {
  const t = y / 1000;
  const sun = Math.hypot(x - 1100, y - 420) < 120;
  return sun ? [255, 236, 170] : [Math.round(250 - 120 * t), Math.round(150 - 60 * t + ((x * 7) % 13)), Math.round(90 + 110 * t)];
}));
fs.writeFileSync(path.join(fixtures, 'Manul - Тестова мелодія.wav'), wav(8, 440));
// коротке відео для чату: справжнє, якщо є ffmpeg; інакше — заглушка (сервер її прийме, перевіряємо саму відправку)
const clip = path.join(fixtures, 'Manul - Кліп.mp4');
const ff = spawnSync('ffmpeg', ['-v', 'error', '-y', '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=15', '-t', '2', '-pix_fmt', 'yuv420p', clip]);
if (ff.status !== 0 || !fs.existsSync(clip)) fs.writeFileSync(clip, Buffer.from('0000001866747970', 'hex'));

// «диск» сервера для вкладки «Диск»: e2e/server.mjs додає «Фільми», «Ще відео», «Музика» й «Знімки»; «Телефон» Олена додає в тесті
const nas = path.join(tmp, 'nas');
const nasPut = (rel, data) => {
  fs.mkdirSync(path.dirname(path.join(nas, rel)), { recursive: true });
  fs.writeFileSync(path.join(nas, rel), data);
};
nasPut('Фільми/Мультики/Ведмедик.mp4', fs.readFileSync(clip));
nasPut('Фільми/Мультики/Зайчик.mp4', fs.readFileSync(clip));
nasPut('Фільми/Літо в Карпатах.mp4', fs.readFileSync(clip));
nasPut('Ще відео/Свято.mp4', fs.readFileSync(clip));
// next_episode.hunt: друга казка — заглушка, тож сама вона переглянутою не стане
nasPut('Ще відео/Казки/Казка 1.mp4', fs.readFileSync(clip));
nasPut('Ще відео/Казки/Казка 2.mp4', Buffer.from('stub'));
// довга папка (disk_long_list.hunt): картки малюються частинами, коли людина гортає; файли-заглушки — мініатюр не буде
for (let i = 1; i <= 100; i++) nasPut(`Ще відео/Серіал/Серія ${String(i).padStart(3, '0')}.mp4`, Buffer.from('stub'));
nasPut('Музика/Океан Ельзи/01 - Обійми.wav', wav(3, 440));
nasPut('Музика/Океан Ельзи/02 - Без бою.wav', wav(3, 523));
nasPut('Телефон/Сторіз.mp4', fs.readFileSync(clip));
// фото з диска (disk_photos.hunt): три знімки й вкладена папка
const shot = (r, g, b) => png(480, 320, (x, y) => [(r + x) % 256, (g + y) % 256, b]);
nasPut('Знімки/Гори.png', shot(40, 90, 160));
nasPut('Знімки/Захід.png', shot(200, 80, 40));
nasPut('Знімки/Ліс.png', shot(20, 150, 60));
nasPut('Знімки/Карпати/Озеро.png', shot(60, 120, 200));
env.NAS_DIR = nas;

// «Знайти диски в мережі»: справжню мережу тест не перебирає — відповіді сервера підмінено (MOCK у nas_find.hunt).
// Папки на знайденому «NAS» насправді ведуть у теку «Телефон» тестового диска: її справді можна додати.
fs.writeFileSync(path.join(fixtures, 'nas_found.json'), JSON.stringify({
  network: 'lan',
  items: [
    { name: 'Домашній NAS', address: 'nas.local', ip: '192.168.0.20', port: 445, url: 'smb://nas.local' },
    { name: 'DESKTOP-OLENA', address: '192.168.0.31', ip: '192.168.0.31', port: 445, url: 'smb://192.168.0.31' },
  ],
}));
fs.writeFileSync(path.join(fixtures, 'nas_shares.json'), JSON.stringify({
  shares: [
    { name: 'Video', comment: 'Фільми й серіали', url: 'smb://nas.local/Video' },
    { name: 'Music', comment: '', url: 'smb://nas.local/Music' },
  ],
}));
// що в папці на «NAS» (відповідь та сама для будь-якої папки): url — тека «Телефон» тестового диска, її справді можна додати
fs.writeFileSync(path.join(fixtures, 'nas_dirs.json'), JSON.stringify({
  url: path.join(nas, 'Телефон'),
  dirs: [{ name: 'Серіали', url: 'smb://nas.local/Video/Серіали' }, { name: 'Мультики', url: 'smb://nas.local/Video/Мультики' }],
  videos: 1,
  audios: 0,
  photos: 0,
  truncated: false,
}));

// мережевий диск, який під’єднувала система й зараз не під’єднано (nas_direct.hunt): такої папки на тестовому сервері немає,
// тож і список папок, і перехід на пряме підключення підмінено; справжній перехід перевіряє server/test/nas-direct.test.js
fs.writeFileSync(path.join(fixtures, 'direct_list.json'), JSON.stringify({
  items: [
    { id: 901, name: 'Кіно з NAS', kind: 'video', path: '/Volumes/Cloud/Video', created_at: 1, system: true, error: 'Папки не знайдено. Чи підключено диск до цього комп’ютера?' },
    { id: 902, name: 'Пісні з NAS', kind: 'audio', path: '/Volumes/Cloud/MUSIC', created_at: 1, system: true, error: 'Папки не знайдено. Чи підключено диск до цього комп’ютера?', tracks: 3 },
  ],
  music: { tracks: 3, scan: { running: false } },
  suggest: [],
  cache_bytes: 0,
  cache_limit_gb: 5,
}));
fs.writeFileSync(path.join(fixtures, 'direct_found.json'), JSON.stringify({
  disk: 'Cloud', user: '', folders: ['Кіно з NAS', 'Пісні з NAS'], found: [{ name: 'Домашній NAS', url: 'smb://nas.local/Cloud' }],
}));
fs.writeFileSync(path.join(fixtures, 'direct_done.json'), JSON.stringify({ moved: ['Кіно з NAS', 'Пісні з NAS'], left: [] }));

// «Поруч» → «Мої пристрої» (my_devices.hunt): цей ноутбук, старий телефон і дублікат, який нічого не писав з дня приєднання.
// Справжній обмін між пристроями перевіряє server/test/p2p.test.js; тут — сторінка й кнопка «Прибрати»
const day = 86400;
const ago = (days) => Math.floor(Date.now() / 1000) - days * day;
const devKey = (c) => c.repeat(43);
fs.writeFileSync(path.join(fixtures, 'my_devices.json'), JSON.stringify({
  node: '0'.repeat(32), device: 'Ноутбук Олени', discovery: true, addresses: [], peers: [], manual: [], links: [], link: null, can_link: false,
  devices: [
    { dev: devKey('A'), name: 'Ноутбук Олени', since: ago(200), last: ago(0), self: true, near: false, removed: false },
    { dev: devKey('B'), name: 'Телефон Олени', since: ago(120), last: ago(1), self: false, near: true, removed: false },
    { dev: devKey('C'), name: 'Старий телефон', since: ago(400), last: ago(400), self: false, near: false, removed: false },
  ],
  space: { used: 0, limit: 0, files: 0, held: 0, can_edit: true },
}));
fs.writeFileSync(path.join(fixtures, 'ok.json'), JSON.stringify({ ok: true }));
// відповідь GitHub про новіший реліз (updates.hunt)
fs.writeFileSync(path.join(fixtures, 'release.json'), JSON.stringify({
  tag_name: 'v99.1.0', html_url: 'https://github.com/alexbeatnik/Zdybanka/releases/tag/v99.1.0', assets: [],
}));

// Більше треків, ніж рендериться за один раз. Останній можна знайти без прокручування.
const songs = Array.from({ length: 95 }, (_, i) => ({
  id: i + 1, title: 'Мелодія ' + (i + 1), artist: 'Виконавець', duration: 90, added: true, owner_id: 1,
}));
fs.writeFileSync(path.join(fixtures, 'track_list.json'), JSON.stringify({ items: songs, count: songs.length }));

/* ---------- Сервер ---------- */

const seed = spawnSync(process.execPath, [...nodeArgs, 'server/seed.js'], { cwd: root, env, encoding: 'utf8' });
if (seed.status !== 0) {
  console.error(seed.stdout, seed.stderr);
  process.exit(1);
}

// e2e/server.mjs — той самий сервер, але з підміненим Telegram (тести новин без інтернету)
const server = spawn(process.execPath, [...nodeArgs, 'e2e/server.mjs'], { cwd: root, env, stdio: ['ignore', 'ignore', 'inherit'] });
const fresh = spawn(process.execPath, [...nodeArgs, 'server/index.js'], {
  cwd: root, env: { ...env, DATA_DIR: path.join(tmp, 'empty'), PORT: new URL(empty).port, TELEGRAM: '0', P2P_DISCOVERY: '0' }, stdio: ['ignore', 'ignore', 'inherit'],
});
const stop = () => {
  server.kill();
  fresh.kill();
  if (!process.env.E2E_KEEP) fs.rmSync(tmp, { recursive: true, force: true });
  else console.log(`Дані тестового запуску: ${tmp}`);
};

let up = false;
for (let i = 0; i < 100 && !up; i++) {
  try {
    up = (await Promise.all([site, empty].map((s) => fetch(`${s}/api/server-info`)))).every((r) => r.ok);
  } catch {
    await new Promise((r) => setTimeout(r, 100));
  }
}
if (!up) {
  console.error(`Сервер не запустився на ${site}`);
  stop();
  process.exit(1);
}
console.log(`Тестовий сервер: ${site}`);

/* ---------- Manul ---------- */

const manul = process.env.MANUL || 'manul';
const run = spawnSync(manul, ['run', ...process.argv.slice(2), '--var', `site=${site}`, '--var', `empty=${empty}`, '--var', `fixtures=${fixtures}`, '--var', `nas=${nas}`, 'tests/'], { cwd: here, stdio: 'inherit' });
if (run.error) console.error(`Не вдалося запустити Manul (${manul}): ${run.error.message}\nВстановіть: pip install manul-browser`);
stop();
process.exit(run.status ?? 1);
