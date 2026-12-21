// Логотип Здибанки — з картинки (PNG, плоскі кольори) у вектор: web/img/logo.svg. Без сторонніх програм.
//
//   node desktop/scripts/trace-logo.mjs desktop/build/logo-source.png
//
// Кожен піксель — ближчий з кольорів палітри (фон і кольори фігур, знаходяться самі). Для кожного кольору
// контури обводяться «марширувальними квадратами» по плавному полю (тож край — з точністю до частки пікселя, як
// згладжено в картинці), спрощуються й записуються шляхами з правилом evenodd (дірки — очі, вуса — виходять самі).
// Далі desktop/scripts/icons.mjs малює з logo.svg іконки застосунків.
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const src = process.argv[2] || path.join(repo, 'desktop', 'build', 'logo-source.png');
const out = path.join(repo, 'web', 'img', 'logo.svg');

/** PNG (8 біт, RGB чи RGBA, без черезрядковості) → { w, h, px: Uint8Array RGB }. */
function readPng(file) {
  const buf = fs.readFileSync(file);
  let pos = 8;
  let w = 0, h = 0, type = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const name = buf.toString('latin1', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (name === 'IHDR') {
      w = data.readUInt32BE(0);
      h = data.readUInt32BE(4);
      if (data[8] !== 8 || data[12] !== 0 || ![2, 6].includes(data[9])) throw new Error('Потрібен PNG: 8 біт, RGB чи RGBA');
      type = data[9];
    } else if (name === 'IDAT') idat.push(data);
    pos += 12 + len;
  }
  const bpp = type === 6 ? 4 : 3;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * bpp;
  const img = new Uint8Array(w * h * bpp);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)];
    const line = raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1));
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? img[y * stride + x - bpp] : 0;
      const b = y ? img[(y - 1) * stride + x] : 0;
      const c = x >= bpp && y ? img[(y - 1) * stride + x - bpp] : 0;
      let v = line[x];
      if (f === 1) v += a;
      else if (f === 2) v += b;
      else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c;
      }
      img[y * stride + x] = v & 255;
    }
  }
  const px = new Uint8Array(w * h * 3);
  for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) px[i * 3 + k] = img[i * bpp + k];
  return { w, h, px };
}

const hex = (c) => `#${c.map((v) => Math.round(v).toString(16).padStart(2, '0')).join('')}`;
const dist = (px, i, c) => Math.hypot(px[i * 3] - c[0], px[i * 3 + 1] - c[1], px[i * 3 + 2] - c[2]);

/** Палітра: k-середніх на зменшеній вибірці; перший колір — фон (його найбільше по краях). */
function palette({ w, h, px }, k) {
  const sample = [];
  for (let y = 0; y < h; y += 4) for (let x = 0; x < w; x += 4) sample.push(y * w + x);
  // початкові центри — найвіддаленіші один від одного кольори
  const centers = [[...px.subarray(0, 3)]];
  while (centers.length < k) {
    let best = 0, bi = 0;
    for (const i of sample) {
      const d = Math.min(...centers.map((c) => dist(px, i, c)));
      if (d > best) { best = d; bi = i; }
    }
    centers.push([...px.subarray(bi * 3, bi * 3 + 3)]);
  }
  for (let it = 0; it < 20; it++) {
    const sum = centers.map(() => [0, 0, 0, 0]);
    for (const i of sample) {
      let bj = 0;
      centers.forEach((c, j) => { if (dist(px, i, c) < dist(px, i, centers[bj])) bj = j; });
      // середнє — лише з «чистих» пікселів, без згладжених країв
      if (dist(px, i, centers[bj]) > 40) continue;
      for (let ch = 0; ch < 3; ch++) sum[bj][ch] += px[i * 3 + ch];
      sum[bj][3]++;
    }
    sum.forEach((s, j) => { if (s[3]) centers[j] = s.slice(0, 3).map((v) => v / s[3]); });
  }
  return centers;
}

