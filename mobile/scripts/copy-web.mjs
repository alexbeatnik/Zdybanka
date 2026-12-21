// Копіює веб-клієнт (../web) у mobile/www і вмикає режим застосунку:
// адресу домашнього сервера користувач вводить при першому запуску.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const src = path.resolve(here, '..', '..', 'web');
const dst = path.resolve(here, '..', 'www');

fs.rmSync(dst, { recursive: true, force: true });
fs.cpSync(src, dst, { recursive: true });
fs.writeFileSync(
  path.join(dst, 'config.js'),
  `// Згенеровано mobile/scripts/copy-web.mjs — не редагуйте вручну.
window.ZDYBANKA_CONFIG = {
  apiBase: '',
  app: true,
};
`,
);
console.log(`Веб-клієнт скопійовано: ${path.relative(process.cwd(), dst) || dst}`);
