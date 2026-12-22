import { Router } from 'express';
import { q, tx } from '../db.js';
import { requireAuth, requireOwner } from '../auth.js';
import { str, fail, now } from '../util.js';
import {
  folderList, getFolder, checkDir, checkFolder, suggestDirs, browse, playVideo, readyVideo, thumbFor, photoJpeg, playableAudio, originalFile, openNasFile,
  checkSignature, cacheSize, fresh, extOf, CACHE_DIR, EXT, HIDDEN, collator,
} from '../library.js';
import { isSmb, looksSmb, parseSmb, smbCheckFull, smbShares, smbPeek } from '../smb.js';
import { findNas } from '../nasfind.js';
import { systemDisk, foldersOn, findDisk, goDirect } from '../nasdirect.js';
import { config } from '../config.js';
import { musicList, musicState, rescanMusic, forgetMusicFolder } from '../music.js';
import { offlineOptions, prepareOffline } from '../offline.js';
import { addDiskVideo, myDiskVideo } from '../diskvideos.js';
import { watchOf, watchMap, saveWatch, forgetWatch, continueList, continueIn } from '../watch.js';
import { streamPlan, sendStream, sendSubs } from '../stream.js';
import { addDiskTrack, myDiskTracks, myDiskTrackKeys } from '../diskmusic.js';
import { serVideo, serAudio, canSeeMedia } from '../models.js';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { tr } from '../i18n.js';

/* ---------- API: /api/library… ---------- */

const r = Router();

const pub = (f) => ({ id: f.id, name: f.name, kind: f.kind });
/**
 * Для вкладки «Цей пристрій»: і шлях, і чи папка читається; для NAS — ще й логін (пароль нікому не віддається) і login: true,
 * якщо справа в ньому (пароль на NAS змінили) — тоді вкладка пропонує вписати новий. system: true — диск мережевий,
 * але під’єднує його система (Finder): вкладка пропонує підключати його напряму.
 */
const ownerItem = async (f, counts = musicState().counts) => {
  const nas = isSmb(f.path) ? await smbCheckFull(f) : null;
  return {
    ...pub(f),
    path: f.path,
    ...(nas ? { nas: true, user: f.smb_user || '', login: nas.login } : { system: !!(await systemDisk(f.path)) }),
    created_at: f.created_at,
    error: nas ? nas.problem : await checkFolder(f),
    ...(f.kind === 'audio' ? { tracks: counts[f.id] || 0 } : {}),
  };
};

r.get('/library', requireAuth, (req, res) => {
  res.json({ items: folderList(Object.hasOwn(EXT, String(req.query.kind)) ? req.query.kind : '').map(pub) });
});

/** Уся музика з диска одним списком: ?q= — пошук, ?offset=&limit= — сторінка, ?shuffle=1 — випадкові треки. */
r.get('/library/tracks', requireAuth, (req, res) => {
  const asked = Number(req.query.limit);
  const limit = req.query.limit !== undefined && req.query.limit !== '' && Number.isFinite(asked) ? Math.min(1000, Math.max(0, asked)) : 200;
  const data = musicList({ q: str(req.query.q, 200), offset: Math.max(0, Number(req.query.offset) || 0), limit, shuffle: req.query.shuffle === '1' });
  // mine — пісня вже в «Моїй музиці» людини (додана кнопкою «+»)
  if (data.items.length) {
    const mine = myDiskTrackKeys(req.user.id);
    for (const t of data.items) t.mine = mine.has(`${t.folder}:${t.path}`);
  }
  res.json(data);
});

/** Відео чи пісню друга іншої людини пристрою зберегти офлайн можуть лише ті, хто їх бачить. */
function offlineBody(req) {
  const body = req.body || {};
  for (const kind of ['video', 'audio']) {
    if (body[kind] && !canSeeMedia(req.user.id, kind, q.get(`SELECT * FROM ${kind}s WHERE id = ?`, Number(body[kind]) || 0))) {
      fail(404, kind === 'video' ? tr('Відео не знайдено') : tr('Пісню не знайдено'));
    }
  }
  return body;
}

