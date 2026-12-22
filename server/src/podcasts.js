/**
 * Подкасти — без облікових записів і ключів.
 *
 * Пошук — у відкритому каталозі Apple (itunes.apple.com/search): він знає адресу RSS-стрічки подкасту. Далі сервер читає
 * саму стрічку в автора, тож додати можна й подкаст, якого в каталозі немає, — за адресою стрічки.
 *
 * Звук випуску плеєр бере через цей сервер (episodeAudio): сайти подкастів часто не дозволяють слухати зі сторінок
 * інших сайтів, а так ще й не бачать пристроїв людей. Збережений випуск лежить в uploads/podcasts і грає без інтернету;
 * файл один на всіх, хто його зберіг, і зникає, коли його прибере останній з них.
 *
 * Стрічки оновлюються, коли людина відкриває «Подкасти» чи сам подкаст, а не за розкладом.
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { config, UPLOAD_DIR, hostNetwork } from './config.js';
import { q, tx } from './db.js';
import { now, fail, decode, mediaUrl, removeUpload } from './util.js';
import { emit } from './realtime.js';
import { ffmpegCaps } from './media.js';
import { ffmpeg, signedUrl } from './library.js';
import { outside, readAll, webUrl } from './outside.js';
import { langNow, tr } from './i18n.js';

const DIR = 'podcasts';
const MB = 1024 * 1024;
const MAX_FEED = 40 * MB;
const MAX_IMAGE = 15 * MB;
const MAX_EPISODE = 1024 * MB;
const KEEP_FREE = 300 * MB; // стільки місця на диску не займаємо
const MAX_EPISODES = 2000; // найновіших зі стрічки
const FRESH = 30 * 60; // стрічку, перевірену пізніше, знову не читаємо, с
const FORGET = 30 * 86400; // подкаст, який лише відкривали, забуваємо через стільки, с
const PARALLEL = 2;
const FEED_TIME = 90000;

/* ---------- Розбір стрічки ---------- */

const EXT = {
  'audio/mpeg': '.mp3', 'audio/mp3': '.mp3', 'audio/mpeg3': '.mp3', 'audio/x-mp3': '.mp3', 'audio/x-mpeg': '.mp3',
  'audio/mp4': '.m4a', 'audio/x-m4a': '.m4a', 'audio/m4a': '.m4a', 'audio/aac': '.aac', 'audio/aacp': '.aac',
  'audio/ogg': '.ogg', 'audio/vorbis': '.ogg', 'audio/opus': '.opus', 'audio/flac': '.flac', 'audio/wav': '.wav', 'audio/x-wav': '.wav',
};
const MIME = {
  '.mp3': 'audio/mpeg', '.m4a': 'audio/mp4', '.aac': 'audio/aac', '.ogg': 'audio/ogg', '.oga': 'audio/ogg', '.opus': 'audio/ogg', '.flac': 'audio/flac', '.wav': 'audio/wav',
};
const baseType = (v) => String(v || '').split(';')[0].trim().toLowerCase();
function urlExt(url) {
  try {
    const ext = path.extname(new URL(url).pathname).toLowerCase();
    return MIME[ext] ? ext : '';
  } catch {
    return '';
  }
}
const extOf = (type, url) => EXT[baseType(type)] || urlExt(url);

/** HTML опису → звичайний текст з абзацами. Без регулярних виразів на весь текст: опис пише хтось чужий. */
function plain(source, max) {
  const s = source.slice(0, max * 6);
  let out = '';
  for (let i = 0; i < s.length;) {
    const a = s.indexOf('<', i);
    const b = a < 0 ? -1 : s.indexOf('>', a);
    if (b < 0) {
      out += s.slice(i);
      break;
    }
    out += s.slice(i, a);
    if (/^<(br|\/p|\/li|\/div|\/h\d)\b/i.test(s.slice(a, a + 7))) out += '\n';
    i = b + 1;
  }
  const lines = decode(out).split('\n').map((l) => l.trim());
  return lines.filter((l, i) => l || (i && lines[i - 1])).join('\n').trim().slice(0, max);
}
const line = (s, max) => decode(s).replace(/\s/g, ' ').trim().slice(0, max);

/** «1:02:03», «62:03» чи «3723» → секунди. */
export function seconds(v) {
  const parts = String(v || '').trim().split(':');
  if (parts.length > 3 || !parts.every((p) => /^\d{1,7}(\.\d+)?$/.test(p))) return 0;
  return parts.reduce((sum, p) => sum * 60 + Number(p), 0);
}

