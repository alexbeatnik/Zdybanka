// Збирає apk для людей: assembleRelease, підписаний постійним ключем Здибанки.
//
// Android вважає apk оновленням того самого застосунку, лише якщо збігаються applicationId і ключ підпису. Тож ключ один
// назавжди; його відбиток — у mobile/signing-cert.sha256, і apk з іншим ключем цей скрипт не випустить.
// Самого ключа в репозиторії немає: ANDROID_KEYSTORE, ANDROID_KEYSTORE_PASSWORD і ANDROID_KEY_ALIAS беруться зі змінних
// оточення (на GitHub — із секретів) або з файлу ~/.zdybanka/android-signing.env.
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const envFile = path.join(os.homedir(), '.zdybanka', 'android-signing.env');
const die = (text) => {
  console.error(text);
  process.exit(1);
};
const run = (cmd, args, opts = {}) => {
  const r = spawnSync(cmd, args, { cwd: path.join(root, 'android'), encoding: 'utf8', stdio: 'inherit', ...opts });
  if (r.status !== 0) die(`${path.basename(cmd)}: ${r.error?.message || r.stderr || `код ${r.status}`}`);
  return r.stdout;
};

if (!process.env.ANDROID_KEYSTORE && fs.existsSync(envFile)) process.loadEnvFile(envFile);
if (!fs.existsSync(process.env.ANDROID_KEYSTORE || '')) die(`Немає ключа підпису: задайте ANDROID_KEYSTORE або створіть ${envFile} (docs/RELEASING.md)`);

run(path.join(root, 'android', 'gradlew'), ['--no-daemon', 'assembleRelease']);

const apk = path.join(root, 'android/app/build/outputs/apk/release/app-release.apk');
const tools = path.join(process.env.ANDROID_HOME || process.env.ANDROID_SDK_ROOT || '', 'build-tools');
const latest = fs.readdirSync(tools).sort((a, b) => a.localeCompare(b, 'en', { numeric: true })).at(-1);
const certs = run(path.join(tools, latest, 'apksigner'), ['verify', '--print-certs', apk], { stdio: 'pipe' });
const have = /certificate SHA-256 digest: ([0-9a-f]{64})/.exec(certs)?.[1];
const want = fs.readFileSync(path.join(root, 'signing-cert.sha256'), 'utf8').trim();
if (have !== want) die(`apk підписано іншим ключем (${have}), очікували ${want}: він не став би поверх уже встановленого застосунку`);

const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const out = path.join(root, 'dist', `Zdybanka-${version}-android-arm64.apk`);
fs.mkdirSync(path.dirname(out), { recursive: true });
fs.copyFileSync(apk, out);
console.log(`Готово: ${path.relative(process.cwd(), out)}`);