/* Збереження офлайн (застосунок для комп’ютера): { video | audio | folder + path, quality } */
r.post('/offline/options', requireAuth, async (req, res) => {
  res.json(await offlineOptions(offlineBody(req)));
});
r.post('/offline/prepare', requireAuth, async (req, res) => {
  res.json(await prepareOffline(offlineBody(req)));
});

/** ?path= — вкладена папка; без нього — корінь. */
r.get('/library/:id/browse', requireAuth, async (req, res) => {
  const folder = getFolder(req.params.id);
  let data;
  try {
    data = await browse(folder, req.query.path);
  } catch (e) {
    // мережевий диск під’єднує система, і зараз його немає — власник може тут-таки підключити його напряму
    if (req.user.is_owner && e.status === 503 && (await systemDisk(folder.path))) e.extra = { ...e.extra, system: true };
    throw e;
  }
  if (folder.kind === 'video') {
    // що з цього людина вже дивилася: { position, duration, done }
    const seen = watchMap(req.user.id, folder.id, data.files.map((f) => f.path));
    for (const f of data.files) f.watch = seen.get(f.path) || null;
    data.continue = await continueIn(req.user.id, folder, data);
  } else if (folder.kind === 'audio') {
    const mine = myDiskTracks(req.user.id, folder.id, data.files.map((f) => f.path));
    for (const f of data.files) f.mine = mine.has(f.path);
  }
  res.json(data);
});

/** «Продовжити перегляд»: недодивлене й наступне в папці після досмотреного. */
r.get('/library/continue', requireAuth, (req, res) => {
  res.json({ items: continueList(req.user.id, Math.min(50, Math.max(1, Number(req.query.limit) || 12))) });
});

/** ?path= — де людина зупинилася в цьому файлі й чи він у «Моїх відео» (для збереженого на комп’ютері, що грає без /play). */
r.get('/library/:id/progress', requireAuth, (req, res) => {
  const folder = getFolder(req.params.id);
  res.json({ watch: watchOf(req.user.id, folder.id, req.query.path), mine: myDiskVideo(req.user.id, folder.id, req.query.path) });
});

/** { path, position, duration, next } — де людина зупинилася (плеєр шле раз на кілька секунд і на паузі). */
r.post('/library/:id/progress', requireAuth, (req, res) => {
  res.json({ watch: saveWatch(req.user.id, getFolder(req.params.id), req.body || {}) });
});

/** { path } — прибрати файл з історії перегляду. */
r.delete('/library/:id/progress', requireAuth, (req, res) => {
  forgetWatch(req.user.id, getFolder(req.params.id), (req.body || {}).path);
  res.json({ ok: true });
});

/**
 * { path, client } — як дивитися відео. client — що вміє плеєр сторінки ({ mse, hevc, hevc10, vp9, av1 }):
 * з Media Source файл грає у вбудованому плеєрі як є (mode: stream — див. stream.js), без нього — файл
 * чи копія в кеші (тоді повторювати, поки status — converting).
 */
r.post('/library/:id/play', requireAuth, async (req, res) => {
  const folder = getFolder(req.params.id);
  if (folder.kind !== 'video') fail(400, folder.kind === 'audio' ? tr('Це папка з музикою') : tr('Це папка з фото'));
  const { path: rel, client } = req.body || {};
  const state = (await streamPlan(folder, rel, client)) || (await playVideo(folder, rel));
  // mine — це відео вже в «Моїх відео» (додане кнопкою нижче): { id, status }; watch — де людина зупинилася
  res.json({ ...state, mine: myDiskVideo(req.user.id, folder.id, rel), watch: watchOf(req.user.id, folder.id, rel) });
});

/** { path } — «Додати до моєї музики»: копія пісні стає треком у «Моїй музиці» (стискається у фоні, як завантажена). */
r.post('/library/:id/to-music', requireAuth, async (req, res) => {
  const { audio, created } = await addDiskTrack(req.user, getFolder(req.params.id), (req.body || {}).path);
  res.status(created ? 201 : 200).json(serAudio(audio, true));
});

