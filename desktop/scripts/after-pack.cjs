// electron-builder, afterPack (ще до підпису): на macOS даємо виконуваним файлам Здибанки власний Mach-O UUID.
//
// Дозвіл «Локальна мережа» (macOS 15+) система прив'язує до UUID головного файлу програми. Електронні застосунки
// беруть готовий файл Electron, тож без цього Здибанка має той самий UUID, що й Electron та інші застосунки на ньому:
// macOS їх плутає — запит про доступ до мережі не з'являється або відповідь на нього нікуди не записується,
// і Здибанка не бачить ні телефона, ні інших вузлів.
//
// Новий UUID виводиться з appId, назви файлу й старого UUID: від збірки до збірки він той самий (дозвіл не злітає),
// а з новою версією Electron — інший.
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

const LC_UUID = 0x1b;

/** Знаходить LC_UUID у тонкому 64-бітному Mach-O, що починається з `base`; повертає зсув самих 16 байтів. */
function uuidOffset(buf, base) {
  if (buf.readUInt32LE(base) !== 0xfeedfacf) throw new Error('не 64-бітний Mach-O');
  const ncmds = buf.readUInt32LE(base + 16);
  let off = base + 32;
  for (let i = 0; i < ncmds; i++) {
    const cmd = buf.readUInt32LE(off);
    if (cmd === LC_UUID) return off + 8;
    off += buf.readUInt32LE(off + 4);
  }
  throw new Error('немає LC_UUID');
}

/** Усі зрізи файлу: тонкий Mach-O — один, універсальний (fat) — по одному на архітектуру. */
function slices(buf) {
  if (buf.readUInt32BE(0) !== 0xcafebabe) return [0];
  const n = buf.readUInt32BE(4);
  return Array.from({ length: n }, (_, i) => buf.readUInt32BE(8 + i * 20 + 8));
}

function makeUnique(file, appId) {
  const buf = fs.readFileSync(file);
  const changed = [];
  for (const base of slices(buf)) {
    const at = uuidOffset(buf, base);
    const old = buf.subarray(at, at + 16).toString('hex');
    const next = crypto.createHash('sha256').update(`${appId}\n${path.basename(file)}\n${old}`).digest().subarray(0, 16);
    next[6] = (next[6] & 0x0f) | 0x40; // як UUID версії 4
    next[8] = (next[8] & 0x3f) | 0x80;
    next.copy(buf, at);
    changed.push(next.toString('hex'));
  }
  fs.writeFileSync(file, buf);
  return changed;
}

exports.default = async function afterPack(context) {
  if (context.electronPlatformName !== 'darwin') return;
  const name = context.packager.appInfo.productFilename;
  const appId = context.packager.appInfo.id;
  const app = path.join(context.appOutDir, `${name}.app`);
  const files = [path.join(app, 'Contents', 'MacOS', name)];
  const frameworks = path.join(app, 'Contents', 'Frameworks');
  for (const helper of fs.readdirSync(frameworks).filter((f) => f.startsWith(`${name} Helper`) && f.endsWith('.app'))) {
    files.push(path.join(frameworks, helper, 'Contents', 'MacOS', helper.slice(0, -'.app'.length)));
  }
  for (const file of files) makeUnique(file, appId);
  console.log(`  • власний Mach-O UUID: ${files.map((f) => path.basename(f)).join(', ')}`);
};