/** Поле «наскільки піксель цього кольору»: 0.5 — рівно посередині між ним і найближчим іншим. */
function field({ w, h, px }, colors, j) {
  const f = new Float32Array(w * h);
  for (let i = 0; i < w * h; i++) {
    const dj = dist(px, i, colors[j]);
    let other = Infinity;
    colors.forEach((c, n) => { if (n !== j) other = Math.min(other, dist(px, i, c)); });
    f[i] = other / (dj + other || 1);
  }
  // легке розмиття 3×3 — шум картинки не дає зубців
  const g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) {
    let s = 0, n = 0;
    for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
      const xx = x + dx, yy = y + dy;
      if (xx >= 0 && yy >= 0 && xx < w && yy < h) { s += f[yy * w + xx]; n++; }
    }
    g[y * w + x] = s / n;
  }
  return g;
}

/** Контури рівня 0.5 (марширувальні квадрати) → замкнені ламані. */
function contours(f, w, h) {
  const v = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? 0 : f[y * w + x]);
  const segs = new Map(); // кінець відрізка → початок наступного: ключ — точка на ребрі
  const key = (x, y, horiz) => `${x},${y},${horiz ? 'h' : 'v'}`;
  const pt = new Map();
  const edge = (x, y, horiz) => {
    const k = key(x, y, horiz);
    if (!pt.has(k)) {
      const a = v(x, y), b = horiz ? v(x + 1, y) : v(x, y + 1);
      const t = a === b ? 0.5 : (0.5 - a) / (b - a);
      pt.set(k, horiz ? [x + t, y] : [x, y + t]);
    }
    return k;
  };
  for (let y = -1; y < h; y++) for (let x = -1; x < w; x++) {
    const tl = v(x, y) > 0.5, tr = v(x + 1, y) > 0.5, br = v(x + 1, y + 1) > 0.5, bl = v(x, y + 1) > 0.5;
    const c = (tl ? 8 : 0) | (tr ? 4 : 0) | (br ? 2 : 0) | (bl ? 1 : 0);
    if (c === 0 || c === 15) continue;
    const T = () => edge(x, y, true), B = () => edge(x, y + 1, true), L = () => edge(x, y, false), R = () => edge(x + 1, y, false);
    const add = (a, b) => segs.set(a(), b());
    // обхід так, щоб фігура була ліворуч; сідла розділяються за середнім значенням
    const mid = (v(x, y) + v(x + 1, y) + v(x + 1, y + 1) + v(x, y + 1)) / 4 > 0.5;
    switch (c) {
      case 1: add(L, B); break;
      case 2: add(B, R); break;
      case 3: add(L, R); break;
      case 4: add(R, T); break;
      case 5: if (mid) { add(L, T); add(R, B); } else { add(L, B); add(R, T); } break;
      case 6: add(B, T); break;
      case 7: add(L, T); break;
      case 8: add(T, L); break;
      case 9: add(T, B); break;
      case 10: if (mid) { add(T, R); add(B, L); } else { add(T, L); add(B, R); } break;
      case 11: add(T, R); break;
      case 12: add(R, L); break;
      case 13: add(R, B); break;
      case 14: add(B, L); break;
    }
  }
  const loops = [];
  while (segs.size) {
    const [start] = segs.keys();
    const loop = [];
    let k = start;
    while (segs.has(k)) {
      loop.push(pt.get(k));
      const next = segs.get(k);
      segs.delete(k);
      k = next;
    }
    if (loop.length > 2) loops.push(loop);
  }
  return loops;
}

/** Спрощення ламаної (Рамер — Дуглас — Пекер), замкненої. */
function simplify(loop, tol) {
  const rdp = (pts) => {
    if (pts.length < 3) return pts;
    const [a, b] = [pts[0], pts.at(-1)];
    const dx = b[0] - a[0], dy = b[1] - a[1], len = Math.hypot(dx, dy) || 1;
    let best = 0, bi = 0;
    for (let i = 1; i < pts.length - 1; i++) {
      const d = Math.abs((pts[i][0] - a[0]) * dy - (pts[i][1] - a[1]) * dx) / len;
      if (d > best) { best = d; bi = i; }
    }
    if (best <= tol) return [a, b];
    return [...rdp(pts.slice(0, bi + 1)).slice(0, -1), ...rdp(pts.slice(bi))];
  };
  // розрізати в найдальшій від початку точці — так спрощення замкненого контуру стійке
  let far = 0, fi = 0;
  loop.forEach((p, i) => { const d = Math.hypot(p[0] - loop[0][0], p[1] - loop[0][1]); if (d > far) { far = d; fi = i; } });
  return [...rdp(loop.slice(0, fi + 1)).slice(0, -1), ...rdp([...loop.slice(fi), loop[0]]).slice(0, -1)];
}

