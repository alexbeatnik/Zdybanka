// Копія вузла. Ні пароль, ні вміст копії не передаються через HTTP.
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from 'node:crypto';
import { DatabaseSync, backup } from 'node:sqlite';
import { pipeline } from 'node:stream/promises';
import { Writable } from 'node:stream';
import { config } from './src/config.js';
import { DB_FILE, OLD_DB_FILE } from './src/dbfile.js';

const { mkdirSync, readFileSync, writeFileSync, mkdtempSync, rmSync, readdirSync, realpathSync } = fs;
const format = 'zdybanka-1';
const dbName = DB_FILE;
const password = process.env.ZDYBANKA_PASSWORD_FILE
  ? readFileSync(process.env.ZDYBANKA_PASSWORD_FILE, 'utf8').trimEnd() : process.env.ZDYBANKA_PASSWORD;
const keyFor = (salt) => scryptSync(password, salt, 32, { N: 65536, maxmem: 128 * 1024 * 1024 });

function cipher(key, label, iv, tag) {
  const c = tag ? createDecipheriv('aes-256-gcm', key, iv, { authTagLength: 16 }) : createCipheriv('aes-256-gcm', key, iv);
  c.setAAD(Buffer.from(format + '/' + label));
  if (tag) c.setAuthTag(tag);
  return c;
}

function checkPath(name) {
  if (/[\\:\0]/.test(name) || name.split('/').some((p) => !p || p === '.' || p === '..')) {
    throw Error('Некоректний шлях у копії');
  }
}

function* uploads(root, dir = 'uploads') {
  if (!fs.existsSync(path.join(root, dir))) return;
  if (!fs.lstatSync(path.join(root, dir)).isDirectory()) throw Error('Неприпустима папка завантажень');
  for (const f of readdirSync(path.join(root, dir), { withFileTypes: true })) {
    const name = dir + '/' + f.name;
    if (f.isDirectory()) yield* uploads(root, name);
    else if (f.isFile() && !name.endsWith('.part')) {
      checkPath(name); // не створюємо копію, яку згодом неможливо буде відновити
      yield name;
    } else if (!f.isFile()) throw Error('Символічні посилання в uploads не підтримуються');
  }
}

function checkDatabase(file) {
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    if (db.prepare('PRAGMA quick_check').get().quick_check !== 'ok') throw Error('Пошкоджена база даних');
    db.prepare('SELECT id FROM users LIMIT 1').get();
  } finally { db.close(); }
}

async function create(folder) {
  const root = realpathSync(config.dataDir);
  // сервер нової версії тут ще не запускали — база під назвою з часів до перейменування; у копії вона вже під новою
  const live = fs.existsSync(path.join(root, dbName)) ? dbName : OLD_DB_FILE;
  const parent = realpathSync(path.dirname(folder));
  if (parent === root || parent.startsWith(root + path.sep)) throw Error('Зберігайте копію поза DATA_DIR');
  const salt = randomBytes(16);
  const key = keyFor(salt);
  const entries = [];
  const temp = mkdtempSync(path.join(os.tmpdir(), 'zdybanka-'));
  try {
    const source = new DatabaseSync(path.join(root, live), { readOnly: true });
    try { await backup(source, path.join(temp, dbName)); } finally { source.close(); }
    checkDatabase(path.join(temp, dbName));
    mkdirSync(folder, { mode: 0o700 });
    try {
      for (const name of [dbName, ...uploads(root)]) {
        const file = path.join(name === dbName ? temp : root, name);
        const id = String(entries.length);
        const iv = randomBytes(12);
        const c = cipher(key, id, iv);
        const before = fs.statSync(file);
        await pipeline(fs.createReadStream(file), c, fs.createWriteStream(path.join(folder, id), { flags: 'wx', mode: 0o600 }));
        const after = fs.statSync(file);
        if (before.size !== after.size || before.mtimeMs !== after.mtimeMs) throw Error('Файл змінився під час копіювання. Повторіть спробу');
        entries.push({ name, iv: iv.toString('hex'), tag: c.getAuthTag().toString('hex') });
      }
      const iv = randomBytes(12);
      const c = cipher(key, 'index', iv);
      const body = Buffer.concat([c.update(JSON.stringify({ format, entries })), c.final()]);
      writeFileSync(path.join(folder, 'index'), Buffer.concat([salt, iv, c.getAuthTag(), body]), { flag: 'wx', mode: 0o600 });
    } catch (e) {
      rmSync(folder, { recursive: true, force: true });
      throw e;
    }
  } finally { rmSync(temp, { recursive: true, force: true }); }
  return entries.length;
}

async function read(folder, dest) {
  const index = readFileSync(path.join(folder, 'index'));
  if (index.length < 45) throw Error('Неповна копія');
  const key = keyFor(index.subarray(0, 16));
  const c = cipher(key, 'index', index.subarray(16, 28), index.subarray(28, 44));
  const info = JSON.parse(Buffer.concat([c.update(index.subarray(44)), c.final()]).toString());
  // копія, зроблена до перейменування, — з базою під старою назвою; сервер перейменує її під час запуску
  const base = info.entries[0]?.name;
  if (info.format !== format || ![dbName, OLD_DB_FILE].includes(base)) throw Error('Невідомий формат копії');
  if (dest) mkdirSync(dest, { mode: 0o700 });
  try {
    for (const [i, { name, iv, tag }] of info.entries.entries()) {
      if (i && !name.startsWith('uploads/')) throw Error('Некоректний шлях у копії');
      checkPath(name);
      const decrypt = cipher(key, String(i), Buffer.from(iv, 'hex'), Buffer.from(tag, 'hex'));
      if (dest) mkdirSync(path.dirname(path.join(dest, name)), { recursive: true, mode: 0o700 });
      const sink = dest ? fs.createWriteStream(path.join(dest, name), { flags: 'wx', mode: 0o600 })
        : new Writable({ write(chunk, enc, done) { done(); } });
      await pipeline(fs.createReadStream(path.join(folder, String(i))), decrypt, sink);
    }
    if (dest) checkDatabase(path.join(dest, base));
  } catch (e) {
    if (dest) rmSync(dest, { recursive: true, force: true });
    throw e;
  }
  return info.entries.length;
}

try {
  const [mode, folder, dest] = process.argv.slice(2);
  if (!folder || !['create', 'verify', 'restore'].includes(mode) || (mode === 'restore') !== !!dest) {
    throw Error('npm run backup -- create|verify|restore <папка копії> [нова папка даних]');
  }
  if (!password || password.length < 12) throw Error('Задайте ZDYBANKA_PASSWORD_FILE або ZDYBANKA_PASSWORD від 12 символів');
  const n = mode === 'create' ? await create(path.resolve(folder)) : await read(path.resolve(folder), dest && path.resolve(dest));
  console.log('Готово. Кількість файлів —', n);
} catch (e) {
  console.error(e.message);
  process.exitCode = 1;
}
