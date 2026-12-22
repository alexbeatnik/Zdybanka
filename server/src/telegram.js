/**
 * Новини з публічних Telegram-каналів — без акаунта й ключів.
 *
 * Раз на годину сервер читає веб-версію каналу (https://t.me/s/<канал>, там ~20 останніх постів),
 * і нові пости з’являються як дописи у спільноті цього каналу та на сторінці «Новини».
 * Пости, старші за TG_KEEP_DAYS днів, прибираються — крім тих, якими хтось поділився.
 * Відео з постами не завантажуються — лише обкладинка. Саме відео сервер забирає, коли його вмикають
 * (telegramVideo), і тримає, поки є пост; завелике для веб-версії Telegram дивляться в самому Telegram.
 *
 * На телефоні — лише через Wi‑Fi, якщо в адмінці не дозволено мобільний інтернет (повністю чи лише текст;
 * фото до дописів, завантажених без них, докачуються через Wi‑Fi).
 *
 * Галочка «Видаляти прочитані» (власник пристрою, у «Новинах»): прочитані пости — прогорнуті в «Новинах» чи
 * позначені «Позначити все прочитаним» — стираються з пристрою разом з фото й відео, для всіх його людей
 * (purgeRead). Знову вони не завантажаться: сервер бере з Telegram лише пости, новіші за вже бачені.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { config, UPLOAD_DIR, hostNetwork } from './config.js';
import { q, tx, getSetting, setSetting } from './db.js';
import { now, removeUpload, fail } from './util.js';
import { hashPassword } from './auth.js';
import { deletePost, systemAlbum } from './models.js';
import { mediaCaps, probe } from './media.js';
import { tr } from './i18n.js';

const UA = 'Mozilla/5.0 (compatible; Zdybanka-news/1.0; home social network)';
const POST_MAX = 10000;
const MAX_IMAGE = 15 * 1024 * 1024;
const MAX_VIDEO = 300 * 1024 * 1024;
const VIDEO_DIR = 'tgvideo';
/** Кінець тексту поста з відео (так його записує імпорт); застосунок замість нього показує кнопку «Дивитися». */
export const VIDEO_MARK = '▶ Відео — дивіться в Telegram'; // i18n-skip

export const USERNAME_RE = /^[A-Za-z][A-Za-z0-9_]{3,63}$/;

/** «@name», «t.me/name», «https://t.me/s/name/123» → «name». */
export function normalizeUsername(input) {
  let s = String(input || '').trim();
  const m = s.match(/(?:t(?:elegram)?\.me\/)(?:s\/)?([A-Za-z0-9_]+)/i);
  if (m) s = m[1];
  s = s.replace(/^@/, '');
  return USERNAME_RE.test(s) ? s : null;
}

/* ---------- Розбір сторінки ---------- */

const ENT = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', laquo: '«', raquo: '»', mdash: '—', ndash: '–', hellip: '…' };
const decode = (s) => s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (all, e) => {
  if (e[0] === '#') {
    const code = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
    return code <= 0x10ffff ? String.fromCodePoint(code) : all;
  }
  return ENT[e.toLowerCase()] ?? all;
});

/** Вміст <div class="cls…"> разом із вкладеними div. */
function innerDiv(html, cls) {
  const i = html.indexOf(`class="${cls}`);
  if (i < 0) return '';
  const start = html.indexOf('>', i) + 1;
  const re = /<div\b|<\/div>/g;
  re.lastIndex = start;
  let depth = 1;
  let m;
  while ((m = re.exec(html))) {
    depth += m[0] === '</div>' ? -1 : 1;
    if (!depth) return html.slice(start, m.index);
  }
  return html.slice(start);
}

/** HTML поста → звичайний текст (абзаци, емодзі й текст посилань зберігаються). */
function htmlToText(h) {
  return decode(
    h.replace(/<br\s*\/?>/gi, '\n')
      .replace(/<tg-spoiler[^>]*>([\s\S]*?)<\/tg-spoiler>/gi, '$1')
      .replace(/<[^>]+>/g, ''),
  ).replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim();
}