/** { path } — «Додати до моїх відео»: сервер робить свою копію (стиснуту до VIDEO_RES) у фоні; status — importing. */
r.post('/library/:id/to-videos', requireAuth, async (req, res) => {
  const { video, created } = await addDiskVideo(req.user, getFolder(req.params.id), (req.body || {}).path);
  res.status(created ? 201 : 200).json(serVideo(video));
});

r.get('/device/library', requireOwner, async (req, res) => {
  const music = musicState();
  res.json({
    items: await Promise.all(folderList().map((f) => ownerItem(f, music.counts))),
    music: { tracks: music.tracks, scan: music.scan },
    suggest: suggestDirs(),
    cache_bytes: cacheSize(),
    cache_limit_gb: config.libraryCacheGB,
  });
});

/** { path, kind, name?, user?, password? }: шлях на диску сервера або адреса на NAS (smb://nas.local/Video) з логіном і паролем. */
r.post('/device/library', requireOwner, async (req, res) => {
  const b = req.body || {};
  const raw = str(b.path, 1000);
  const kind = b.kind;
  if (!['video', 'audio', 'photo'].includes(kind)) fail(400, tr('Оберіть, що в папці: відео, музика чи фото'));
  let dir;
  let user = '';
  let pass = '';
  if (looksSmb(raw)) {
    const nas = parseSmb(raw);
    dir = nas.url;
    user = str(b.user, 200) || nas.user;
    pass = String(b.password ?? '').slice(0, 200);
    const { problem, login } = await smbCheckFull({ path: dir, smb_user: user, smb_pass: pass });
    // login: true — вкладка попросить логін і пароль саме цього NAS («Знайти диски в мережі»)
    if (problem) fail(400, problem, login ? { login: true } : null);
  } else {
    const clean = raw.replace(/(.)[/\\]+$/, '$1');
    const problem = checkDir(clean);
    if (problem) fail(400, problem);
    dir = path.resolve(clean);
  }
  const name = str(b.name, 60) || path.posix.basename(dir.replace(/\\/g, '/')) || dir;
  if (q.get('SELECT 1 FROM library_folders WHERE path = ? AND kind = ?', dir, kind)) fail(409, tr('Цю папку вже додано'));
  const { id } = q.run('INSERT INTO library_folders(name, path, kind, smb_user, smb_pass, created_at) VALUES (?, ?, ?, ?, ?, ?)', name, dir, kind, user, pass, now());
  if (kind === 'audio') rescanMusic(); // треки з’являться в загальному списку за кілька секунд
  res.status(201).json(await ownerItem(getFolder(id)));
});

/**
 * { user, password } — новий логін і пароль папки на NAS (пароль на NAS змінили). Папка та сама: історія перегляду
 * й додане з неї в «Мої» лишаються — на відміну від «прибрати й додати знову».
 */
r.patch('/device/library/:id', requireOwner, async (req, res) => {
  const f = getFolder(req.params.id);
  if (!isSmb(f.path)) fail(400, tr('Логін і пароль бувають лише в папки на NAS'));
  const b = req.body || {};
  const user = str(b.user, 200);
  const pass = String(b.password ?? '').slice(0, 200);
  const { problem, login } = await smbCheckFull({ path: f.path, smb_user: user, smb_pass: pass });
  if (problem) fail(400, problem, login ? { login: true } : null);
  q.run('UPDATE library_folders SET smb_user = ?, smb_pass = ? WHERE id = ?', user, pass, f.id);
  if (f.kind === 'audio') rescanMusic();
  res.json(await ownerItem(getFolder(f.id)));
});

/** Диски в домашній мережі (NAS, спільні папки Windows і Mac) — щоб не вписувати адресу вручну. Кілька секунд. */
let finding = null;
// дві вкладки чи подвійне натискання — один перебір мережі на всіх
const search = () => {
  finding ||= findNas().finally(() => { finding = null; });
  return finding;
};
r.get('/device/library/nas', requireOwner, async (req, res) => {
  res.json(await search());
});

/**
 * Папка на мережевому диску, який під’єднує система: { disk, user, folders: [назви], found: [{ name, url }] } —
 * які ще папки на ньому є (перейдуть разом) і де цей диск у мережі.
 */
