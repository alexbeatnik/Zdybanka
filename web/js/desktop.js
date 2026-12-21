// Застосунок для комп’ютера (desktop/, Electron). У браузері й на телефоні desktop — null, і все тут не діє.
// Застосунок може сам бути сервером: тоді вікно підключається до сервера, який він запустив, за 127.0.0.1.
import { getServer, setServer } from './api.js';

export const desktop = window.zdybankaDesktop || null;

/**
 * Якщо вибрано «Цей комп’ютер — сервер» — дочекатися, поки сервер запуститься, і підключитися до нього.
 * Повертає стан сервера (або null поза застосунком); error — чому не запустився.
 */
export async function useLocalServer(onStarting = () => {}) {
  if (!desktop) return null;
  let s = await desktop.server.status();
  if (s.mode !== 'local') return s;
  if (s.state === 'starting') {
    onStarting();
    s = await desktop.server.ready();
  } else if (s.state === 'off') {
    onStarting();
    s = await desktop.server.start();
  }
  if (s.state === 'running' && getServer() !== s.url) setServer(s.url);
  return s;
}

export const isLocalServer = async () => !!desktop && (await desktop.server.status()).mode === 'local';