const bgUrl = (html, cls) => {
  const m = html.match(new RegExp(`class="${cls}[^"]*"[^>]*?background-image:url\\('([^']+)'\\)`));
  return m ? m[1] : null;
};

function parsePost(block) {
  const ref = block.match(/data-post="([^"/]+)\/(\d+)"/);
  if (!ref || /class="[^"]*service_message/.test(block)) return null;
  const time = block.match(/<time datetime="([^"]+)"/);
  // канал — посилання <a>, людина з прихованим профілем — <span>; закривний тег той самий, що й відкривний
  const forwarded = block.match(/<(a|span)\b[^>]*class="tgme_widget_message_forwarded_from_name"[^>]*>([\s\S]*?)<\/\1>/);
  return {
    id: Number(ref[2]),
    date: time ? Math.floor(Date.parse(time[1]) / 1000) : now(),
    text: htmlToText(innerDiv(block, 'tgme_widget_message_text js-message_text')),
    photo: bgUrl(block, 'tgme_widget_message_photo_wrap') || bgUrl(block, 'tgme_widget_message_video_thumb'),
    video: /class="tgme_widget_message_video_player/.test(block),
    forwarded: forwarded ? htmlToText(forwarded[2]) : '',
  };
}

export function parseChannel(html) {
  const title = html.match(/class="tgme_channel_info_header_title"[^>]*>([\s\S]*?)<\/div>/);
  const avatar = html.match(/class="tgme_channel_info_header">\s*<i class="tgme_page_photo_image[^"]*"[^>]*>\s*<img src="([^"]+)"/);
  return {
    title: title ? htmlToText(title[1]) : '',
    description: htmlToText(innerDiv(html, 'tgme_channel_info_description')),
    avatar: avatar ? avatar[1] : null,
    posts: html.split('<div class="tgme_widget_message_wrap').slice(1).map(parsePost).filter(Boolean),
  };
}

/* ---------- Мережа й файли ---------- */

async function fetchPage(username) {
  const r = await fetch(`${config.tgBase}/s/${username}`, {
    headers: { 'user-agent': UA, 'accept-language': 'uk,en;q=0.8' },
    redirect: 'manual',
    signal: AbortSignal.timeout(25000),
  });
  if (r.status >= 300 && r.status < 400) throw new Error(tr('канал не знайдено або він не публічний'));
  if (r.status !== 200) throw new Error(tr`Telegram відповів ${r.status}`);
  return r.text();
}

const IMAGE_EXT = { 'image/jpeg': '.jpg', 'image/png': '.png', 'image/webp': '.webp', 'image/gif': '.gif' };

/** Завантажити картинку з CDN Telegram у uploads/<dir>; повертає відносний шлях. */
async function download(url, dir) {
  if (!/^https:\/\/[a-z0-9.-]+\.(telesco\.pe|cdn-telegram\.org|t\.me|telegram\.org)\//i.test(url)) throw new Error(tr('чуже посилання'));
  const r = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(30000) });
  if (!r.ok) throw new Error(tr`картинка: ${r.status}`);
  const type = (r.headers.get('content-type') || '').split(';')[0].trim();
  const ext = IMAGE_EXT[type];
  if (!ext) throw new Error(tr`не картинка: ${type}`);
  const buf = Buffer.from(await r.arrayBuffer());
  if (buf.length > MAX_IMAGE) throw new Error(tr('картинка завелика'));
  const rel = `${dir}/${crypto.randomBytes(16).toString('hex')}${ext}`;
  fs.mkdirSync(path.join(UPLOAD_DIR, dir), { recursive: true });
  fs.writeFileSync(path.join(UPLOAD_DIR, rel), buf);
  return rel;
}

/* ---------- Службовий автор і спільноти каналів ---------- */

let botId = 0;

/** Службовий користувач «Telegram»: від його імені йдуть імпортовані дописи; увійти під ним не можна. */
export function botUser() {
  if (botId && q.get('SELECT 1 FROM users WHERE id = ? AND is_bot = 1', botId)) return botId;
  const row = q.get('SELECT id FROM users WHERE is_bot = 1 ORDER BY id LIMIT 1');
  if (row) return (botId = row.id);
  const login = q.get("SELECT 1 FROM users WHERE login = 'telegram'") ? `telegram_${crypto.randomBytes(3).toString('hex')}` : 'telegram';
  const t = now();
  botId = q.run(
    'INSERT INTO users(login, password_hash, first_name, last_name, is_bot, created_at, last_seen) VALUES (?, ?, ?, ?, 1, ?, 0)',
    login, hashPassword(crypto.randomBytes(32).toString('hex')), 'Telegram', 'новини', t, // i18n-skip
  ).id;
  return botId;
}