r.get('/device/library/:id/direct', requireOwner, async (req, res) => {
  const disk = await systemDisk(getFolder(req.params.id).path);
  if (!disk) fail(400, tr('Ця папка не на мережевому диску'));
  res.json({ disk: disk.name, user: disk.user, folders: foldersOn(disk).map((f) => f.name), found: await findDisk(disk, search) });
});

/** { address, user?, password? } — далі Здибанка підключається до цього диска сама: { moved: [назви], left: [{ name, error }] }. */
r.post('/device/library/:id/direct', requireOwner, async (req, res) => {
  const { moved, left } = await goDirect(getFolder(req.params.id), req.body || {});
  if (moved.some((f) => f.kind === 'audio')) {
    forgetMusicFolder(); // список одразу з новими шляхами, а не після обходу
    rescanMusic();
  }
  res.json({ moved: moved.map((f) => f.name), left });
});

/** { address, user?, password? } — спільні папки на диску: { shares: [{ name, comment, url }] } або { login }, якщо він хоче логін. */
r.post('/device/library/nas/shares', requireOwner, async (req, res) => {
  const b = req.body || {};
  const nas = parseSmb(`smb://${str(b.address, 300).replace(/^smb:\/\//i, '')}`);
  const root = nas.share ? nas.url.slice(0, nas.url.indexOf('/', 'smb://'.length)) : nas.url;
  const out = await smbShares({ path: root, smb_user: str(b.user, 200), smb_pass: String(b.password ?? '').slice(0, 200) });
  if (out.login) return res.json(out);
  res.json({ shares: out.shares.map((x) => ({ ...x, url: `${root}/${x.name.replace(/%/g, '%25')}` })) });
});

/**
 * { url, user?, password? } — що в папці на NAS, щоб обрати потрібну, а не додавати всю спільну папку:
 * { url, dirs: [{ name, url }], videos, audios, photos, truncated } (videos, audios й photos — скільки таких файлів у самій папці)
 * або { login }, якщо справа в логіні.
 */
const MAX_DIRS = 500;
r.post('/device/library/nas/dirs', requireOwner, async (req, res) => {
  const b = req.body || {};
  const nas = parseSmb(str(b.url, 2000));
  if (!nas.share) fail(400, tr('Оберіть спільну папку на NAS'));
  const out = await smbPeek({ path: nas.url, smb_user: str(b.user, 200), smb_pass: String(b.password ?? '').slice(0, 200) });
  if (out.login) return res.json(out);
  const shown = out.list.filter((x) => !HIDDEN.test(x.name));
  const dirs = shown.filter((x) => x.dir).map((x) => x.name).sort(collator.compare);
  const count = (kind) => shown.filter((x) => !x.dir && EXT[kind].includes(extOf(x.name))).length;
  res.json({
    url: nas.url,
    dirs: dirs.slice(0, MAX_DIRS).map((name) => ({ name, url: `${nas.url}/${name.replace(/%/g, '%25')}` })),
    videos: count('video'),
    audios: count('audio'),
    photos: count('photo'),
    truncated: dirs.length > MAX_DIRS,
  });
});

r.delete('/device/library/:id', requireOwner, (req, res) => {
  const f = getFolder(req.params.id);
  // звідки взято пісні й відео в «Моїх» — забуваємо (самі вони лишаються): номер папки може дістатися новій,
  // і «Додати» з неї віддало б копію файлу зі старої папки з тим самим шляхом
  tx(() => {
    q.run('DELETE FROM disk_audios WHERE folder_id = ?', f.id);
    q.run('DELETE FROM disk_videos WHERE folder_id = ?', f.id);
    q.run('DELETE FROM disk_watch WHERE folder_id = ?', f.id);
    q.run('DELETE FROM library_folders WHERE id = ?', f.id);
  });
  if (f.kind === 'audio') forgetMusicFolder();
  res.json({ ok: true });
});

/** Перечитати папки з музикою зараз (нові пісні й так з’являються самі — раз на 6 годин). */
r.post('/device/library/rescan', requireOwner, (req, res) => {
  rescanMusic();
  res.json(musicState().scan);
});

