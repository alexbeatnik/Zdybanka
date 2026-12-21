// Сервер для UI-тестів: звичайний server/index.js, але «Telegram» підмінено локальними сторінками,
// тож тести новин не ходять в інтернет. Замість 20 справжніх каналів — тестові, з першими новинами одразу.
import path from 'node:path';
import { png, tgPage } from '../server/test/fixtures.js';

const now = () => Math.floor(Date.now() / 1000);
const cdn = (name) => `https://cdn4.telesco.pe/file/${name}.jpg`;

const CHANNELS = {
  e2e_dvir: () => tgPage({
    username: 'e2e_dvir',
    title: 'Новини двору',
    description: 'Усе, що відбувається біля будинку',
    avatar: cdn('dvir'),
    posts: [
      { id: 11, date: now() - 7200, html: 'У вівторок з 10:00 до 14:00 не буде гарячої води' },
      { id: 12, date: now() - 3600, html: 'Новий графік вивезення сміття: <b>понеділок і четвер</b>', photo: cdn('smittia') },
    ],
  }),
  e2e_sport: () => tgPage({
    username: 'e2e_sport',
    title: 'Спорт району',
    avatar: cdn('sport'),
    posts: [{ id: 7, date: now() - 1800, html: 'Футбольний турнір у суботу на шкільному стадіоні ⚽' }],
  }),
  // довгі пости з фото: щоб їх прогорнути, треба гортати (unread_news.hunt)
  e2e_read: () => tgPage({
    username: 'e2e_read',
    title: 'Читанка',
    avatar: cdn('chytanka'),
    posts: ['Перша', 'Друга', 'Третя', 'Четверта', 'Пʼята', 'Шоста'].map((name, i) => ({
      id: i + 1,
      date: now() - 2 * 86400 + i * 600,
      html: `${name} довга новина Читанки.<br/><br/>${'Абзац, щоб пост був високий і його доводилось гортати. '.repeat(6)}<br/><br/>Кінець новини: ${name.toLowerCase()}.`,
      photo: i ? undefined : cdn('chytanka1'),
    })),
  }),
  e2e_extra: () => tgPage({
    username: 'e2e_extra',
    title: 'Афіша міста',
    avatar: cdn('afisha'),
    posts: [{ id: 3, date: now() - 600, html: 'Концерт у парку в неділю о 18:00' }],
  }),
};

const realFetch = globalThis.fetch;
globalThis.fetch = async (url, opts) => {
  const u = String(url);
  const page = u.match(/^https:\/\/t\.me\/s\/([A-Za-z0-9_]+)$/);
  if (page) {
    const make = CHANNELS[page[1].toLowerCase()];
    return make ? new Response(make(), { headers: { 'content-type': 'text/html; charset=utf-8' } }) : new Response('', { status: 302 });
  }
  if (/^https:\/\/cdn\d\.telesco\.pe\//.test(u)) {
    const hue = [...u].reduce((n, c) => n + c.charCodeAt(0), 0) % 200;
    return new Response(png(320, 200, (x, y) => [40 + hue, 90 + (y % 60), 160 + (x % 80)]), { headers: { 'content-type': 'image/png' } });
  }
  if (/t\.me|telesco\.pe|telegram\.org/.test(u)) throw new Error(`UI-тести не ходять у Telegram: ${u}`);
  return realFetch(url, opts);
};

// тестові канали замість справжніх; e2e_extra адміністратор додає сам у тесті
const { q } = await import('../server/src/db.js');
const START = ['e2e_dvir', 'e2e_sport', 'e2e_read'];
q.run(`DELETE FROM tg_channels WHERE username NOT IN (${START.map(() => '?').join(', ')})`, ...START);
for (const name of START) q.run('INSERT OR IGNORE INTO tg_channels(username, added_at) VALUES (?, ?)', name, now());
const { importChannel } = await import('../server/src/telegram.js');
for (const name of START) await importChannel(name);

// папки з «диска» (їх створює e2e/run.mjs): дві з відео, одна з музикою й одна з фото
if (process.env.NAS_DIR) {
  q.run('DELETE FROM library_folders');
  for (const [name, kind] of [['Фільми', 'video'], ['Ще відео', 'video'], ['Музика', 'audio'], ['Знімки', 'photo']]) {
    q.run('INSERT INTO library_folders(name, path, kind, created_at) VALUES (?, ?, ?, ?)', name, path.join(process.env.NAS_DIR, name), kind, now());
  }
}

await import('../server/index.js');