/* ---------- Wi‑Fi чи мобільний інтернет ---------- */

// Як телефон зараз у мережі (Wi‑Fi, мобільний інтернет чи ніяк) — hostNetwork() у config.js
export { hostNetwork };

/** Що можна через мобільний інтернет: off — нічого (типово), text — лише текст, full — повністю, з фото. */
export const MOBILE_MODES = ['off', 'text', 'full'];
export function mobileMode() {
  const m = getSetting('tg_mobile', 'off');
  return MOBILE_MODES.includes(m) ? m : 'off';
}

/** Прочитані новини стираються з пристрою (галочка «Видаляти прочитані»). */
export const deleteReadOn = () => getSetting('news_delete_read', '0') === '1';

/** Що можна завантажити зараз: 'full' — усе, 'text' — без фото, null — нічого (чекаємо на Wi‑Fi). */
function allowed() {
  const net = hostNetwork();
  if (net === null || net === 'wifi') return 'full';
  if (net === 'none') return null;
  const m = mobileMode();
  return m === 'off' ? null : m;
}
const rank = (a) => (a === 'full' ? 2 : a === 'text' ? 1 : 0);

async function savePhoto(url) {
  const file = await download(url, 'photos');
  return { file, size: await imageSize(file) };
}

function insertPhoto(bot, { file, size: [w, h] }, date) {
  const album = systemAlbum(bot, 'wall');
  return q.run('INSERT INTO photos(owner_id, album_id, file, width, height, created_at) VALUES (?, ?, ?, ?, ?, ?)', bot, album.id, file, w, h, date).id;
}

/**
 * Чи можна фото саме зараз: мережа могла змінитися посеред оновлення (Wi‑Fi зник — телефон перейшов на мобільний).
 * Перевіряємо перед кожним файлом; ні — запам’ятовуємо, що чекаємо кращої мережі.
 */
function mediaNow() {
  const a = allowed();
  if (a !== 'full') hold(rank(a));
  return a === 'full';
}

// допис лише з фото, а фото відкладено (мобільний інтернет): щоб він не був порожнім; з фото текст прибирається
const PHOTO_LATER = '📷 Фото завантажиться через Wi‑Fi'; // i18n-skip
const PHOTO_TG = '📷 Фото — дивіться в Telegram'; // i18n-skip
const WAIT_TRIES = 3;

/**
 * Відкладені фото (tg_photo_wait) — докачати. Адреса збережена, тож допис може вже зникнути зі сторінки каналу.
 * Фото, яке не далося WAIT_TRIES разів, лишаємо в Telegram.
 */
async function fillWaiting(bot) {
  for (const w of q.all('SELECT * FROM tg_photo_wait ORDER BY rowid LIMIT 500')) {
    if (!mediaNow()) return;
    const post = q.get('SELECT id, text, created_at, photo_id FROM posts WHERE ext_id = ?', w.ext_id);
    if (!post || post.photo_id) {
      q.run('DELETE FROM tg_photo_wait WHERE ext_id = ?', w.ext_id);
      continue;
    }
    let ph = null;
    try {
      ph = await savePhoto(w.url);
    } catch {}
    tx(() => {
      if (!ph) {
        if (w.tries + 1 < WAIT_TRIES) return q.run('UPDATE tg_photo_wait SET tries = tries + 1 WHERE ext_id = ?', w.ext_id);
        q.run('DELETE FROM tg_photo_wait WHERE ext_id = ?', w.ext_id);
        if (post.text === PHOTO_LATER) q.run('UPDATE posts SET text = ? WHERE id = ?', PHOTO_TG, post.id);
        return;
      }
      q.run('DELETE FROM tg_photo_wait WHERE ext_id = ?', w.ext_id);
      if (!q.get('SELECT 1 FROM posts WHERE id = ? AND photo_id IS NULL', post.id)) return removeUpload(ph.file);
      q.run('UPDATE posts SET photo_id = ?, text = ? WHERE id = ?', insertPhoto(bot, ph, post.created_at), post.text === PHOTO_LATER ? '' : post.text, post.id);
    });
  }
}

