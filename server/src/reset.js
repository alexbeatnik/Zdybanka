// «Очистити профіль»: власник стирає з цього пристрою все, що зберігає Здибанка, і починає з нуля:
// реєструється наново чи приєднує пристрій до свого профілю з іншого пристрою.
//
// Базу, поки сервер працює, не видалиш, тож сервер лишає позначку в теці з даними й виходить з кодом
// RESTART_CODE. Застосунок (на комп'ютері чи телефоні) запускає його знову, а той ще до відкриття бази стирає
// свої файли. Тому кнопка є лише там, де сервер запускає застосунок (HOST_RESTART=1): звичайний сервер
// після виходу ніхто не підняв би.
import fs from 'node:fs';
import path from 'node:path';
import { config } from './config.js';
import { DB_FILE, DB_FILES } from './dbfile.js';
import { tr } from './i18n.js';

export const RESTART_CODE = 75;
const MARK = path.join(config.dataDir, '.reset');
// лише своє: теку з даними людина могла вибрати сама, і там може лежати щось інше
const OWN = [...DB_FILES, 'uploads', 'library-cache'];

let restart = () => process.exit(RESTART_CODE);

/** index.js задає, як зупинитися акуратно (закрити з'єднання й P2P), перш ніж вийти з RESTART_CODE. */
export function setRestart(fn) {
  restart = fn;
}

/** Стерти все під час наступного запуску й перезапуститися (трохи згодом — щоб відповідь дійшла). */
export function resetDevice() {
  fs.writeFileSync(MARK, String(Date.now()));
  setTimeout(() => restart(), 300);
}

/** Під час запуску, до відкриття бази: якщо попросили — прибрати все своє. */
export function resetIfAsked() {
  if (!fs.existsSync(MARK)) return;
  for (const name of OWN) fs.rmSync(path.join(config.dataDir, name), { recursive: true, force: true });
  // Якщо поруч лежала ще й база до перейменування, moveOldDb не має відновити її після очищення.
  // Створюємо порожню базу до зняття позначки, щоб і після перерваного запуску профіль був чистий.
  fs.writeFileSync(path.join(config.dataDir, DB_FILE), '', { flag: 'wx', mode: 0o600 });
  fs.rmSync(MARK, { force: true });
  console.log(tr('  Профіль на цьому пристрої очищено: усе починається з нуля.'));
}
