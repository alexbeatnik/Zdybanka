/**
 * PATH для сервера всередині застосунку. На macOS застосунок, відкритий з Finder чи Dock, отримує від системи
 * лише /usr/bin:/bin:/usr/sbin:/sbin — без Homebrew, тож сервер не бачив ffmpeg, хоч його встановлено
 * (`brew install ffmpeg`): AVI, MKV й інше, чого браузер не вміє, не грало, а обкладинок не було.
 * Додаємо звичні теки Homebrew і MacPorts, які є на цьому комп’ютері (у кінець: системні програми — першими).
 */
import fs from 'node:fs';

export const MAC_TOOL_DIRS = ['/opt/homebrew/bin', '/usr/local/bin', '/opt/local/bin'];

export function toolPath(current = process.env.PATH || '', platform = process.platform, exists = fs.existsSync) {
  if (platform !== 'darwin') return current;
  const have = current.split(':').filter(Boolean);
  const extra = MAC_TOOL_DIRS.filter((dir) => !have.includes(dir) && exists(dir));
  return [...have, ...extra].join(':');
}