/**
 * Канал прибрали, поки його новини завантажувались (чи прибрали й додали знову — тоді в нього вже інша спільнота):
 * це завантаження нічого не записує, інакше воно відновило б спільноту й дописи прибраного каналу.
 */
class ChannelGone extends Error {
  constructor() {
    super(tr('канал прибрали, поки завантажувались його новини'));
    this.gone = true;
  }
}
/** Канал досі в списку й (якщо communityId дано) з тією самою спільнотою; ні — ChannelGone. */
function stillThere(ch, communityId) {
  const row = q.get('SELECT community_id FROM tg_channels WHERE username = ?', ch.username);
  if (!row || (communityId !== undefined && row.community_id !== communityId)) throw new ChannelGone();
}

async function ensureCommunity(ch, info, media = true) {
  const bot = botUser();
  let c = ch.community_id && q.get('SELECT * FROM communities WHERE id = ?', ch.community_id);
  const name = (info.title || ch.username).slice(0, 100);
  const about = tr`${info.description ? `${info.description}\n\n` : ''}Новини з Telegram-каналу @${ch.username}. Оновлюються щогодини, старі пости прибираються через ${config.tgKeepDays} дн.`;
  if (!c) {
    const t = now();
    const id = tx(() => {
      stillThere(ch);
      // інший імпорт цього каналу міг щойно створити спільноту — тоді беремо її, а не другу таку саму
      const have = q.val('SELECT community_id FROM tg_channels WHERE username = ?', ch.username);
      if (have && q.get('SELECT 1 FROM communities WHERE id = ?', have)) return have;
      const cid = q.run("INSERT INTO communities(name, description, kind, creator_id, created_at) VALUES (?, ?, 'channel', ?, ?)", name, about.slice(0, 5000), bot, t).id;
      q.run("INSERT INTO community_members(community_id, user_id, role, created_at) VALUES (?, ?, 'owner', ?)", cid, bot, t);
      q.run('UPDATE tg_channels SET community_id = ? WHERE username = ?', cid, ch.username);
      // хто підписався на цей канал на іншому своєму пристрої, поки тут його ще не було (p2p/channels.js)
      q.run(`INSERT OR IGNORE INTO community_members(community_id, user_id, role, created_at)
        SELECT ?, user_id, 'member', ? FROM p2p_tg WHERE username = ? AND added = 1 AND sub = 1`, cid, t, ch.username);
      return cid;
    });
    c = q.get('SELECT * FROM communities WHERE id = ?', id);
  } else if (c.name !== name) {
    q.run('UPDATE communities SET name = ? WHERE id = ?', name, c.id);
  }
  if (!c.avatar && info.avatar && media && mediaNow()) {
    let file = null;
    try {
      file = await download(info.avatar, 'avatars');
    } catch {}
    // поки аватар вантажився, спільноту могли прибрати разом з каналом
    if (file && !q.run('UPDATE communities SET avatar = ? WHERE id = ?', file, c.id).changes) removeUpload(file);
  }
  stillThere(ch, c.id);
  return c;
}

async function imageSize(rel) {
  if (!mediaCaps().ffmpeg) return [0, 0];
  try {
    const info = await probe(path.join(UPLOAD_DIR, rel));
    return info.video ? [info.video.width, info.video.height] : [0, 0];
  } catch {
    return [0, 0];
  }
}

/* ---------- Імпорт ---------- */

const importing = new Map(); // канал → оновлення, що вже йде: друге одночасне чекає на нього, а не дублює дописи

/** Оновити один канал; повертає кількість нових дописів. */
export function importChannel(username) {
  const key = String(username || '').toLowerCase();
  if (!importing.has(key)) importing.set(key, importOne(username).finally(() => importing.delete(key)));
  return importing.get(key);
}

