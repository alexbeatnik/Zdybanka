import test from 'node:test';
import assert from 'node:assert/strict';
import { toolPath } from '../tool-path.mjs';

const SYSTEM = '/usr/bin:/bin:/usr/sbin:/sbin'; // такий PATH macOS дає застосунку, відкритому з Finder

test('на macOS сервер бачить ffmpeg з Homebrew і тоді, коли застосунок відкрито з Finder', () => {
  const only = (dirs) => (dir) => dirs.includes(dir);
  assert.equal(toolPath(SYSTEM, 'darwin', only(['/opt/homebrew/bin'])), `${SYSTEM}:/opt/homebrew/bin`);
  assert.equal(toolPath(SYSTEM, 'darwin', only(['/usr/local/bin', '/opt/local/bin'])), `${SYSTEM}:/usr/local/bin:/opt/local/bin`);
  // уже є (запущено з термінала) — не дублюємо; теки, якої немає, не додаємо
  assert.equal(toolPath(`/opt/homebrew/bin:${SYSTEM}`, 'darwin', only(['/opt/homebrew/bin'])), `/opt/homebrew/bin:${SYSTEM}`);
  assert.equal(toolPath(SYSTEM, 'darwin', only([])), SYSTEM);
  assert.equal(toolPath('', 'darwin', only(['/opt/homebrew/bin'])), '/opt/homebrew/bin');
});

test('на інших системах PATH не змінюється', () => {
  assert.equal(toolPath('/usr/bin:/bin', 'linux', () => true), '/usr/bin:/bin');
  assert.equal(toolPath('C:\\Windows', 'win32', () => true), 'C:\\Windows');
});
