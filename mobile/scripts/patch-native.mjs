// Дозволи для роботи з домашнім сервером по http у локальній мережі.
// Запускається після `cap add` / `cap sync`; повторний запуск нічого не ламає.
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function patchFile(file, fn) {
  if (!fs.existsSync(file)) return;
  const before = fs.readFileSync(file, 'utf8');
  const after = fn(before);
  if (after !== before) {
    fs.writeFileSync(file, after);
    console.log(`Оновлено: ${path.relative(root, file)}`);
  }
}

// Android: http-трафік до вузла на самому телефоні й до сусідів у мережі; пошук сусідів через mDNS;
// запит на видалення попередньої версії, що тримає порт вузла (MainActivity.OldVersion);
const PERMISSIONS = [
  'ACCESS_NETWORK_STATE', 'ACCESS_WIFI_STATE', 'CHANGE_WIFI_MULTICAST_STATE',
  'RECORD_AUDIO',
  'REQUEST_DELETE_PACKAGES',
];
patchFile(path.join(root, 'android/app/src/main/AndroidManifest.xml'), (s) => {
  if (!s.includes('android:usesCleartextTraffic')) s = s.replace('<application', '<application\n        android:usesCleartextTraffic="true"');
  // без резервних копій у хмарі й через adb: у теці застосунку ключі пристрою й листування, а відновлена на іншому
  // телефоні копія була б другим пристроєм з тими самими ключами
  s = s.replace('android:allowBackup="true"', 'android:allowBackup="false"');
  for (const p of PERMISSIONS) {
    if (!s.includes(`android.permission.${p}"`)) s = s.replace('</manifest>', `    <uses-permission android:name="android.permission.${p}" />\n</manifest>`);
  }
  // папки з телефона у «Відео, музиці й фото з диска»: Android 13+ — дозволи на музику, відео й фото, раніше — читати
  // пам’ять; Android 10 — ще й старий доступ до пам’яті за шляхом (з 11-го шлях працює з цими дозволами й так)
  for (const p of ['READ_MEDIA_AUDIO', 'READ_MEDIA_VIDEO', 'READ_MEDIA_IMAGES']) {
    if (!s.includes(`android.permission.${p}"`)) s = s.replace('</manifest>', `    <uses-permission android:name="android.permission.${p}" />\n</manifest>`);
  }
  if (!s.includes('android.permission.READ_EXTERNAL_STORAGE"')) {
    s = s.replace('</manifest>', '    <uses-permission android:name="android.permission.READ_EXTERNAL_STORAGE" android:maxSdkVersion="32" />\n</manifest>');
  }
  if (!s.includes('android:requestLegacyExternalStorage')) s = s.replace('<application', '<application\n        android:requestLegacyExternalStorage="true"');
  // При оновленні наявного проєкту прибрати службу попередньої версії.
  return s.replace(/\n *<service\s+android:name="\.NodeService"[^>]*\/>/g, '')
    .replace(/\n *<uses-permission android:name="android\.permission\.(?:FOREGROUND_SERVICE(?:_CONNECTED_DEVICE)?|POST_NOTIFICATIONS|WAKE_LOCK)"\s*\/>/g, '');
});
fs.rmSync(path.join(root, 'android/app/src/main/java/net/zdybanka/app/NodeService.java'), { force: true });

// Android: свій код застосунку (вузол на телефоні) і ресурси (іконки, заставка) — поверх згенерованого Capacitor
for (const [from, to] of [['native/android/java', 'android/app/src/main/java'], ['native/android/res', 'android/app/src/main/res']]) {
  const src = path.join(root, from);
  const dst = path.join(root, to);
  if (!fs.existsSync(dst)) continue;
  for (const f of fs.readdirSync(src, { recursive: true })) {
    const a = path.join(src, f);
    if (!fs.statSync(a).isFile()) continue;
    const b = path.join(dst, f);
    if (fs.existsSync(b) && fs.readFileSync(b).equals(fs.readFileSync(a))) continue; // і картинки — побайтно
    fs.mkdirSync(path.dirname(b), { recursive: true });
    fs.copyFileSync(a, b);
    console.log(`Оновлено: ${path.relative(root, b)}`);
  }
}