async function importOne(username) {
  const ch = q.get('SELECT * FROM tg_channels WHERE username = ?', username);
  if (!ch) return 0;
  // через мобільний інтернет без дозволу — не ходимо зовсім; канал оновиться, щойно буде Wi‑Fi
  const allow = allowed();
  if (allow !== 'full') hold(rank(allow));
  if (!allow) return 0;
  let media = allow === 'full';
  try {
    const info = parseChannel(await fetchPage(ch.username));
    if (!info.title && !info.posts.length) throw new Error(tr('сторінка каналу порожня'));
    const c = await ensureCommunity(ch, info, media);
    const bot = botUser();
    const cutoff = now() - config.tgKeepDays * 86400;
    const key = ch.username.toLowerCase();
    let added = 0;
    let last = ch.last_post;
    for (const p of info.posts.sort((a, b) => a.id - b.id)) {
      last = Math.max(last, p.id);
      if (p.date < cutoff) continue;
      const ext = `tg:${key}/${p.id}`;
      if (p.id <= ch.last_post || q.get('SELECT 1 FROM posts WHERE ext_id = ?', ext)) continue;
      stillThere(ch, c.id); // не вантажити фото для каналу, якого вже немає
      let text = p.text;
      if (p.forwarded) text = tr`↪ Переслано від ${p.forwarded}\n\n${text}`;
      if (p.video) text = `${text}${text ? '\n\n' : ''}${VIDEO_MARK}`;
      if (!text.trim() && !p.photo) continue; // опитування, файли, стікери — пропускаємо
      let ph = null;
      if (p.photo && media && (media = mediaNow())) {
        try {
          ph = await savePhoto(p.photo);
        } catch {}
      }
      // лише текст (мобільний інтернет): адресу фото запам’ятовуємо й докачуємо через Wi‑Fi
      const later = !!p.photo && !media;
      if (later && !text.trim()) text = PHOTO_LATER;
      tx(() => {
        try {
          stillThere(ch, c.id);
        } catch (e) {
          removeUpload(ph?.file);
          throw e;
        }
        if (q.get('SELECT 1 FROM posts WHERE ext_id = ?', ext)) {
          removeUpload(ph?.file);
          return;
        }
        const photoId = ph ? insertPhoto(bot, ph, p.date) : null;
        q.run("INSERT INTO posts(author_id, owner_type, owner_id, text, photo_id, created_at, ext_id) VALUES (?, 'community', ?, ?, ?, ?, ?)",
          bot, c.id, text.slice(0, POST_MAX), photoId, p.date, ext);
        // Зберігаємо позицію разом з дописом, навіть якщо Android зупинить імпорт посеред каналу.
        q.run('UPDATE tg_channels SET last_post = MAX(last_post, ?) WHERE username = ?', p.id, ch.username);
        if (later) q.run('INSERT OR REPLACE INTO tg_photo_wait(ext_id, url, tries) VALUES (?, ?, 0)', ext, p.photo);
        added++;
      });
    }
    tx(() => {
      stillThere(ch, c.id); // у доданого знову каналу — свій last_post, старе завантаження його не чіпає
      q.run("UPDATE tg_channels SET title = ?, last_post = ?, checked_at = ?, last_error = '' WHERE username = ?", info.title || ch.title, last, now(), ch.username);
    });
    return added;
  } catch (e) {
    if (e.gone) return 0; // канал прибрали — і помилки нікому показувати (у доданого знову — свій стан)
    q.run('UPDATE tg_channels SET checked_at = ?, last_error = ? WHERE username = ?', now(), String(e.message || e).slice(0, 300), ch.username);
    throw e;
  }
}

/** Новину p, яку хтось зберіг у закладки чи поширив, не прибирає ні час, ні «Видаляти прочитані». */
const KEPT = `(EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id) OR EXISTS (SELECT 1 FROM posts r WHERE r.repost_id = p.id))`;

/** Стерти новини (рядки posts) разом з фото й відео; скільки стерто. */
function dropNews(posts) {
  if (!posts.length) return 0;
  tx(() => {
    posts.forEach(deletePost);
    // відкладені фото дописів, яких уже немає (прибрані тут чи разом з каналом)
    q.run('DELETE FROM tg_photo_wait WHERE NOT EXISTS (SELECT 1 FROM posts p WHERE p.ext_id = tg_photo_wait.ext_id)');
  });
  dropVideos();
  return posts.length;
}

