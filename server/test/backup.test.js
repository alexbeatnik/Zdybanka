import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';

test('копія вузла — шифрування, перевірка, відновлення без перезапису', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zd-copy-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, 'source');
  const backup = path.join(tmp, 'copy');
  const dest = path.join(tmp, 'restored');
  const file = 'uploads/messages/test.txt';
  fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
  fs.writeFileSync(path.join(source, file), 'private photo');
  const db = new DatabaseSync(path.join(source, 'zdybanka.db'));
  db.exec("PRAGMA journal_mode=WAL; CREATE TABLE users(id INTEGER PRIMARY KEY, login TEXT); INSERT INTO users VALUES (1, 'test-user')");
  t.after(() => db.close());
  const run = (mode, target = [], pw = 'test password 000') => spawnSync(process.execPath,
    ['server/backup.js', mode, backup, ...target], { encoding: 'utf8', env: { ...process.env, DATA_DIR: source, ZDYBANKA_PASSWORD_FILE: '', ZDYBANKA_PASSWORD: pw } });
  const created = run('create');
  assert.equal(created.status, 0, created.stderr);
  assert.equal(run('create').status, 1);
  for (const name of fs.readdirSync(backup)) assert.doesNotMatch(fs.readFileSync(path.join(backup, name), 'utf8'), /private photo|test-user|messages/);
  assert.equal(run('verify').status, 0);
  assert.equal(run('verify', [], 'wrong password').status, 1);
  assert.equal(run('restore', [source]).status, 1);
  const restored = run('restore', [dest]);
  assert.equal(restored.status, 0, restored.stderr);
  assert.equal(fs.readFileSync(path.join(dest, file), 'utf8'), 'private photo');
  const copy = new DatabaseSync(path.join(dest, 'zdybanka.db'), { readOnly: true });
  assert.equal(copy.prepare('SELECT login FROM users').get().login, 'test-user');
  copy.close();
  fs.appendFileSync(path.join(backup, '1'), '!');
  assert.equal(run('verify').status, 1);
  assert.equal(run('restore', [dest + '2']).status, 1);
  assert.equal(fs.existsSync(dest + '2'), false);
  if (process.platform !== 'win32') {
    fs.writeFileSync(path.join(source, 'uploads', 'bad:name.txt'), 'x');
    fs.renameSync(backup, backup + '-damaged');
    const invalid = run('create');
    assert.equal(invalid.status, 1);
    assert.match(invalid.stderr, /Некоректний шлях у копії/);
    assert.equal(fs.existsSync(backup), false);
  }
});

test('копія вузла з базою під назвою до перейменування — у копії вона вже під новою', (t) => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zd-copy-old-'));
  t.after(() => fs.rmSync(tmp, { recursive: true, force: true }));
  const source = path.join(tmp, 'source');
  fs.mkdirSync(source);
  const db = new DatabaseSync(path.join(source, 'freetter.db'));
  db.exec("CREATE TABLE users(id INTEGER PRIMARY KEY, login TEXT); INSERT INTO users VALUES (1, 'old-user')");
  db.close();
  const run = (...args) => spawnSync(process.execPath, ['server/backup.js', ...args], { encoding: 'utf8',
    env: { ...process.env, DATA_DIR: source, ZDYBANKA_PASSWORD_FILE: '', ZDYBANKA_PASSWORD: 'test password 000' } });
  const created = run('create', path.join(tmp, 'copy'));
  assert.equal(created.status, 0, created.stderr);
  assert.ok(fs.existsSync(path.join(source, 'freetter.db')), 'саму базу копія не чіпає');
  assert.equal(fs.existsSync(path.join(source, 'zdybanka.db')), false);
  const restored = run('restore', path.join(tmp, 'copy'), path.join(tmp, 'restored'));
  assert.equal(restored.status, 0, restored.stderr);
  const copy = new DatabaseSync(path.join(tmp, 'restored', 'zdybanka.db'), { readOnly: true });
  assert.equal(copy.prepare('SELECT login FROM users').get().login, 'old-user');
  copy.close();
});