// Android: Node запускається як файл з бібліотек застосунку — вони мають лежати розпакованими; Node потребує Android 7+
patchFile(path.join(root, 'android/app/build.gradle'), (s) => {
  if (!s.includes('useLegacyPackaging')) s = s.replace(/android\s*\{/, (m) => `${m}\n    packaging {\n        jniLibs {\n            useLegacyPackaging = true\n        }\n    }`);
  return s;
});
// Версія — з package.json: Android ставить оновлення поверх, лише якщо versionCode не менший, а підпис той самий.
// Ключ підпису збірки release — зі змінних оточення (scripts/release-apk.mjs), у проєкті його немає.
const { version } = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
const [major, minor, patch] = version.split('.').map((n) => Number.parseInt(n, 10));
patchFile(path.join(root, 'android/app/build.gradle'), (s) => {
  s = s.replace(/versionCode \d+/, `versionCode ${major * 10000 + minor * 100 + patch}`).replace(/versionName "[^"]*"/, `versionName "${version}"`);
  if (s.includes('signingConfigs')) return s;
  return s.replace(/\n    buildTypes \{\n        release \{/, `
    signingConfigs {
        release {
            if (System.getenv('ANDROID_KEYSTORE')) {
                storeFile file(System.getenv('ANDROID_KEYSTORE'))
                storePassword System.getenv('ANDROID_KEYSTORE_PASSWORD')
                keyAlias System.getenv('ANDROID_KEY_ALIAS') ?: 'zdybanka'
                keyPassword System.getenv('ANDROID_KEYSTORE_PASSWORD')
            }
        }
    }$&
            if (System.getenv('ANDROID_KEYSTORE')) signingConfig signingConfigs.release`);
});
// Android 15 малює застосунок під рядком стану й клавіатурою (edge-to-edge) — тоді поле введення ховається
// під клавіатурою. Поки відмовляємося від цього; рядок стану — кольору сторінки, з темними значками.
patchFile(path.join(root, 'android/app/src/main/res/values/styles.xml'), (s) => {
  if (s.includes('windowOptOutEdgeToEdgeEnforcement')) return s;
  s = s.replace('<resources>', '<resources xmlns:tools="http://schemas.android.com/tools">');
  const items = `
        <item name="android:windowOptOutEdgeToEdgeEnforcement" tools:targetApi="35">true</item>
        <item name="android:statusBarColor">#f4f6f3</item>
        <item name="android:windowLightStatusBar">true</item>
        <item name="android:navigationBarColor">#f4f6f3</item>
        <item name="android:windowLightNavigationBar" tools:targetApi="27">true</item>`;
  for (const name of ['AppTheme.NoActionBar', 'AppTheme.NoActionBarLaunch']) {
    s = s.replace(new RegExp(`(<style name="${name.replace('.', '\\.')}"[^>]*>)`), `$1${items}`);
  }
  return s;
});
// заставка під час запуску — логотип Здибанки (native/android/res/drawable/zdybanka_splash.xml) замість логотипа Capacitor;
// на Android 12+ система сама показує іконку застосунку на цьому фоні
patchFile(path.join(root, 'android/app/src/main/res/values/styles.xml'), (s) => {
  if (s.includes('@drawable/zdybanka_splash')) return s;
  return s.replace('<item name="android:background">@drawable/splash</item>',
    '<item name="android:background">@drawable/zdybanka_splash</item>\n        <item name="windowSplashScreenBackground">#f4f6f3</item>');
});
// назва під іконкою: українською — «Здибанка» (native/android/res/values-uk), будь-якою іншою — «Zdybanka»
const appName = 'Zdybanka';
patchFile(path.join(root, 'android/app/src/main/res/values/strings.xml'), (s) =>
  s.replace(/(<string name="(?:app_name|title_activity_main)">)[^<]*(<\/string>)/g, `$1${appName}$2`));
patchFile(path.join(root, 'android/variables.gradle'), (s) => s.replace(/minSdkVersion = (\d+)/, (m, v) => (Number(v) < 24 ? 'minSdkVersion = 24' : m)));

// iOS: доступ до локальної мережі (ATS + запит дозволу), фото й мікрофон для завантажень
patchFile(path.join(root, 'ios/App/App/Info.plist'), (s) => {
  const add = [];
  if (!s.includes('NSAppTransportSecurity')) {
    add.push('\t<key>NSAppTransportSecurity</key>\n\t<dict>\n\t\t<key>NSAllowsLocalNetworking</key>\n\t\t<true/>\n\t\t<key>NSAllowsArbitraryLoads</key>\n\t\t<true/>\n\t</dict>');
  }
  if (!s.includes('NSLocalNetworkUsageDescription')) {
    add.push('\t<key>NSLocalNetworkUsageDescription</key>\n\t<string>Здибанка підключається до вашого домашнього сервера в локальній мережі. Zdybanka connects to your home server on the local network.</string>');
  }
  if (!s.includes('NSPhotoLibraryUsageDescription')) {
    add.push('\t<key>NSPhotoLibraryUsageDescription</key>\n\t<string>Щоб додавати фото й відео до профілю та повідомлень. To add photos and videos to your profile and messages.</string>');
  }
  if (!s.includes('NSMicrophoneUsageDescription')) {
    add.push('\t<key>NSMicrophoneUsageDescription</key>\n\t<string>Щоб записувати голосові повідомлення у чаті. To record voice messages in chats.</string>');
  }
  if (!s.includes('NSCameraUsageDescription')) {
    add.push('\t<key>NSCameraUsageDescription</key>\n\t<string>Щоб робити фото для профілю та дописів. To take photos for your profile and posts.</string>');
  }
  if (!add.length) return s;
  const i = s.lastIndexOf('</dict>');
  return `${s.slice(0, i)}${add.join('\n')}\n${s.slice(i)}`;
});
