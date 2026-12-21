// Захист, який легко ненароком зняти: чужі сайти, вставлений код на сторінці, права на базу.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startServer } from './helpers.js';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'web');
let s;
before(async () => { s = await startServer({ REGISTRATION: 'closed' }); });
after(() => s.close());

/** Запит з довільними Host і Origin: fetch їх підмінити не дає. */
const ask = (headers, method = 'GET', url = '/api/server-info', body = '') => new Promise((resolve, reject) => {
  const req = http.request(s.base + url, { method, headers: { 'Content-Type': 'application/json', ...headers } }, (res) => {
    let text = '';
    res.on('data', (c) => { text += c; }).on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: JSON.parse(text) }));
  });
  req.on('error', reject).end(body);
});
const owner = JSON.stringify({ login: 'owner', password: 'secret123', first_name: 'О' });

test('перший акаунт на порожньому пристрої створює лише сам застосунок, а не сайт, відкритий у браузері поруч', async () => {
  for (const headers of [{ Origin: 'https://evil.example' }, { Origin: 'null' }, { Host: 'evil.example:3000' }, { 'X-Forwarded-For': '192.168.0.7' }]) {
    assert.equal((await ask(headers)).body.registration_open, false, JSON.stringify(headers));
    assert.equal((await ask(headers, 'POST', '/api/auth/register', owner)).status, 403, JSON.stringify(headers));
  }
  for (const headers of [{}, { Origin: 'zdybanka://app' }, { Origin: s.base }, { Origin: 'http://localhost' }]) {
    assert.equal((await ask(headers)).body.registration_open, true, JSON.stringify(headers));
  }
  assert.equal((await ask({ Origin: 'zdybanka://app' }, 'POST', '/api/auth/register', owner)).status, 201);
});

test('десять невдалих спроб — і пароль більше не підбирають', async () => {
  const login = (password) => ask({}, 'POST', '/api/auth/login', JSON.stringify({ login: 'owner', password }));
  for (let i = 0; i < 10; i++) assert.equal((await login(`wrong${i}`)).status, 401);
  assert.equal((await login('secret123')).status, 429);
});

test('базу читає лише той, хто запустив сервер', { skip: process.platform === 'win32' }, () => {
  for (const f of fs.readdirSync(s.dataDir).filter((n) => /\.db/.test(n))) {
    assert.equal(fs.statSync(path.join(s.dataDir, f)).mode & 0o077, 0, f);
  }
});

test('на сторінках немає вставленого коду, і політика його забороняє', async () => {
  for (const page of ['index.html', 'voice.html']) {
    const html = fs.readFileSync(path.join(web, page), 'utf8');
    assert.match(html, /Content-Security-Policy" content="default-src 'none'; script-src 'self';/, page);
    assert.doesNotMatch(html, /<script(?![^>]*\bsrc=)/, page);
    assert.doesNotMatch(html, /\son\w+=/, page);
  }
  assert.equal((await ask({})).headers['x-frame-options'], 'SAMEORIGIN');
});
