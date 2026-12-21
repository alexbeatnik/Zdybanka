// Обслуговування з командного рядка (коли забули пароль адміністратора тощо).
//   npm run admin -- help
import crypto from 'node:crypto';
import { q, getSetting, setSetting } from './src/db.js';
import { hashPassword } from './src/auth.js';
import { config } from './src/config.js';
import { deleteUserCompletely } from './src/routes/admin.js';
import { mediaCaps, compressNow, queuedRows, markFailed, videosToRecompress, recompressDone } from './src/media.js';

const [cmd = 'help', ...args] = process.argv.slice(2);
const now = () => Math.floor(Date.now() / 1000);

function die(msg) {
  console.error(`Помилка: ${msg}`);
  process.exit(1);
}
function userByLogin(login) {
  if (!login) die('вкажіть логін');
  const u = q.get('SELECT * FROM users WHERE login = ?', login);
  if (!u) die(`користувача «${login}» не знайдено`);
  return u;
}
function newPassword(given) {
  if (given !== undefined) {
    if (String(given).length < 6) die('пароль має містити щонайменше 6 символів');
    return { pw: String(given), generated: false };
  }
  // читабельний випадковий пароль без схожих символів
  const abc = 'abcdefghjkmnpqrstuvwxyz23456789';
  const pw = Array.from(crypto.randomBytes(10), (b) => abc[b % abc.length]).join('');
  return { pw, generated: true };
}
const date = (t) => (t ? new Date(t * 1000).toLocaleString('uk-UA') : '—');