export function clearTelegramPosts(channel) {
  return dropNews(q.all(`SELECT p.* FROM posts p WHERE p.ext_id LIKE 'tg:%' AND p.owner_type = 'community'
    AND (? = 0 OR p.owner_id = ?) AND NOT ${KEPT}`, channel, channel));
}

/** Прибрати старі імпортовані дописи, якими ніхто не поділився (і прочитані, якщо ввімкнено «Видаляти прочитані»). */
export function cleanupOld() {
  const cutoff = now() - config.tgKeepDays * 86400;
  return dropNews(q.all(`SELECT * FROM posts p WHERE p.ext_id LIKE 'tg:%' AND p.created_at < ? AND NOT ${KEPT}`, cutoff)) + purgeRead();
}

/**
 * «Видаляти прочитані» ввімкнено — стерти з пристрою новини, які хтось із його людей уже прочитав: прогорнув
 * у «Новинах» (news_seen) чи позначив прочитаними (news_read). Збережене в закладки й поширене лишається.
 * Сервер робить це, коли «Новини» відкривають знову, і під час щогодинного оновлення — а не одразу, щоб
 * щойно прогорнутий пост ще можна було, повернувшись, зберегти в закладки чи поширити. Скільки стерто.
 */
export function purgeRead() {
  if (!deleteReadOn()) return 0;
  return dropNews(q.all(`SELECT p.* FROM posts p WHERE p.ext_id LIKE 'tg:%' AND p.owner_type = 'community' AND NOT ${KEPT}
    AND (EXISTS (SELECT 1 FROM news_seen s WHERE s.post_id = p.id)
      OR EXISTS (SELECT 1 FROM news_read r WHERE r.channel_id = p.owner_id AND p.id <= r.last_id))`));
}

/** Увімкнути чи вимкнути «Видаляти прочитані»; уже прочитане стирається одразу. Скільки стерто. */
export function setDeleteRead(on) {
  setSetting('news_delete_read', on ? '1' : '0');
  return purgeRead();
}

/* ---------- Відео з постів ---------- */

const videoFile = (extId) => `${VIDEO_DIR}/${crypto.createHash('sha256').update(extId).digest('hex').slice(0, 32)}.mp4`;
const fetchingVideo = new Map(); // ext_id → завантаження, що вже йде

/**
 * Відео поста з Telegram — завантажити (якщо ще немає) і повернути відносний шлях у uploads.
 * Адреса відео в Telegram тимчасова, тож щоразу береться свіжа — зі сторінки самого поста.
 */
export async function telegramVideo(post) {
  const ref = String(post?.ext_id || '').match(/^tg:([a-z0-9_]+)\/(\d+)$/i);
  if (!ref || !String(post.text || '').endsWith(VIDEO_MARK)) fail(404, tr('У цьому дописі немає відео'));
  const rel = videoFile(post.ext_id);
  if (fs.existsSync(path.join(UPLOAD_DIR, rel))) return rel;
  if (!config.telegram) fail(409, tr('Новини з Telegram вимкнено на сервері'));
  if (!mediaNow()) fail(409, tr('Відео з Telegram завантажуються лише через Wi‑Fi — так налаштовано на цьому пристрої'));
  if (!fetchingVideo.has(post.ext_id)) {
    fetchingVideo.set(post.ext_id, saveVideo(ref[1], ref[2], rel, post.ext_id).finally(() => fetchingVideo.delete(post.ext_id)));
  }
  return fetchingVideo.get(post.ext_id);
}