const area = (loop) => Math.abs(loop.reduce((s, p, i) => { const q = loop[(i + 1) % loop.length]; return s + p[0] * q[1] - q[0] * p[1]; }, 0)) / 2;

/** Плавний шлях через точки ламаної: кубічні криві Катмулла — Рома, щоб не було видно граней. */
function smoothPath(loop, dx, dy) {
  const n = loop.length;
  const P = (i) => loop[(i + n) % n];
  const f = (v) => Math.round(v * 10) / 10;
  let d = `M${f(P(0)[0] - dx)} ${f(P(0)[1] - dy)}`;
  for (let i = 0; i < n; i++) {
    const p0 = P(i - 1), p1 = P(i), p2 = P(i + 1), p3 = P(i + 2);
    // на гострих кутах (вуха, кінчики вусів) — пряма, щоб кут лишився гострим
    const sharp = (a, b, c) => {
      const u = [b[0] - a[0], b[1] - a[1]], w2 = [c[0] - b[0], c[1] - b[1]];
      const cos = (u[0] * w2[0] + u[1] * w2[1]) / ((Math.hypot(...u) * Math.hypot(...w2)) || 1);
      return cos < 0.2;
    };
    const k1 = sharp(p0, p1, p2) ? 0 : 1 / 6, k2 = sharp(p1, p2, p3) ? 0 : 1 / 6;
    const c1 = [p1[0] + (p2[0] - p0[0]) * k1, p1[1] + (p2[1] - p0[1]) * k1];
    const c2 = [p2[0] - (p3[0] - p1[0]) * k2, p2[1] - (p3[1] - p1[1]) * k2];
    d += `C${f(c1[0] - dx)} ${f(c1[1] - dy)} ${f(c2[0] - dx)} ${f(c2[1] - dy)} ${f(p2[0] - dx)} ${f(p2[1] - dy)}`;
  }
  return `${d}Z`;
}

const img = readPng(src);
const colors = palette(img, 3);
const shapes = [];
let box = [Infinity, Infinity, -Infinity, -Infinity];
for (let j = 1; j < colors.length; j++) {
  const loops = contours(field(img, colors, j), img.w, img.h).filter((l) => area(l) > 40).map((l) => simplify(l, 0.7));
  for (const l of loops) for (const [x, y] of l) box = [Math.min(box[0], x), Math.min(box[1], y), Math.max(box[2], x), Math.max(box[3], y)];
  shapes.push({ color: hex(colors[j]), loops });
}
// фігури зліва направо: першою — та, що лівіше
shapes.sort((a, b) => Math.min(...a.loops.flat().map((p) => p[0])) - Math.min(...b.loops.flat().map((p) => p[0])));
const [x0, y0] = [Math.floor(box[0]), Math.floor(box[1])];
const [W, H] = [Math.ceil(box[2]) - x0, Math.ceil(box[3]) - y0];
const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W} ${H}" data-background="${hex(colors[0])}">
  <style>
    @media (prefers-color-scheme: dark) {
      path:first-of-type { fill: #79c7bb; }
      path:nth-of-type(2) { fill: #f48250; }
    }
  </style>
${shapes.map((s) => `  <path fill="${s.color}" fill-rule="evenodd" d="${s.loops.map((l) => smoothPath(l, x0, y0)).join('')}"/>`).join('\n')}
</svg>
`;
fs.writeFileSync(out, svg);
console.log(`${path.relative(repo, out)}: ${W}×${H}, фон ${hex(colors[0])}, ${shapes.map((s) => `${s.color} — ${s.loops.length} контурів`).join(', ')}, ${(svg.length / 1024).toFixed(0)} КБ`);
