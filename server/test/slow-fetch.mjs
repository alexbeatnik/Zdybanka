// Для тестів: запити вузла на шляхи SLOW_FETCH_PATH (через кому; «/p2p/*» — усі, що так починаються) ідуть
// із затримкою SLOW_FETCH_MS — так гонку, яка в житті трапляється зрідка, можна відтворити щоразу.
// Якщо задано SLOW_FETCH_FLAG, затримка діє лише, поки існує цей файл (тест вмикає її, коли треба).
// Підключається до процесу сервера: NODE_OPTIONS=--import=<цей файл>.
import fs from 'node:fs';

const paths = (process.env.SLOW_FETCH_PATH || '').split(',').filter(Boolean);
const delay = Number(process.env.SLOW_FETCH_MS || 0);
const flag = process.env.SLOW_FETCH_FLAG || '';
const matches = (p) => paths.some((x) => (x.endsWith('*') ? p.startsWith(x.slice(0, -1)) : p === x));
const realFetch = globalThis.fetch;
globalThis.fetch = async (input, init) => {
  const url = typeof input === 'string' || input instanceof URL ? String(input) : input.url;
  if (matches(new URL(url).pathname) && (!flag || fs.existsSync(flag))) await new Promise((r) => setTimeout(r, delay));
  return realFetch(input, init);
};