async function saveVideo(channel, id, rel, extId) {
  const r = await fetch(`${config.tgBase}/${channel}/${id}?embed=1&mode=tme`, {
    headers: { 'user-agent': UA, 'accept-language': 'uk,en;q=0.8' }, redirect: 'manual', signal: AbortSignal.timeout(25000),
  });
  if (r.status !== 200) fail(502, tr('Telegram зараз не віддає цей пост — спробуйте трохи згодом'));
  const src = (await r.text()).match(/<video\b[^>]*\bsrc="([^"]+)"/);
  // відео, завелике для веб-версії Telegram, там без адреси — його дивляться лише в Telegram
  if (!src) fail(404, tr('Це відео завелике — його можна подивитися лише в Telegram'), { telegram: true });
  const url = decode(src[1]);
  if (!/^https:\/\/[a-z0-9.-]+\.(telesco\.pe|cdn-telegram\.org)\//i.test(url)) fail(502, tr('Telegram дав несподівану адресу відео'));
  const v = await fetch(url, { headers: { 'user-agent': UA }, signal: AbortSignal.timeout(10 * 60 * 1000) });
  if (!v.ok || !v.body) fail(502, tr`Telegram не віддав відео (${v.status})`);
  if (!/^video\/mp4\b/.test(v.headers.get('content-type') || '')) fail(502, tr('Telegram віддав не відео'));
  if (Number(v.headers.get('content-length')) > MAX_VIDEO) fail(413, tr('Відео завелике — подивіться його в Telegram'), { telegram: true });
  const full = path.join(UPLOAD_DIR, rel);
  const part = `${full}.part`;
  fs.mkdirSync(path.dirname(full), { recursive: true });
  let size = 0;
  try {
    await pipeline(Readable.fromWeb(v.body), async function* (src) {
      for await (const chunk of src) {
        size += chunk.length;
        if (size > MAX_VIDEO) fail(413, tr('Відео завелике — подивіться його в Telegram'), { telegram: true });
        yield chunk;
      }
    }, fs.createWriteStream(part));
  } catch (e) {
    fs.rmSync(part, { force: true });
    throw e;
  }
  // поки вантажилось, пост могли прибрати (разом з каналом чи як старий)
  if (!q.get('SELECT 1 FROM posts WHERE ext_id = ?', extId)) {
    fs.rmSync(part, { force: true });
    fail(404, tr('Допис уже прибрано'));
  }
  fs.renameSync(part, full);
  return rel;
}

/** Прибрати завантажені відео постів, яких уже немає. */
export function dropVideos() {
  const dir = path.join(UPLOAD_DIR, VIDEO_DIR);
  let names;
  try {
    names = fs.readdirSync(dir);
  } catch {
    return;
  }
  const keep = new Set(q.all("SELECT ext_id FROM posts WHERE ext_id LIKE 'tg:%' AND text LIKE ?", `%${VIDEO_MARK}`)
    .map((p) => path.basename(videoFile(p.ext_id))));
  for (const n of names) {
    if (keep.has(n) || (n.endsWith('.part') && fetchingVideo.size)) continue;
    fs.rmSync(path.join(dir, n), { force: true });
  }
}

/** Прибрати дописи каналу (крім поширених), сам канал і — якщо можна — його спільноту. */
export function removeChannel(username) {
  const ch = q.get('SELECT * FROM tg_channels WHERE username = ?', username);
  if (!ch) return false;
  tx(() => {
    q.run('DELETE FROM tg_channels WHERE username = ?', ch.username);
    if (!ch.community_id) return;
    const posts = q.all(
      `SELECT * FROM posts p WHERE p.owner_type = 'community' AND p.owner_id = ?
         AND NOT EXISTS (SELECT 1 FROM bookmarks b WHERE b.post_id = p.id)
       AND NOT EXISTS (SELECT 1 FROM posts r WHERE r.repost_id = p.id)`, ch.community_id,
    );
    posts.forEach(deletePost);
    if (!q.get("SELECT 1 FROM posts WHERE owner_type = 'community' AND owner_id = ?", ch.community_id)) {
      const c = q.get('SELECT avatar FROM communities WHERE id = ?', ch.community_id);
      q.run('DELETE FROM communities WHERE id = ?', ch.community_id);
      if (c) removeUpload(c.avatar);
    }
  });
  dropVideos();
  return true;
}

/* ---------- Розклад ---------- */