const TAG = /([^\s=/<>"']+)\s{0,20}=\s{0,20}(?:"([^"]*)"|'([^']*)')/g;
const attrs = (tag) => Object.fromEntries([...tag.slice(0, 8000).matchAll(TAG)].map((m) => [m[1].toLowerCase(), decode(m[2] ?? m[3])]));

const CHANNEL = new Set(['title', 'description', 'link', 'itunes:author', 'itunes:summary']);
const ITEM = new Set(['title', 'itunes:title', 'description', 'content:encoded', 'itunes:summary', 'guid', 'pubdate', 'itunes:duration']);

/** Стрічка RSS → { title, author, about, site, image, items } або null, якщо це не подкаст. */
export function parseFeed(xml) {
  const channel = {};
  const items = [];
  const stack = [];
  let item = null;
  let buf = [];
  const close = (name) => {
    const at = stack.lastIndexOf(name);
    if (at < 0) return;
    const parent = stack[at - 1];
    if (name === 'item') {
      if (item?.url) items.push(item);
      item = null;
    } else if (item) {
      if (parent === 'item' && ITEM.has(name)) item[name] ??= buf.join('');
    } else if (parent === 'channel' && CHANNEL.has(name)) channel[name] ??= buf.join('');
    else if (parent === 'image' && name === 'url') channel.url ??= buf.join('');
    stack.length = at;
    buf = [];
  };
  for (let i = 0; ;) {
    const a = xml.indexOf('<', i);
    if (a < 0) break;
    if (a > i) buf.push(decode(xml.slice(i, a)));
    const skipTo = (end, from) => {
      const b = xml.indexOf(end, from);
      return b < 0 ? xml.length : b;
    };
    if (xml.startsWith('<![CDATA[', a)) {
      const b = skipTo(']]>', a + 9);
      buf.push(xml.slice(a + 9, b));
      i = b + 3;
    } else if (xml.startsWith('<!--', a)) i = skipTo('-->', a + 4) + 3;
    else if (xml[a + 1] === '?' || xml[a + 1] === '!') i = skipTo('>', a) + 1;
    else if (xml[a + 1] === '/') {
      const b = skipTo('>', a);
      close(xml.slice(a + 2, b).trim().toLowerCase());
      i = b + 1;
    } else {
      let b = a + 1;
      for (let quote = ''; b < xml.length; b++) { // «>» може бути й усередині значення в лапках
        const c = xml[b];
        if (quote) {
          if (c === quote) quote = '';
        } else if (c === '"' || c === "'") quote = c;
        else if (c === '>') break;
      }
      const tag = xml.slice(a + 1, b);
      const name = /^[^\s/]*/.exec(tag)[0].toLowerCase();
      if (name === 'item') item = {};
      else if (name === 'enclosure' && item && !item.url) {
        const e = attrs(tag);
        const type = baseType(e.type);
        if (/^https?:\/\//i.test(e.url || '') && e.url.length < 4000 && (type.startsWith('audio/') || urlExt(e.url))) Object.assign(item, { url: e.url, type });
      } else if (name === 'itunes:image' && !item) channel.cover ??= attrs(tag).href;
      if (stack.push(name) > 60) return null; // таких глибоких стрічок не буває
      buf = [];
      if (tag.endsWith('/')) close(name);
      i = b + 1;
    }
  }
  // Обірвана стрічка не повинна витіснити з бази випуски, до яких читання не дійшло.
  if (stack.length || !channel.title?.trim() || !items.length) return null;
  const seen = new Set();
  const t = now();
  return {
    title: line(channel.title, 300),
    author: line(channel['itunes:author'] || '', 300),
    about: plain(channel.description || channel['itunes:summary'] || '', 3000),
    site: /^https?:\/\//i.test(channel.link?.trim() || '') ? channel.link.trim().slice(0, 1000) : '',
    image: (channel.cover || channel.url || '').trim().slice(0, 2000),
    items: items.map((e) => ({
      guid: line(e.guid?.trim() || e.url, 1000),
      title: line(e.title || e['itunes:title'] || '', 500),
      about: plain(e.description || e['content:encoded'] || e['itunes:summary'] || '', 3000),
      url: e.url,
      type: e.type,
      duration: seconds(e['itunes:duration']),
      published_at: Math.max(0, Math.min(t, Math.floor(Date.parse(e.pubdate) / 1000) || 0)),
    })).filter((e) => !seen.has(e.guid) && seen.add(e.guid)).sort((x, y) => y.published_at - x.published_at).slice(0, MAX_EPISODES),
  };
}

/** Байти стрічки → текст: кодування — із заголовка відповіді чи з першого рядка XML. */
export function feedText(bytes, type = '') {
  const charset = /charset=["']?([\w-]+)/i.exec(type)?.[1] || /^[^>]*encoding=["']([\w-]+)/i.exec(bytes.subarray(0, 200).toString('latin1'))?.[1] || 'utf-8';
  try {
    return new TextDecoder(charset).decode(bytes);
  } catch {
    return bytes.toString('utf8');
  }
}

/* ---------- Каталог ---------- */

const searches = new Map(); // «країна запит» → { at, items }: каталог дозволяє небагато запитів за хвилину
const artwork = new Map(); // стрічка → обкладинка з каталогу: вона зручного розміру, а в стрічці буває на кілька мегабайтів

async function catalog(pathname, params) {
  const res = await outside(`${config.podcastSearch}/${pathname}?${new URLSearchParams(params)}`, { headers: { 'accept-encoding': 'gzip' }, signal: AbortSignal.timeout(FEED_TIME) });
  if (res.statusCode !== 200) {
    res.destroy();
    fail(502, tr('Каталог подкастів зараз не відповідає — спробуйте за хвилину'));
  }
  try {
    const { results } = JSON.parse((await readAll(res, 10 * MB)).toString('utf8'));
    return results.filter((r) => /^https?:\/\//i.test(r.feedUrl || ''));
  } catch {
    fail(502, tr('Каталог подкастів зараз не відповідає — спробуйте за хвилину'));
  }
}

export async function searchPodcasts(uid, term) {
  const country = langNow() === 'en' ? 'US' : 'UA';
  const key = `${country} ${term.toLowerCase()}`;
  let hit = searches.get(key);
  if (!hit || now() - hit.at > 3600) {
    const found = await catalog('search', { media: 'podcast', entity: 'podcast', limit: 40, country, term });
    const items = found.map((r) => {
      const image = [r.artworkUrl600, r.artworkUrl100].find((u) => /^https:\/\/[a-z0-9.-]+\.mzstatic\.com\//i.test(u || '')) || '';
      if (image) artwork.set(r.feedUrl, image);
      return { feed: r.feedUrl, title: line(String(r.collectionName || ''), 300), author: line(String(r.artistName || ''), 300), image, count: Number(r.trackCount) || 0 };
    });
    hit = { at: now(), items };
    searches.delete(key);
    searches.set(key, hit);
    if (searches.size > 200) searches.delete(searches.keys().next().value);
    while (artwork.size > 5000) artwork.delete(artwork.keys().next().value);
  }
  const mine = new Map(q.all('SELECT p.feed, p.id FROM podcast_subs s JOIN podcasts p ON p.id = s.podcast_id WHERE s.user_id = ?', uid).map((p) => [p.feed, p.id]));
  return hit.items.map((it) => ({ ...it, subscribed: mine.has(it.feed) }));
}

/* ---------- Стрічки ---------- */

const loading = new Map(); // адреса стрічки → читання, що вже йде

/** Відкрити подкаст за адресою стрічки або посиланням з Apple Podcasts; повертає його id. */
export async function openPodcast(input) {
  // деякі сайти дають посилання для програм: feed://…, feed:https://…, itpc://…
  let url = webUrl(String(input || '').trim().replace(/^feed:(?=https?:)/i, '').replace(/^(feed|itpc|podcast):\/\//i, 'https://')).href;
  const apple = /^https?:\/\/(?:podcasts|itunes)\.apple\.com\/.*\bid(\d+)/i.exec(url);
  if (apple) {
    const [found] = await catalog('lookup', { id: apple[1], entity: 'podcast' });
    if (!found) fail(404, tr('Цей подкаст доступний лише в Apple Podcasts'));
    url = webUrl(found.feedUrl).href;
  }
  const have = q.get('SELECT * FROM podcasts WHERE feed = ?', url);
  if (have) {
    await refreshPodcast(have).catch(() => {}); // причину видно на сторінці подкасту (error)
    return have.id;
  }
  return read(url, null);
}

/** Перечитати стрічку, якщо давно не перевіряли (force — будь-що). Повертає, чи є щось нове. */
export async function refreshPodcast(p, force = false) {
  if (!force && now() - p.checked_at < FRESH) return false;
  const newest = () => q.val('SELECT MAX(id) FROM podcast_episodes WHERE podcast_id = ?', p.id) || 0;
  const before = newest();
  try {
    await read(p.feed, p);
  } catch (e) {
    q.run('UPDATE podcasts SET error = ?, checked_at = ? WHERE id = ?', String(e.message).slice(0, 300), now(), p.id);
    throw e;
  }
  return newest() !== before;
}

function read(feed, p) {
  if (!loading.has(feed)) loading.set(feed, readFeed(feed, p).finally(() => loading.delete(feed)));
  return loading.get(feed);
}

async function readFeed(feed, p) {
  const headers = { accept: 'application/rss+xml, application/xml;q=0.9, */*;q=0.8', 'accept-encoding': 'gzip, br' };
  if (p?.etag) headers['if-none-match'] = p.etag;
  if (p?.modified) headers['if-modified-since'] = p.modified;
  const res = await outside(feed, { headers, signal: AbortSignal.timeout(FEED_TIME) });
  if (p && res.statusCode === 304) {
    res.destroy();
    q.run("UPDATE podcasts SET checked_at = ?, error = '' WHERE id = ?", now(), p.id);
    return p.id;
  }
  if (res.statusCode !== 200) {
    res.destroy();
    fail(502, tr`Сайт подкасту відповів ${res.statusCode}`);
  }
  const info = parseFeed(feedText(await readAll(res, MAX_FEED), res.headers['content-type']));
  if (!info) fail(422, tr('За цією адресою немає подкасту — потрібна адреса його RSS-стрічки'));
  const id = saveFeed(feed, info, res.headers);
  await saveCover(id, artwork.get(feed) || info.image).catch(() => {}); // без обкладинки подкаст так само грає
  return id;
}

function saveFeed(feed, info, headers) {
  const about = [info.title, info.author, info.about, info.site, String(headers.etag || '').slice(0, 300), String(headers['last-modified'] || '').slice(0, 100), now()];
  return tx(() => {
    q.run('INSERT OR IGNORE INTO podcasts(feed) VALUES (?)', feed);
    const id = q.val('SELECT id FROM podcasts WHERE feed = ?', feed);
    q.run("UPDATE podcasts SET title = ?, author = ?, about = ?, site = ?, etag = ?, modified = ?, checked_at = ?, error = '' WHERE id = ?", ...about, id);
    // від старих до нових: найновіший випуск має найбільший id
    for (const e of info.items.slice().reverse()) {
      q.run(`INSERT INTO podcast_episodes(podcast_id, guid, title, about, url, type, duration, published_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(podcast_id, guid) DO UPDATE SET title = excluded.title, about = excluded.about, url = excluded.url, type = excluded.type,
          duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE duration END, published_at = excluded.published_at`,
        id, e.guid, e.title || info.title, e.about, e.url, e.type, e.duration, e.published_at);
    }
    // чого в стрічці вже немає, послухати не вийде; збережене й почате лишаємо
    q.run(`DELETE FROM podcast_episodes WHERE podcast_id = ? AND guid NOT IN (SELECT value FROM json_each(?))
      AND id NOT IN (SELECT episode_id FROM podcast_saves) AND id NOT IN (SELECT episode_id FROM podcast_progress)`, id, JSON.stringify(info.items.map((e) => e.guid)));
    return id;
  });
}

/** Розширення картинки за першими байтами: ffmpeg отримує лише справжні картинки, хоч би що сказав сайт. */
function imageExt(b) {
  if (b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) return '.jpg';
  if (b.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) return '.png';
  if (b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WEBP') return '.webp';
  return '';
}

async function saveCover(id, image) {
  const p = q.get('SELECT image, cover FROM podcasts WHERE id = ?', id);
  if (!image || !p || (p.cover && p.image === image)) return;
  const res = await outside(image, { wait: 10000, signal: AbortSignal.timeout(20000) });
  if (res.statusCode !== 200) return res.destroy();
  const bytes = await readAll(res, MAX_IMAGE);
  const ext = imageExt(bytes);
  if (!ext) return;
  const name = crypto.randomBytes(16).toString('hex');
  let rel = `${DIR}/${name}${ext}`;
  fs.mkdirSync(path.join(UPLOAD_DIR, DIR), { recursive: true });
  await fs.promises.writeFile(path.join(UPLOAD_DIR, rel), bytes);
  if (ffmpegCaps().ffmpeg) {
    const small = `${DIR}/${name}s.jpg`;
    try {
      await ffmpeg(['-i', path.join(UPLOAD_DIR, rel), '-frames:v', '1', '-vf', "scale='min(600,iw)':-2", '-q:v', '4', path.join(UPLOAD_DIR, small)]);
      removeUpload(rel);
      rel = small;
    } catch {
      removeUpload(small);
    }
  }
  // поки вантажилась, подкаст могли прибрати
  if (q.run('UPDATE podcasts SET cover = ?, image = ? WHERE id = ?', rel, image, id).changes) removeUpload(p.cover);
  else removeUpload(rel);
}

const updating = new Set(); // люди, чиї підписки зараз оновлюються

/** Оновити підписки людини у фоні; є нові випуски — сказати її вікнам. На телефоні — лише через Wi‑Fi. */
export async function refreshSubs(uid) {
  if (updating.has(uid) || ['mobile', 'none'].includes(hostNetwork())) return;
  const list = q.all('SELECT p.* FROM podcast_subs s JOIN podcasts p ON p.id = s.podcast_id WHERE s.user_id = ? AND p.checked_at < ? ORDER BY p.checked_at', uid, now() - FRESH);
  if (!list.length) return;
  updating.add(uid);
  let news = false;
  try {
    const worker = async () => {
      for (let p = list.shift(); p; p = list.shift()) news = (await refreshPodcast(p).catch(() => false)) || news;
    };
    await Promise.all([worker(), worker(), worker()]);
  } finally {
    updating.delete(uid);
  }
  if (news) emit(uid, 'podcasts_updated');
}

/* ---------- Що бачить людина ---------- */

export function podcast(id) {
  const p = q.get('SELECT * FROM podcasts WHERE id = ?', id);
  if (!p) fail(404, tr('Подкаст не знайдено'));
  return p;
}
export function episode(id) {
  const e = q.get('SELECT * FROM podcast_episodes WHERE id = ?', id);
  if (!e) fail(404, tr('Випуск не знайдено'));
  return e;
}

export const serPodcast = (p, uid) => ({
  id: p.id, title: p.title, author: p.author, about: p.about, site: p.site, feed: p.feed, cover: mediaUrl(p.cover), error: p.error,
  subscribed: !!q.get('SELECT 1 FROM podcast_subs WHERE user_id = ? AND podcast_id = ?', uid, p.id),
});

function saveState(e) {
  if (!e.mine) return { save: '' };
  if (e.file) return { save: 'saved', size: e.size };
  if (failed.has(e.id)) return { save: 'failed', error: failed.get(e.id) };
  const job = jobs.get(e.id);
  return { save: 'saving', loaded: job?.loaded || 0, total: job?.total || 0 };
}

/** Випуск — такий, як трек для плеєра (player.js): id рядком, щоб не сплутати з піснею з «Музики». */
const serEpisode = (e) => ({
  id: `p${e.id}`, episode: e.id, podcast: e.podcast_id, title: e.title, artist: e.podcast, cover: mediaUrl(e.cover), about: e.about,
  url: signedUrl('podcast', 0, String(e.id)), href: `#/podcast/${e.podcast_id}`, duration: e.duration || e.heard || 0, published_at: e.published_at,
  resume_at: e.done ? 0 : e.position || 0, done: !!e.done, size: 0, ...saveState(e),
});

/** Випуски для людини: where і order — частини SQL (e — випуск, p — подкаст, s — збережене нею, g — де зупинилася). */
export function episodes(uid, where, order, args = [], { limit = 50, offset = 0 } = {}) {
  return q.all(`SELECT e.*, p.title AS podcast, p.cover, s.user_id IS NOT NULL AS mine, g.position, g.duration AS heard, g.done
    FROM podcast_episodes e JOIN podcasts p ON p.id = e.podcast_id
    LEFT JOIN podcast_saves s ON s.episode_id = e.id AND s.user_id = ?
    LEFT JOIN podcast_progress g ON g.episode_id = e.id AND g.user_id = ?
    WHERE ${where} ORDER BY ${order} LIMIT ? OFFSET ?`, uid, uid, ...args, limit, offset).map(serEpisode);
}

/** Де людина зупинилася. Дослухане (лишилося менше ніж 15 с) — прослухане й наступного разу почнеться спочатку. */
export function setProgress(uid, id, { position: at, duration: total = 0, done }) {
  episode(id);
  if (!Number.isFinite(at) || at < 0 || at > 1e6 || !Number.isFinite(total) || total < 0 || total > 1e6 ||
      (done !== undefined && typeof done !== 'boolean')) fail(400, tr('Некоректна позиція'));
  const over = done ?? (total > 0 && at >= total - Math.min(15, total / 10));
  q.run(`INSERT INTO podcast_progress(user_id, episode_id, position, duration, done, updated_at) VALUES (?, ?, ?, ?, ?, ?)
    ON CONFLICT(user_id, episode_id) DO UPDATE SET position = excluded.position, duration = CASE WHEN excluded.duration > 0 THEN excluded.duration ELSE duration END,
      done = excluded.done, updated_at = excluded.updated_at`, uid, id, over ? 0 : at, total, over, now());
  return { position: over ? 0 : at, done: over };
}

/* ---------- Збереження ---------- */

const jobs = new Map(); // id випуску → { loaded, total, ctl }: у черзі чи завантажується
const waiting = new Set(); // id в порядку запитів; скасований випуск можна поставити в чергу заново
const failed = new Map(); // id випуску → чому не вийшло (до наступної спроби)
let running = 0;

const savers = (id) => q.all('SELECT user_id FROM podcast_saves WHERE episode_id = ?', id).map((s) => s.user_id);
function tell(id, state) {
  for (const uid of savers(id)) emit(uid, 'podcast_save', { id, ...state });
}

function start(id) {
  if (jobs.has(id)) return;
  failed.delete(id);
  jobs.set(id, { loaded: 0, total: 0, ctl: new AbortController() });
  waiting.add(id);
  pump();
}

function pump() {
  while (running < PARALLEL && waiting.size) {
    const id = waiting.values().next().value;
    waiting.delete(id);
    const job = jobs.get(id);
    if (!job) continue;
    running++;
    fetchEpisode(id, job).then((size) => {
      if (jobs.get(id) === job) jobs.delete(id);
      if (size) tell(id, { save: 'saved', size });
    }, (e) => {
      if (jobs.get(id) !== job) return; // передумали зберігати
      jobs.delete(id);
      failed.set(id, e.message);
      tell(id, { save: 'failed', error: e.message });
    }).finally(() => {
      running--;
      pump();
    });
  }
}

async function fetchEpisode(id, job) {
  const e = q.get('SELECT * FROM podcast_episodes WHERE id = ?', id);
  if (!e || e.file) return e?.size;
  const res = await outside(e.url, { headers: { 'accept-encoding': 'identity' }, signal: job.ctl.signal });
  const type = baseType(res.headers['content-type']);
  if (res.statusCode !== 200 || /^(text|image)\/|json|xml/.test(type)) {
    res.destroy();
    fail(502, res.statusCode === 200 ? tr('Сайт подкасту віддав не звук') : tr`Сайт подкасту відповів ${res.statusCode}`);
  }
  job.total = Number(res.headers['content-length']) || 0;
  const dir = path.join(UPLOAD_DIR, DIR);
  fs.mkdirSync(dir, { recursive: true });
  const disk = fs.statfsSync(dir);
  let problem = null;
  if (job.total > MAX_EPISODE) problem = () => fail(413, tr('Випуск завеликий'));
  else if (disk.bavail * disk.bsize - job.total < KEEP_FREE) problem = () => fail(507, tr('На диску замало місця'));
  if (problem) {
    res.destroy();
    problem();
  }
  const rel = `${DIR}/${crypto.randomBytes(16).toString('hex')}${EXT[type] || extOf(e.type, e.url) || '.mp3'}`;
  const full = path.join(UPLOAD_DIR, rel);
  const part = `${full}.part`;
  let told = 0;
  try {
    await pipeline(res, async function* (src) {
      for await (const chunk of src) {
        job.loaded += chunk.length;
        if (job.loaded > MAX_EPISODE) fail(413, tr('Випуск завеликий'));
        if (Date.now() - told > 700) {
          told = Date.now();
          tell(id, { save: 'saving', loaded: job.loaded, total: job.total });
        }
        yield chunk;
      }
    }, fs.createWriteStream(part), { signal: job.ctl.signal });
    if (!job.loaded) fail(502, tr('Сайт подкасту віддав порожній файл'));
    fs.renameSync(part, full);
  } catch (err) {
    fs.rmSync(part, { force: true });
    if (err.status || job.ctl.signal.aborted) throw err;
    console.error(tr`  [подкасти] випуск ${id}: ${err.message}`);
    fail(502, tr('Завантаження обірвалося — спробуйте ще раз'));
  }
  if (!savers(id).length || !q.run('UPDATE podcast_episodes SET file = ?, size = ? WHERE id = ?', rel, job.loaded, id).changes) {
    removeUpload(rel);
    return 0;
  }
  return job.loaded;
}

export function saveEpisode(uid, id) {
  const e = episode(id);
  q.run('INSERT OR IGNORE INTO podcast_saves(user_id, episode_id, created_at) VALUES (?, ?, ?)', uid, id, now());
  if (!e.file) start(id);
  return saveState({ ...e, mine: true });
}

export function unsaveEpisode(uid, id) {
  episode(id);
  q.run('DELETE FROM podcast_saves WHERE user_id = ? AND episode_id = ?', uid, id);
  dropUnsaved(id);
}

/** Прибрати файл випуску (чи зупинити завантаження), якщо він уже нікому не потрібен. */
function dropUnsaved(id) {
  if (savers(id).length) return;
  const job = jobs.get(id);
  waiting.delete(id);
  jobs.delete(id);
  failed.delete(id);
  job?.ctl.abort();
  const file = q.val('SELECT file FROM podcast_episodes WHERE id = ?', id);
  if (!file) return;
  q.run('UPDATE podcast_episodes SET file = NULL, size = 0 WHERE id = ?', id);
  removeUpload(file);
}

/** Прибрати зайве: файли випусків, які вже ніхто не зберігає, і подкасти, які лише колись відкривали. */
export function sweepPodcasts() {
  for (const id of jobs.keys()) dropUnsaved(id);
  for (const e of q.all('SELECT id FROM podcast_episodes WHERE file IS NOT NULL AND id NOT IN (SELECT episode_id FROM podcast_saves)')) dropUnsaved(e.id);
  for (const p of q.all(`SELECT id, cover FROM podcasts p WHERE checked_at < ? AND NOT EXISTS (SELECT 1 FROM podcast_subs s WHERE s.podcast_id = p.id)
    AND NOT EXISTS (SELECT 1 FROM podcast_episodes e JOIN podcast_saves s ON s.episode_id = e.id WHERE e.podcast_id = p.id)
    AND NOT EXISTS (SELECT 1 FROM podcast_episodes e JOIN podcast_progress g ON g.episode_id = e.id WHERE e.podcast_id = p.id AND g.updated_at > ?)`, now() - FORGET, now() - FORGET)) {
    q.run('DELETE FROM podcasts WHERE id = ?', p.id);
    removeUpload(p.cover);
  }
}

/** Незавершене до перезапуску — продовжити; на телефоні через мобільний інтернет самі не завантажуємо. */
function resumeSaves() {
  if (['mobile', 'none'].includes(hostNetwork())) return;
  for (const e of q.all('SELECT DISTINCT e.id FROM podcast_episodes e JOIN podcast_saves s ON s.episode_id = e.id WHERE e.file IS NULL')) {
    if (!failed.has(e.id)) start(e.id);
  }
}

export function startPodcasts() {
  if (!config.podcasts) return;
  sweepPodcasts();
  resumeSaves();
  setInterval(resumeSaves, 5 * 60 * 1000).unref();
}

/* ---------- Звук ---------- */

/** Відкрити звук випуску на сайті подкасту, з місця, яке просить плеєр (Range). */
export async function openAudio(e, range, signal) {
  const res = await outside(e.url, { headers: { 'accept-encoding': 'identity', ...(range && { range }) }, idle: 0, signal });
  const type = baseType(res.headers['content-type']);
  if (![200, 206, 416].includes(res.statusCode) || (res.statusCode !== 416 && /^(text|image)\/|json|xml/.test(type))) {
    res.destroy();
    fail(502, tr`Сайт подкасту не віддав звук (${res.statusCode})`);
  }
  // свій тип, а не той, що назвав сайт: сторінка чужого сайту з нашої адреси відкритися не має
  return { res, type: type.startsWith('audio/') && /^audio\/[\w.+-]+$/.test(type) ? type : MIME[extOf(e.type, e.url)] || 'audio/mpeg' };
}
