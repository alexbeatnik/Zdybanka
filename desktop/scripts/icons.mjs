// Іконки застосунків з логотипа Здибанки (web/img/logo.svg).
// Малює їх Chromium з Electron, тож нічого ставити не треба.
//
//   cd desktop && npm run icons
//
// Результат (лежить у репозиторії, перезапускати лише після зміни логотипа):
//   web/img/icon.svg, web/img/favicon.svg — для сторінки: іконка вебзастосунку (з полями, щоб її можна було обрізати
//     колом) і значок на вкладці та на екрані запуску (плитка із заокругленими кутами); у темній темі — темні;
//   desktop/build/icon.icns — macOS: пластина за сіткою Apple (824 з 1024) з тінню; потрібен iconutil, тобто macOS;
//   desktop/build/icon.png  — Windows і Linux (electron-builder робить з нього .ico), а також значок вікна;
//   desktop/build/icon-dark.png, dock.png, dock-dark.png — значок, який застосунок ставить сам, поки працює
//     (у Dock на macOS, на панелі завдань у Windows і Linux): світлий чи темний, як тема системи;
//   mobile/native/android/res/ — Android: звичайна, кругла й передній план адаптивної іконки (mipmap-*), її фон
//     (values/ic_launcher_background.xml), темний варіант адаптивної іконки (mipmap-night-*, values-night),
//     заставка (drawable/zdybanka_logo.xml) і значок сповіщень одним кольором (drawable/ic_stat_zdybanka.xml).
import { app, BrowserWindow } from 'electron';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const desktop = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const repo = path.resolve(desktop, '..');
const res = path.join(repo, 'mobile', 'native', 'android', 'res');
const img = path.join(repo, 'web', 'img');

