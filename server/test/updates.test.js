// Перевірка нової версії: порівняння номерів, розбір відповіді GitHub і файл для кожної системи.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { fileFor, newer, parseRelease, RELEASES } from '../../web/js/update-check.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const asset = (name, base = `${RELEASES}download/v1.2.0/`) => ({ name, browser_download_url: base + name });
// назви — як їх дає збирання (.github/workflows/build.yml)
const NAMES = ['Zdybanka-1.2.0-arm64.dmg', 'Zdybanka-1.2.0-x64.dmg', 'Zdybanka-Setup-1.2.0.exe', 'Zdybanka-1.2.0-x86_64.AppImage', 'Zdybanka-1.2.0-amd64.deb', 'Zdybanka-1.2.0-android-arm64.apk'];
const release = (extra = {}) => ({ tag_name: 'v1.2.0', html_url: `${RELEASES}tag/v1.2.0`, assets: NAMES.map((n) => asset(n)), ...extra });

test('новіша версія — за числами, а не за абеткою', () => {
  assert.ok(newer('1.10.0', '1.9.3'));
  assert.ok(newer('v2.0.0', '1.99.99'));
  assert.ok(newer('1.0.1', '1.0.0'));
  for (const [a, b] of [['1.0.0', '1.0.0'], ['1.9.9', '1.10.0'], ['сміття', '1.0.0'], ['1.2.0', undefined], ['1.2.0-beta', '1.0.0']]) assert.equal(newer(a, b), false, `${a} і ${b}`);
});

test('кожній системі — свій файл', () => {
  const { files, version, page } = parseRelease(release());
  assert.equal(version, '1.2.0');
  assert.equal(page, `${RELEASES}tag/v1.2.0`);
  const pick = (d) => fileFor(files, d).split('/').at(-1);
  assert.equal(pick({ platform: 'darwin', arch: 'arm64' }), NAMES[0]);
  assert.equal(pick({ platform: 'darwin', arch: 'x64' }), NAMES[1]);
  assert.equal(pick({ platform: 'win32', arch: 'x64' }), NAMES[2]);
  assert.equal(pick({ platform: 'linux', arch: 'x64', pkg: 'AppImage' }), NAMES[3]);
  assert.equal(pick({ platform: 'linux', arch: 'x64', pkg: '' }), NAMES[4]);
  assert.equal(pick({ platform: 'android', arch: 'arm64' }), NAMES[5]);
  // для такого файла немає — покажемо сторінку релізу
  assert.equal(pick({ platform: 'linux', arch: 'arm64', pkg: '' }), '');
  assert.equal(pick({ platform: 'web' }), '');
});

test('чужих адрес, чернеток і пробних версій не пропонуємо', () => {
  const evil = parseRelease(release({ html_url: 'javascript:alert(1)', assets: [asset(NAMES[2], 'https://github.com/alexbeatnik/Zdybanka.evil/releases/')] }));
  assert.equal(evil.page, RELEASES);
  assert.deepEqual(evil.files, []);
  assert.equal(parseRelease(release({ prerelease: true })), null);
  assert.equal(parseRelease(release({ draft: true })), null);
  assert.equal(parseRelease({ message: 'Not Found' }), null);
});

test('версія в усіх частинах одна: інакше застосунок вічно пропонував би оновлення', () => {
  const v = (dir, file = 'package.json') => JSON.parse(fs.readFileSync(path.join(root, dir, file), 'utf8')).version;
  for (const dir of ['desktop', 'mobile']) assert.equal(v(dir), v('.'), dir);
  for (const dir of ['.', 'desktop', 'mobile']) assert.equal(v(dir, 'package-lock.json'), v('.'), `${dir}/package-lock.json`);
});