export default r;

/* ---------- Файли: /library/<file|play|thumb>/<папка>/<шлях>?e=…&s=… ---------- */

export const libraryFiles = Router();

const sendOpts = { dotfiles: 'allow', acceptRanges: true, lastModified: true };

/** Оригінал з NAS — як sendFile: з Range (щоб відео перемотувалося), ETag і HEAD. */
async function sendNas(req, res, folder, rel) {
  const file = await openNasFile(folder, rel);
  res.set({
    'Accept-Ranges': 'bytes',
    'Cache-Control': 'private, max-age=3600',
    'Last-Modified': new Date(file.mtimeMs || 0).toUTCString(),
    ETag: `W/"${file.size.toString(16)}-${Math.floor(file.mtimeMs).toString(16)}"`,
  });
  res.type(extOf(rel) || 'bin');
  if (req.fresh) {
    file.close();
    return res.status(304).end();
  }
  let start = 0;
  let end = file.size - 1;
  const ranges = req.headers.range ? req.range(file.size, { combine: true }) : null;
  if (ranges === -1) {
    file.close();
    return res.status(416).set('Content-Range', `bytes */${file.size}`).end();
  }
  if (Array.isArray(ranges) && ranges.type === 'bytes' && ranges.length === 1) {
    ({ start, end } = ranges[0]);
    res.status(206).set('Content-Range', `bytes ${start}-${end}/${file.size}`);
  }
  res.set('Content-Length', String(file.size ? end - start + 1 : 0));
  if (req.method === 'HEAD' || !file.size) {
    file.close();
    return res.end();
  }
  // браузер перемотав чи закрив відео — потік закривається, а з ним і файл на NAS
  await pipeline(file.stream(start, end), res).catch(() => {});
}

libraryFiles.get('/:kind/:id/*rel', async (req, res, next) => {
  try {
    const { kind, id } = req.params;
    const rel = [].concat(req.params.rel).join('/');
    if (!['file', 'play', 'thumb', 'copy', 'stream', 'subs'].includes(kind)) return res.status(404).end();
    if (!checkSignature(kind, Number(id), rel, req.query.e, req.query.s)) {
      return res.status(403).type('text/plain; charset=utf-8').send(tr('Посилання застаріло — оновіть сторінку'));
    }
    // вбудований плеєр: потік з потрібної секунди та субтитри
    if (kind === 'stream') return await sendStream(req, res, getFolder(id), rel);
    if (kind === 'subs') return await sendSubs(req, res, getFolder(id), rel);
    if (kind === 'copy') {
      // готова копія для збереження офлайн — лише файл з кешу, на ім’я з ключа
      if (!/^[0-9a-f]{40}\.(mp4|m4a)$/.test(rel) || !fresh(path.join(CACHE_DIR, rel))) return res.status(404).end();
      res.set('Cache-Control', 'private, max-age=3600');
      return res.sendFile(path.join(CACHE_DIR, rel), { ...sendOpts, cacheControl: false }, (err) => {
        if (err && !res.headersSent) next(err);
      });
    }
    const folder = getFolder(id);
    if (kind === 'file' && isSmb(folder.path)) return await sendNas(req, res, folder, rel);
    let file;
    if (kind === 'file') file = await originalFile(folder, rel);
    else if (kind === 'thumb') file = await thumbFor(folder, rel);
    else if (folder.kind === 'photo') file = await photoJpeg(folder, rel, 'view');
    else if (folder.kind === 'video') file = await readyVideo(folder, rel);
    else file = await playableAudio(folder, rel, true);
    if (!file) return res.status(404).end();
    res.set('Cache-Control', `private, max-age=${kind === 'thumb' ? 7 * 86400 : 3600}`);
    res.sendFile(file, { ...sendOpts, cacheControl: false }, (err) => {
      if (err && !res.headersSent) next(err);
    });
  } catch (e) {
    if (e.status) return res.status(e.status).type('text/plain; charset=utf-8').send(e.message);
    next(e);
  }
});
