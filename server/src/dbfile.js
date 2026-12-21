// Файл бази. До перейменування застосунку він називався інакше: таку базу при першому запуску нової версії
// перейменовуємо разом з її журналом (-wal, -shm), щоб усі дані лишилися. Стара назва — лише тут.
import fs from 'node:fs';
import path from 'node:path';

export const DB_FILE = 'zdybanka.db';
export const OLD_DB_FILE = 'freetter.db';
/** База й її журнал — усе, що SQLite тримає поруч. */
export const DB_FILES = [DB_FILE, `${DB_FILE}-wal`, `${DB_FILE}-shm`];

/**
 * У теці dir база ще під старою назвою, а під новою її немає — перейменувати. Журнал — першим: якщо перервати
 * посередині, наступний запуск доперейменує саму базу, і журнал лишиться при ній.
 */
export function moveOldDb(dir) {
  if (fs.existsSync(path.join(dir, DB_FILE)) || !fs.existsSync(path.join(dir, OLD_DB_FILE))) return false;
  for (const tail of ['-wal', '-shm', '']) {
    const from = path.join(dir, OLD_DB_FILE + tail);
    if (fs.existsSync(from)) fs.renameSync(from, path.join(dir, DB_FILE + tail));
  }
  return true;
}
