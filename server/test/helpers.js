// Спільне для тестів API. Кожен файл тестів — окремий процес (node --test), тож і окремий сервер
// на власних тимчасових даних: тести не заважають один одному й не чіпають справжню базу.
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';

/**
 * Підняти сервер у цьому процесі. Модулі сервера читають налаштування під час імпорту,
 * тому змінні середовища задаються до першого import з ../src.
 */
export async function startServer(env = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-test-'));
  Object.assign(process.env, { DATA_DIR: dataDir, TELEGRAM: '0', MEDIA_COMPRESS: '0', REGISTRATION: 'open', ...env });
  const { createApp } = await import('../src/app.js');
  const { attachRealtime } = await import('../src/realtime.js');
  const { db } = await import('../src/db.js');
  const server = http.createServer(createApp());
  // типові 5 с простою: поки тест синхронно запускає ffmpeg, сервер закрив би з’єднання, яке fetch саме бере знову
  server.keepAliveTimeout = 60000;
  const wss = attachRealtime(server);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const base = `http://127.0.0.1:${server.address().port}`;
  (await import('../src/library.js')).setSelfUrl(base);
  return {
    base,
    dataDir,
    anon: client(base),
    /**
     * Клієнт від імені нової людини. Перша реєструється, як і в житті. Один пристрій — одна людина, тож решта — це старий
     * сервер, де облікових записів уже було кілька: такі з’являються просто в базі.
     */
    async register(login, first = login, last = '', extra = {}) {
      const { q } = await import('../src/db.js');
      if (q.val('SELECT COUNT(*) FROM users WHERE is_bot = 0 AND is_remote = 0')) {
        const { hashPassword, createToken } = await import('../src/auth.js');
        const { p2pIdOf } = await import('../src/p2p/store.js');
        const t = Math.floor(Date.now() / 1000);
        const { id } = q.run('INSERT INTO users(login, password_hash, first_name, last_name, sex, created_at, last_seen) VALUES (?, ?, ?, ?, ?, ?, ?)',
          login, hashPassword('secret123'), first, last, extra.sex || 0, t, t);
        await p2pIdOf(id);
        const token = createToken(id);
        return Object.assign(client(base, token), { user: (await client(base, token).get('/me')).body.user, token });
      }
      const r = await client(base).post('/auth/register', { login, password: 'secret123', first_name: first, last_name: last, ...extra });
      if (r.status !== 201) throw new Error(`register ${login}: ${r.status} ${JSON.stringify(r.body)}`);
      return Object.assign(client(base, r.body.token), { user: r.body.user, token: r.body.token });
    },
    async login(login, password = 'secret123') {
      const r = await client(base).post('/auth/login', { login, password });
      if (r.status !== 200) throw new Error(`login ${login}: ${r.status} ${JSON.stringify(r.body)}`);
      return Object.assign(client(base, r.body.token), { user: r.body.user, token: r.body.token });
    },
    /** Файл з теки uploads за адресою /media/… з відповіді API. */
    mediaPath: (url) => path.join(dataDir, 'uploads', url.replace(/^\/media\//, '')),
    /** Дочекатися, поки черга стиснення спорожніє. */
    async idle() {
      const { queueLength } = await import('../src/media.js');
      await waitFor(() => queueLength() === 0, { timeout: 60000 });
      const { libraryIdle } = await import('../src/library.js');
      await libraryIdle();
      const { musicIdle } = await import('../src/music.js');
      await musicIdle();
    },
    async close() {
      await this.idle();
      // Обробники закриття WebSocket записують час останньої активності у ще відкриту базу.
      for (const ws of wss.clients) ws.terminate();
      await new Promise((resolve) => wss.close(resolve));
      server.closeAllConnections();
      await new Promise((resolve) => server.close(resolve));
      db.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    },
  };
}

/** Простий клієнт API: повертає { status, body }. FormData відправляється як multipart. */
export function client(base, token) {
  async function call(method, url, body) {
    const headers = {};
    if (token) headers.authorization = `Bearer ${token}`;
    let payload;
    if (body instanceof FormData) payload = body;
    else if (body !== undefined) {
      headers['content-type'] = 'application/json';
      payload = JSON.stringify(body);
    }
    const res = await fetch(`${base}/api${url}`, { method, headers, body: payload });
    const text = await res.text();
    let data = text;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {}
    return { status: res.status, body: data };
  }
  return {
    get: (url, query) => call('GET', query ? `${url}?${new URLSearchParams(query)}` : url),
    post: (url, body) => call('POST', url, body),
    put: (url, body) => call('PUT', url, body),
    patch: (url, body) => call('PATCH', url, body),
    del: (url, body) => call('DELETE', url, body),
  };
}

/** multipart-форма: { text: 'x', photo: file('a.png', buf, 'image/png') } */
export function form(fields) {
  const f = new FormData();
  for (const [k, v] of Object.entries(fields)) {
    if (v === undefined || v === null) continue;
    if (v instanceof File) f.append(k, v);
    else f.append(k, String(v));
  }
  return f;
}

export const file = (name, data, type) => new File([data], name, { type });

/**
 * Ще одна людина на вже зайнятому пристрої (старий сервер, де облікових записів було кілька), коли сервер — окремий
 * процес: дописуємо її в базу з паролем власника.
 */
export function addAccount(dataDir, login, first, last = '') {
  const d = new DatabaseSync(path.join(dataDir, 'zdybanka.db'));
  try {
    d.exec('PRAGMA busy_timeout = 5000');
    const t = Math.floor(Date.now() / 1000);
    d.prepare(`INSERT INTO users(login, password_hash, first_name, last_name, created_at, last_seen)
      SELECT ?, password_hash, ?, ?, ?, ? FROM users WHERE is_owner = 1`).run(login, first, last, t, t);
  } finally {
    d.close();
  }
}

/** Файл зник з диска (сервер видаляє файли асинхронно, вже після відповіді). */
export const gone = (file) => waitFor(() => !fs.existsSync(file), { timeout: 3000, step: 20 }).then(() => true, () => false);

/** Дочекатися умови (фонові задачі: стиснення, імпорт). */
export async function waitFor(fn, { timeout = 15000, step = 100 } = {}) {
  const end = Date.now() + timeout;
  for (;;) {
    const v = await fn();
    if (v) return v;
    if (Date.now() > end) throw new Error('waitFor: час вичерпано');
    await new Promise((r) => setTimeout(r, step));
  }
}