const commands = {
  help() {
    console.log(`Здибанка — адміністрування (дані: ${config.dataDir})

  npm run admin -- users                          список користувачів
  npm run admin -- password <логін> [пароль]      змінити пароль (без пароля — згенерувати)
  npm run admin -- admin <логін>                  надати права адміністратора
  npm run admin -- unadmin <логін>                забрати права адміністратора
  npm run admin -- create <логін> <ім’я> [прізвище] [пароль] [--admin]
                                                  створити користувача
  npm run admin -- delete <логін> --yes           видалити користувача з усіма даними
  npm run admin -- registration [open|closed]     показати / змінити режим реєстрації
  npm run admin -- logout <логін>                 завершити всі сеанси користувача
  npm run admin -- compress                       стиснути вже завантажені відео й аудіо, а після зменшення
                                                  VIDEO_RES — перестиснути старі відео (потрібен ffmpeg;
                                                  краще запускати, коли сервер зупинено)`);
  },

  users() {
    const rows = q.all('SELECT id, login, first_name, last_name, is_admin, created_at, last_seen FROM users WHERE is_bot = 0 AND is_remote = 0 ORDER BY id');
    if (!rows.length) return console.log('Користувачів ще немає.');
    for (const u of rows) {
      console.log(`${String(u.id).padStart(4)}  ${u.login.padEnd(20)} ${`${u.first_name} ${u.last_name}`.trim().padEnd(28)} ${u.is_admin ? 'адмін ' : '      '} остання активність: ${date(u.last_seen)}`);
    }
  },

  password([login, given]) {
    const u = userByLogin(login);
    const { pw, generated } = newPassword(given);
    q.run('UPDATE users SET password_hash = ? WHERE id = ?', hashPassword(pw), u.id);
    q.run('DELETE FROM tokens WHERE user_id = ?', u.id);
    console.log(`Пароль для «${u.login}» змінено, усі сеанси завершено.${generated ? `\nНовий пароль: ${pw}` : ''}`);
  },

  admin([login]) {
    const u = userByLogin(login);
    q.run('UPDATE users SET is_admin = 1 WHERE id = ?', u.id);
    console.log(`«${u.login}» тепер адміністратор.`);
  },

  unadmin([login]) {
    const u = userByLogin(login);
    if (q.val('SELECT COUNT(*) FROM users WHERE is_admin = 1 AND id != ?', u.id) === 0) die('це останній адміністратор');
    q.run('UPDATE users SET is_admin = 0 WHERE id = ?', u.id);
    console.log(`«${u.login}» більше не адміністратор.`);
  },

  create(argv) {
    const makeAdmin = argv.includes('--admin');
    const [login, first, last = '', given] = argv.filter((a) => a !== '--admin');
    if (!login || !first) die('використання: create <логін> <ім’я> [прізвище] [пароль] [--admin]');
    if (!/^[\p{L}\p{N}_.\-@]{3,64}$/u.test(login)) die('логін: від 3 символів, лише літери, цифри та _ . - @');
    if (q.get('SELECT 1 FROM users WHERE login = ?', login)) die('такий логін уже зайнятий');
    const { pw, generated } = newPassword(given);
    const first_user = q.val('SELECT COUNT(*) FROM users WHERE is_bot = 0 AND is_remote = 0') === 0;
    const { id } = q.run('INSERT INTO users(login, password_hash, first_name, last_name, is_admin, created_at) VALUES (?, ?, ?, ?, ?, ?)',
      login, hashPassword(pw), first, last, makeAdmin || first_user ? 1 : 0, now());
    console.log(`Створено користувача #${id} «${login}»${makeAdmin || first_user ? ' (адміністратор)' : ''}.${generated ? `\nПароль: ${pw}` : ''}`);
  },

  delete(argv) {
    const u = userByLogin(argv.find((a) => !a.startsWith('--')));
    if (!argv.includes('--yes')) die(`це назавжди видалить «${u.login}» з усіма записами, фото, відео й повідомленнями. Додайте --yes, щоб підтвердити.`);
    if (u.is_admin && q.val('SELECT COUNT(*) FROM users WHERE is_admin = 1 AND id != ?', u.id) === 0) die('це останній адміністратор');
    deleteUserCompletely(u.id);
    console.log(`Користувача «${u.login}» видалено.`);
  },

  registration([mode]) {
    if (mode) {
      if (!['open', 'closed'].includes(mode)) die('режим: open або closed');
      setSetting('registration', mode);
    }
    console.log(`Реєстрація: ${getSetting('registration', config.registration) === 'open' ? 'відкрита' : 'закрита'}`);
  },

  async compress() {
    const c = mediaCaps();
    if (!c.ffmpeg) die('ffmpeg не знайдено. Встановіть його (brew install ffmpeg / sudo apt install ffmpeg) і спробуйте ще раз.');
    const mb = (n) => (n / 1048576).toFixed(1);
    let before = 0;
    let after = 0;
    const NAMES = { video: 'відео', audio: 'аудіо', msg_video: 'відео з повідомлень', msg_audio: 'аудіо з повідомлень' };
    // ще не стиснуті файли, а також старі відео, якщо VIDEO_RES зменшили
    const seen = new Set();
    const rows = [...queuedRows('$size = 0'), ...(c.video ? videosToRecompress() : [])]
      .filter((r) => (r.kind.endsWith('video') ? c.video : c.audio))
      .filter((r) => !seen.has(`${r.kind}:${r.id}`) && seen.add(`${r.kind}:${r.id}`));
    if (!c.video) console.log('Пропускаю відео: ffmpeg не має кодека libx264.');
    for (const [i, r] of rows.entries()) {
      process.stdout.write(`${NAMES[r.kind]} ${i + 1}/${rows.length} (#${r.id})… `);
      try {
        const res = await compressNow(r.kind, r.id);
        if (!res) console.log('пропущено');
        else {
          before += res.before;
          after += res.after;
          console.log(res.after < res.before ? `${mb(res.before)} → ${mb(res.after)} МБ` : 'вже компактний');
        }
      } catch (e) {
        markFailed(r.kind, r.id);
        console.log(`помилка: ${e.message}`);
      }
    }
    if (c.video) recompressDone();
    // оригінали видаляємо одразу: сервер, імовірно, зупинено
    const { removeUpload } = await import('./src/util.js');
    for (const row of q.all('SELECT path FROM pending_deletes')) removeUpload(row.path);
    q.run('DELETE FROM pending_deletes');
    console.log(before ? `Готово: ${mb(before)} МБ → ${mb(after)} МБ.` : 'Готово: стискати нічого.');
  },

  logout([login]) {
    const u = userByLogin(login);
    const { changes } = q.run('DELETE FROM tokens WHERE user_id = ?', u.id);
    console.log(`Завершено сеансів: ${changes}.`);
  },
};

const fn = commands[cmd];
if (!fn) {
  console.error(`Невідома команда «${cmd}».\n`);
  commands.help();
  process.exit(1);
}
await fn(args);