// held — що дозволила мережа, коли востаннє оновлювали не все (0 — нічого, 1 — лише текст); null — оновили все
const state = { running: false, last_run: 0, last_added: 0, last_removed: 0, held: null };
export const telegramState = () => {
  const { held, ...rest } = state;
  return {
    ...rest, enabled: config.telegram, interval_min: config.tgIntervalMin, keep_days: config.tgKeepDays,
    network: hostNetwork(), mobile: mobileMode(), delete_read: deleteReadOn(),
    waiting: held === 0 ? 'wifi' : held === 1 || q.get('SELECT 1 FROM tg_photo_wait') ? 'photos' : null,
  };
};
function hold(r) {
  state.held = state.held === null ? r : Math.min(state.held, r);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Оновити всі ввімкнені канали (по черзі, з паузою, щоб не смикати Telegram). */
export async function runAll() {
  if (state.running) return null;
  if (!allowed()) {
    hold(0);
    return { added: 0, removed: cleanupOld(), failed: 0, waiting: true };
  }
  state.running = true;
  state.held = null;
  let added = 0;
  let failed = 0;
  try {
    const list = q.all('SELECT username FROM tg_channels WHERE enabled = 1 ORDER BY added_at, username');
    for (const [i, { username }] of list.entries()) {
      if (i) await sleep(1500);
      try {
        const n = await importChannel(username);
        added += n;
      } catch (e) {
        failed++;
        console.error(`  [telegram] @${username}: ${e.message}`);
      }
    }
    if (q.get('SELECT 1 FROM tg_photo_wait') && mediaNow()) await fillWaiting(botUser());
    const removed = cleanupOld();
    Object.assign(state, { last_run: now(), last_added: added, last_removed: removed });
    if (list.length) console.log(tr`  [telegram] ${list.length} канал(ів): нових дописів ${added}, прибрано старих ${removed}${failed ? tr`, з помилкою ${failed}` : ''}`);
    return { added, removed, failed };
  } finally {
    state.running = false;
  }
}

const FRESH = 30; // секунд: канал, який щойно перевіряли, знову не смикаємо

/**
 * «Підвантажити нові» в «Новинах»: перевірити канал communityId (0 — усі) просто зараз, не чекаючи
 * щогодинного оновлення. По кілька каналів одночасно; ті, що перевіряли щойно, пропускаємо.
 * Повертає { added, failed } або { added: 0, wifi: true }, коли зараз можна лише через Wi‑Fi.
 */
export async function refreshNews(communityId = 0) {
  if (!allowed()) {
    hold(0);
    return { added: 0, failed: 0, wifi: true };
  }
  const queue = q.all(
    `SELECT username FROM tg_channels WHERE enabled = 1 AND checked_at <= ?${communityId ? ' AND community_id = ?' : ''}
     ORDER BY added_at, username`, now() - FRESH, ...(communityId ? [communityId] : []),
  );
  let added = 0;
  let failed = 0;
  const worker = async () => {
    for (let ch; (ch = queue.shift());) {
      try {
        // не «added += await …»: той вираз бере added ще до очікування, і паралельні обробники затирали б одне одного
        const n = await importChannel(ch.username);
        added += n;
      } catch (e) {
        failed++;
        console.error(`  [telegram] @${ch.username}: ${e.message}`);
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, queue.length) }, worker));
  return { added, failed };
}

export function startTelegram() {
  if (!config.telegram) {
    console.log(tr('  Новини з Telegram вимкнено (TELEGRAM=0).'));
    return;
  }
  const n = q.val('SELECT COUNT(*) FROM tg_channels WHERE enabled = 1');
  if (n) console.log(tr`  Новини з Telegram: ${n} канал(ів), оновлення кожні ${config.tgIntervalMin} хв.`);
  setTimeout(tick, 15 * 1000).unref();
  setInterval(tick, config.tgIntervalMin * 60 * 1000).unref();
  // телефон: з’явився Wi‑Fi (чи дозволили мобільний інтернет) — одразу докачати те, що відкладали
  if (config.hostNetwork) setInterval(networkChanged, 20 * 1000).unref();
}

const tick = () => runAll().catch((e) => console.error('  [telegram]', e.message));

/** Мережа чи дозвіл змінилися: якщо тепер можна більше, ніж минулого разу, — оновити зараз. */
export function networkChanged() {
  if (config.telegram && state.held !== null && !state.running && rank(allowed()) > state.held) tick();
}