// логотип: фон, розмір і контури знака
const svg = fs.readFileSync(path.join(img, 'logo.svg'), 'utf8');
const [, W, H] = svg.match(/viewBox="0 0 ([\d.]+) ([\d.]+)"/).map(Number);
const BG = svg.match(/data-background="(#[0-9a-f]{6})"/i)[1];
const shapes = [...svg.matchAll(/<path fill="(#[0-9a-f]{6})" fill-rule="evenodd" d="([^"]+)"/gi)].map(([, color, d]) => ({ color, d }));
// темна тема: світлий знак — кольори з logo.svg (@media prefers-color-scheme: dark), тло — як у темної теми застосунку
const DARK_BG = '#142221';
const darkFill = {};
for (const [, n, color] of (svg.match(/<style>([\s\S]*?)<\/style>/)?.[1] || '').matchAll(/path:(?:first-of-type|nth-of-type\((\d+)\))\s*\{\s*fill:\s*(#[0-9a-f]{6})/gi)) {
  darkFill[n ? n - 1 : 0] = color;
}
const darkShapes = shapes.map((sh, i) => ({ ...sh, color: darkFill[i] || sh.color }));
const look = (dark) => ({ BG: dark ? DARK_BG : BG, shapes: darkShapes });

/** Розташування знака в квадраті 1024: ширина знака w, по центру (з поправкою на хвостик). */
const place = (w) => {
  const s = w / W;
  return { s, x: (1024 - w) / 2, y: (1024 - H * s) / 2 + 0.02 * w };
};
// скільки займає знак: на плитці — майже всю, у колі й адаптивній іконці — в межах кола, яке не обріжеться
const WIDTH = { mac: 520, square: 590, round: 560, foreground: 406, maskable: 520, favicon: 670 };

/** Малюється в сторінці: іконка size×size у вигляді kind → data:image/png. */
function draw(size, kind, logo) {
  const { BG, W, H, shapes, width } = logo;
  const c = document.createElement('canvas');
  c.width = c.height = size;
  const g = c.getContext('2d');
  const u = size / 1024; // розміри нижче — у сітці 1024×1024
  if (kind === 'mac') {
    g.shadowColor = 'rgba(0, 0, 0, 0.3)';
    g.shadowBlur = 28 * u;
    g.shadowOffsetY = 12 * u;
    g.beginPath();
    g.roundRect(100 * u, 100 * u, 824 * u, 824 * u, 185 * u);
    g.fillStyle = BG;
    g.fill();
    g.shadowColor = 'transparent';
  } else if (kind === 'square') {
    g.beginPath();
    g.roundRect(40 * u, 40 * u, 944 * u, 944 * u, 190 * u);
    g.fillStyle = BG;
    g.fill();
  } else if (kind === 'round') {
    g.beginPath();
    g.arc(512 * u, 512 * u, 472 * u, 0, Math.PI * 2);
    g.fillStyle = BG;
    g.fill();
  } // foreground: адаптивна іконка Android — лише знак, фон окремим кольором, а форму дає система
  const s = width / W;
  g.translate(((1024 - width) / 2) * u, ((1024 - H * s) / 2 + 0.02 * width) * u);
  g.scale(s * u, s * u);
  for (const sh of shapes) {
    g.fillStyle = sh.color;
    g.fill(new Path2D(sh.d), 'evenodd');
  }
  return c.toDataURL('image/png');
}

const f = (v) => +v.toFixed(3);
/** Знак всередині SVG-квадрата 1024 заданої ширини (класи c0, c1… — для темної теми). */
const markSvg = (w) => {
  const p = place(w);
  return `<g transform="translate(${f(p.x)} ${f(p.y)}) scale(${f(p.s)})">\n${darkShapes.map((sh, i) => `    <path class="c${i}" fill="${sh.color}" fill-rule="evenodd" d="${sh.d}"/>`).join('\n')}\n  </g>`;
};
/** У темній темі системи (чи браузера) — темне тло й світлий знак. */
const darkSvgStyle = `<style>
    @media (prefers-color-scheme: dark) {
      .bg { fill: ${DARK_BG}; }
${darkShapes.map((sh, i) => `      .c${i} { fill: ${sh.color}; }`).join('\n')}
    }
  </style>`;
/** Знак для векторних картинок Android (pathData — той самий синтаксис, що й у SVG). */
const markVector = (w, color) => {
  const p = place(w);
  return `    <group android:translateX="${f(p.x)}" android:translateY="${f(p.y)}" android:scaleX="${f(p.s)}" android:scaleY="${f(p.s)}">\n${darkShapes.map((sh) => `        <path android:fillColor="${color || sh.color.toUpperCase()}" android:fillType="evenOdd" android:pathData="${sh.d}" />`).join('\n')}\n    </group>`;
};

function writeText() {
  // іконка вебзастосунку: квадрат на весь розмір, знак в колі 80% (його система може обрізати як завгодно)
  fs.writeFileSync(path.join(img, 'icon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <!-- Згенеровано desktop/scripts/icons.mjs з web/img/logo.svg -->
  ${darkSvgStyle}
  <rect class="bg" width="1024" height="1024" fill="${BG}"/>
  ${markSvg(WIDTH.maskable)}
</svg>
`);
  fs.writeFileSync(path.join(img, 'favicon.svg'), `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 1024 1024">
  <!-- Згенеровано desktop/scripts/icons.mjs з web/img/logo.svg -->
  ${darkSvgStyle}
  <rect class="bg" width="1024" height="1024" rx="256" fill="${BG}"/>
  ${markSvg(WIDTH.favicon)}
</svg>
`);
  const xml = (comment, body) => `<?xml version="1.0" encoding="utf-8"?>\n<!-- ${comment} Згенеровано desktop/scripts/icons.mjs. -->\n${body}`;
  fs.writeFileSync(path.join(res, 'drawable', 'zdybanka_logo.xml'), xml('Логотип Здибанки (web/img/logo.svg) на плитці із заокругленими кутами — для заставки.',
    `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="64dp"
    android:height="64dp"
    android:viewportWidth="1024"
    android:viewportHeight="1024">
    <path android:fillColor="${BG.toUpperCase()}" android:pathData="M224,0h576a224,224 0,0 1,224 224v576a224,224 0,0 1,-224 224H224A224,224 0,0 1,0 800V224A224,224 0,0 1,224 0Z" />
${markVector(WIDTH.favicon)}
</vector>
`));
  fs.writeFileSync(path.join(res, 'drawable', 'ic_stat_zdybanka.xml'), xml('Значок сповіщення: знак з логотипа Здибанки (web/img/logo.svg), одним кольором, як вимагає Android.',
    `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    android:width="24dp"
    android:height="24dp"
    android:viewportWidth="1024"
    android:viewportHeight="1024">
${markVector(880, '#FFFFFFFF')}
</vector>
`));
  fs.writeFileSync(path.join(res, 'values', 'ic_launcher_background.xml'), xml('Фон адаптивної іконки — колір тла логотипа Здибанки (web/img/logo.svg).',
    `<resources>\n    <color name="ic_launcher_background">${BG.toUpperCase()}</color>\n</resources>\n`));
  fs.mkdirSync(path.join(res, 'values-night'), { recursive: true });
  fs.writeFileSync(path.join(res, 'values-night', 'ic_launcher_background.xml'), xml('Фон адаптивної іконки в темній темі — як тло темної теми Здибанки.',
    `<resources>\n    <color name="ic_launcher_background">${DARK_BG.toUpperCase()}</color>\n</resources>\n`));
}

app.dock?.hide();
app.whenReady().then(async () => {
  writeText();
  const win = new BrowserWindow({ show: false });
  await win.loadURL('data:text/html,<!doctype html><title>icons</title>');
  const png = async (file, size, kind, dark = false) => {
    const logo = { ...look(dark), W, H, width: WIDTH[kind] };
    const url = await win.webContents.executeJavaScript(`(${draw})(${size}, ${JSON.stringify(kind)}, ${JSON.stringify(logo)})`);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, Buffer.from(url.slice(url.indexOf(',') + 1), 'base64'));
  };

  await png(path.join(desktop, 'build', 'icon.png'), 1024, 'square');
  // значок, який застосунок ставить сам за темою системи (main.mjs)
  await png(path.join(desktop, 'build', 'icon-dark.png'), 512, 'square', true);
  await png(path.join(desktop, 'build', 'dock.png'), 512, 'mac');
  await png(path.join(desktop, 'build', 'dock-dark.png'), 512, 'mac', true);

  const set = fs.mkdtempSync(path.join(os.tmpdir(), 'zdybanka-icon-')) + '/icon.iconset';
  for (const s of [16, 32, 128, 256, 512]) {
    await png(path.join(set, `icon_${s}x${s}.png`), s, 'mac');
    await png(path.join(set, `icon_${s}x${s}@2x.png`), s * 2, 'mac');
  }
  execFileSync('iconutil', ['-c', 'icns', set, '-o', path.join(desktop, 'build', 'icon.icns')]);
  fs.rmSync(path.dirname(set), { recursive: true, force: true });

  for (const [dpi, k] of Object.entries({ mdpi: 1, hdpi: 1.5, xhdpi: 2, xxhdpi: 3, xxxhdpi: 4 })) {
    const dir = path.join(res, `mipmap-${dpi}`);
    await png(path.join(dir, 'ic_launcher.png'), 48 * k, 'square');
    await png(path.join(dir, 'ic_launcher_round.png'), 48 * k, 'round');
    await png(path.join(dir, 'ic_launcher_foreground.png'), 108 * k, 'foreground');
    // темна тема (Android 10+): адаптивна іконка бере передній план і фон з *-night
    await png(path.join(res, `mipmap-night-${dpi}`, 'ic_launcher_foreground.png'), 108 * k, 'foreground', true);
  }
  console.log('Іконки: web/img/icon.svg, favicon.svg, desktop/build/icon.icns, icon.png, icon-dark.png, dock*.png, mobile/native/android/res/');
  app.quit();
});
