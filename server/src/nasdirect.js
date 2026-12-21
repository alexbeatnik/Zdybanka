/**
 * Папка на мережевому диску, який під’єднує система (Finder: /Volumes/Video), — напряму, без системи.
 *
 * Такий диск зникає після перезавантаження чи сну, доки людина не відкриє його у Finder. Здибанка вміє читати NAS
 * сама (smb.js), тож папці досить замінити шлях на адресу smb://… і раз дізнатися логін. Папка лишається та сама:
 * номер, історія перегляду й додане з неї в «Мої» — на відміну від «прибрати й додати знову».
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import { q, tx } from './db.js';
import { fail, str } from './util.js';
import { folderList } from './library.js';
import { isSmb, looksSmb, parseSmb, smbCheckFull, smbList, smbShares } from './smb.js';
import { tr } from './i18n.js';

const esc = (p) => p.replace(/%/g, '%25');
const same = (a, b) => a.normalize('NFC').toLowerCase() === b.normalize('NFC').toLowerCase();
const decode = (s) => {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
};

/** Мережеві диски з виводу mount: Map «/Volumes/Video» → { host, share, user }. macOS — smbfs, Linux — cifs. */
export function parseMounts(text) {
  const out = new Map();
  for (const line of String(text).split('\n')) {
    const m = line.match(/^\/\/(?:([^@/]*)@)?([^/]+)\/(.+?) on (\/.+?) (?:\((?:smbfs)\b|type (?:cifs|smb3)\b)/);
    if (!m) continue;
    const [, user = '', host, share, at] = m;
    // Finder під’єднує знайдене в «Мережі» за назвою служби Bonjour («MyNAS._smb._tcp.local»), а це не адреса
    const bonjour = decode(host).match(/^(.+)\._smb\._tcp\.local\.?$/i);
    out.set(at, {
      host: bonjour ? '' : decode(host).toLowerCase(),
      server: bonjour ? bonjour[1] : '',
      share: decode(share),
      user: decode(user.split(':')[0]).replace(/^.*;/, ''),
    });
  }
  return out;
}

const systemMounts = () => new Promise((resolve) => {
  if (process.platform === 'win32' || process.platform === 'android') return resolve(new Map());
  return execFile('mount', [], { timeout: 3000 }, (err, out) => resolve(parseMounts(err ? '' : out)));
});

/**
 * Мережевий диск, на якому лежить папка: { root, name, share, host, server, user } або null (папка на самому
 * комп’ютері чи на USB). Непід’єднаний диск macOS про себе не розповість: тоді відома лише назва з /Volumes.
 */
export async function systemDisk(dir, mounts = systemMounts) {
  if (isSmb(dir)) return null;
  const list = await mounts();
  for (const [root, m] of list) if (dir === root || dir.startsWith(`${root}/`)) return { root, name: root.split('/').pop(), ...m };
  const v = dir.match(/^\/Volumes\/([^/]+)/);
  if (!v || fs.existsSync(v[0])) return null;
  return { root: v[0], name: v[1], share: '', host: '', server: '', user: '' };
}

/** Папки, що лежать на цьому диску: логін вписують один раз на всіх. */
export const foldersOn = (disk) => folderList().filter((f) => f.path === disk.root || f.path.startsWith(`${disk.root}/`));

/**
 * Де цей диск у мережі: [{ name, url }], url — разом зі спільною папкою. find — пошук дисків (nasfind.js).
 * Перелік спільних папок більшість NAS показує й без логіна; якщо такий диск є — лишаємо тільки його.
 */
export async function findDisk(disk, find) {
  if (disk.host) return [{ name: disk.host, url: parseSmb(`smb://${disk.host}/${esc(disk.share)}`).url }];
  let items = (await find()).items.slice(0, 12);
  if (disk.server) items = items.filter((d) => same(d.name, disk.server));
  // другий диск з тією самою назвою macOS зве «Video-1»
  const names = disk.share ? [disk.share.split('/')[0]] : [disk.name, disk.name.replace(/-\d+$/, '')];
  const rows = await Promise.all(items.map(async (d) => {
    const { shares = null } = await smbShares({ path: d.url, smb_user: '', smb_pass: '' }).catch(() => ({ shares: [] }));
    const share = names.map((n) => shares?.find((s) => same(s.name, n))?.name).find(Boolean);
    // shares: null — без логіна NAS переліку не показує: можливо, це він
    if (!share && shares && !disk.server) return null;
    return { name: d.name, sure: !!share, url: `${d.url}/${esc(disk.share || share || names[0])}` };
  }));
  const found = rows.filter(Boolean);
  const sure = found.filter((d) => d.sure);
  return (sure.length ? sure : found).map(({ name, url }) => ({ name, url }));
}

/**
 * Справжні імена на NAS для шляху, відомого від системи: macOS віддає «й» та «ї» двома знаками, а на NAS вони
 * зазвичай одним. Повертає шлях, яким він є на NAS, або null, якщо такого там немає.
 */
export function realNames(root) {
  const dirs = new Map();
  const list = (rel) => {
    if (!dirs.has(rel)) dirs.set(rel, smbList(root, rel).then((l) => l.map((x) => x.name), () => []));
    return dirs.get(rel);
  };
  return async (rel) => {
    let out = '';
    for (const part of rel.split('/').filter(Boolean)) {
      const names = await list(out);
      const real = names.includes(part) ? part : names.find((n) => n.normalize('NFC') === part.normalize('NFC'));
      if (!real) return null;
      out = out ? `${out}/${real}` : real;
    }
    return out;
  };
}

/** Шляхи файлів, які треба переписати після переходу: [[було, стало]]. */
async function renames(folder, root) {
  const rows = q.all(`SELECT path FROM disk_watch WHERE folder_id = ?1 UNION SELECT next_path FROM disk_watch WHERE folder_id = ?1 AND next_path IS NOT NULL
    UNION SELECT path FROM disk_audios WHERE folder_id = ?1 UNION SELECT path FROM disk_videos WHERE folder_id = ?1
    UNION SELECT path FROM library_tracks WHERE folder_id = ?1`, folder.id);
  const real = realNames(root);
  const out = [];
  for (const { path } of rows) {
    if (path === path.normalize('NFC')) continue;
    const now = await real(path);
    if (now && now !== path) out.push([path, now]);
  }
  return out;
}

/**
 * Перевести на пряме підключення папку й решту папок того самого диска:
 * { address: 'nas.local' чи 'smb://nas.local/Video', user, password } → { moved: [папки], left: [{ name, error }] }.
 * Нічого не змінюється, доки NAS не відкриє саму папку з цим логіном.
 */
export async function goDirect(folder, body, mounts) {
  if (isSmb(folder.path)) fail(400, tr('Ця папка вже підключається напряму'));
  const disk = await systemDisk(folder.path, mounts);
  if (!disk) fail(400, tr('Ця папка не на мережевому диску'));
  const raw = str(body.address, 1000);
  if (!raw) fail(400, tr('Вкажіть адресу NAS, наприклад smb://nas.local'));
  const nas = parseSmb(looksSmb(raw) ? raw : `smb://${raw}`);
  const auth = { smb_user: str(body.user, 200) || nas.user, smb_pass: String(body.password ?? '').slice(0, 200) };
  let base = nas.share ? nas.url : `${nas.url}/${esc(disk.share || disk.name)}`;
  // вписали адресу самої папки, а не диска, на якому вона лежить
  const own = folder.path.slice(disk.root.length + 1);
  if (nas.dir && (same(own, nas.dir) || same(own.slice(0, nas.dir.length + 1), `${nas.dir}/`))) base = base.split('/').slice(0, 4).join('/');
  const real = realNames({ path: base, ...auth });

  const moved = [];
  const left = [];
  for (const f of [folder, ...foldersOn(disk).filter((x) => x.id !== folder.id)]) {
    const rest = f.path.slice(disk.root.length + 1);
    const dir = rest && ((await real(rest)) ?? rest.normalize('NFC'));
    const root = { path: dir ? `${base}/${esc(dir)}` : base, ...auth };
    let { problem, login } = await smbCheckFull(root);
    if (!problem && q.get('SELECT 1 FROM library_folders WHERE path = ? AND kind = ?', root.path, f.kind)) {
      problem = tr('Цю папку вже додано за адресою NAS');
      login = false;
    }
    if (!problem) moved.push({ f, root, names: await renames(f, root) });
    else if (f.id === folder.id) fail(400, problem, login ? { login: true } : null);
    else left.push({ name: f.name, error: problem });
  }

  tx(() => {
    for (const { f, root, names } of moved) {
      q.run('UPDATE library_folders SET path = ?, smb_user = ?, smb_pass = ? WHERE id = ?', root.path, root.smb_user, root.smb_pass, f.id);
      for (const [was, now] of names) {
        q.run('UPDATE OR REPLACE disk_watch SET path = ? WHERE folder_id = ? AND path = ?', now, f.id, was);
        q.run('UPDATE disk_watch SET next_path = ? WHERE folder_id = ? AND next_path = ?', now, f.id, was);
        q.run('UPDATE disk_audios SET path = ? WHERE folder_id = ? AND path = ?', now, f.id, was);
        q.run('UPDATE disk_videos SET path = ? WHERE folder_id = ? AND path = ?', now, f.id, was);
        q.run('UPDATE OR REPLACE library_tracks SET path = ? WHERE folder_id = ? AND path = ?', now, f.id, was);
      }
    }
  });
  return { moved: moved.map(({ f }) => f), left };
}
