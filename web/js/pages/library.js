// Вкладка «Диск» у розділах «Відео», «Музика» й «Фото»: папки на комп’ютері-сервері — його власний диск, USB чи мережевий.
// Папок кожного виду може бути скільки завгодно: «Фільми», «Мультики», «Музика тата»…
// Музику видно одним списком з усіх папок (сервер складає його сам) або папками, як відео.
import { bindVideoPlayer } from '../components/video-player.js';
import { continueBar, continueTo, playContinued, takeContinuation } from '../components/next-episode.js';
import { get, post, del, media, on } from '../api.js';
import { html, $, action, setTitle, crumbs, fsize, fdur, pl, busy, toast } from '../ui.js';
import { icon } from '../icons.js';
import * as player from '../player.js';
import * as off from '../offline.js';
import { dockedPage } from '../videodock.js';
import { playStream, streamCaps, showSubs } from '../streamplayer.js';
import { forgetDiskPlace } from '../lastplace.js';
import { me } from '../state.js';
import { lazyRows } from '../rows.js';
import { reload } from '../router.js';
import { connectDirect } from '../components/disk-direct.js';
import { tr } from '../i18n.js';

// кадр-обкладинку не вдалося зробити (файл пошкоджений тощо) — лишається заглушка, а не зламана картинка
document.addEventListener('error', (e) => {
  if (e.target.matches?.('.vc_thumb img, .disk_photo img')) e.target.remove();
}, true);

let folderCache = null;
/** Підключені папки потрібного виду (на хвилину запам’ятовуються, щоб вкладки не смикали сервер). */
export async function diskFolders(kind) {
  if (!folderCache || Date.now() - folderCache.at > 60000) folderCache = { at: Date.now(), items: (await get('/library')).items };
  return folderCache.items.filter((f) => f.kind === kind);
}
/** Після змін у налаштуваннях. */
export const forgetDiskFolders = () => { folderCache = null; };

// фото — у розділі «Фото», а він починається альбомами людини: #/albums/<її номер>
const TAB = { video: '#/videos?tab=disk', audio: '#/audio?tab=disk', get photo() { return `#/albums/${me()?.id || 0}?tab=disk`; } };
/** Корінь перегляду папками (для музики вкладка «Диск» спершу показує загальний список). */
const ROOT = { video: TAB.video, audio: `${TAB.audio}&view=folders`, get photo() { return TAB.photo; } };
export const dirHref = (kind, fid, p = '') => `${TAB[kind]}${fid ? `&f=${fid}` : ''}${p ? `&path=${encodeURIComponent(p)}` : ''}`;
export const videoHref = (fid, p) => `#/disk/video?f=${fid}&path=${encodeURIComponent(p)}`;
const videoRes = () => window.SERVER_INFO?.compression?.video_res || 360;

/* ---------- Назад / вперед по папках ---------- */
// Кнопки ходять історією браузера, тож працюють заодно з кнопками браузера, мишки й жестами.
// Щоб знати, чи є куди йти, кожна сторінка «Диска» мітить свій запис в історії:
// { disk: номер кроку, dsid: прогулянка }. Прогулянка — сторінки «Диска» одна за одною, без інших між ними.
let continueAt = ''; // Одноразове продовження відтворення при переході всередині папки.
const WALKS = 'zd_disk_walks'; // sessionStorage: прогулянка → номер останнього кроку
let step = null; // { kind, sid, pos, last } — відкрита зараз сторінка «Диска»

function diskKind(path, query) {
  if (path === '/disk/video') return 'video';
  if (query.tab !== 'disk') return '';
  return path === '/videos' ? 'video' : path === '/audio' ? 'audio' : path.startsWith('/albums/') ? 'photo' : '';
}

function readWalks() {
  try {
    return JSON.parse(sessionStorage.getItem(WALKS)) || {};
  } catch {
    return {};
  }
}

// Подія route приходить до того, як сторінка почне завантажуватися, тож запис в історії — саме цієї сторінки.
on('route', ({ path, query }) => {
  if (location.hash !== continueAt) continueAt = '';
  clearTimeout(scanTimer);
  const kind = diskKind(path, query);
  const prev = step;
  step = null;
  if (!kind) return;
  const walks = readWalks();
  const st = history.state && typeof history.state === 'object' ? history.state : {};
  let { disk: pos, dsid: sid } = st;
  if (typeof pos !== 'number' || typeof sid !== 'string') {
    // новий крок: продовжує прогулянку, якщо щойно була сторінка «Диска» того ж розділу
    if (prev && prev.kind === kind) {
      sid = prev.sid;
      pos = prev.pos + 1;
    } else {
      sid = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
      pos = 0;
    }
    walks[sid] = pos; // кроки «вперед», якщо були, браузер щойно забув
    history.replaceState({ ...st, disk: pos, dsid: sid }, '', location.href);
    const keep = Object.keys(walks).slice(-20);
    try {
      sessionStorage.setItem(WALKS, JSON.stringify(Object.fromEntries(keep.map((k) => [k, walks[k]]))));
    } catch {}
  }
  step = { kind, sid, pos, last: Math.max(pos, walks[sid] ?? pos) };
});

function navButtons() {
  const back = step && step.pos > 0;
  const fwd = step && step.pos < step.last;
  return html`<span class="disk_nav">
    <button type="button" class="icon_btn small" data-act="disk-back" title="Назад" aria-label="Назад"${back ? '' : html` disabled`}>${icon('chevron-left', 18)}</button>
    <button type="button" class="icon_btn small" data-act="disk-forward" title="Вперед" aria-label="Вперед"${fwd ? '' : html` disabled`}>${icon('chevron-right', 18)}</button>
  </span>`;
}

action('disk-back', () => history.back());
action('disk-forward', () => history.forward());

/** Шлях над вмістом: ‹ › Диск / Фільми / Мультики / … */
function diskCrumbs(kind, folders, data) {
  const parts = [];
  if (folders.length > 1) parts.push([ROOT[kind], tr('Диск')]);
  parts.push(data.crumbs.length ? [dirHref(kind, data.folder.id), data.folder.name] : html`<b>${data.folder.name}</b>`);
  data.crumbs.forEach((c, i) => parts.push(i === data.crumbs.length - 1 ? html`<b>${c.name}</b>` : [dirHref(kind, data.folder.id, c.path), c.name]));
  return html`<div class="disk_crumbs">${navButtons()}${icon('server', 16)}${crumbs(parts)}</div>`;
}

const dirGrid = (kind, data) => (data.dirs.length
  ? html`<div class="disk_dirs">${data.dirs.map((d) => html`<a class="disk_dir" href="${dirHref(kind, data.folder.id, d.path)}">${icon('folder', 20)}<span>${d.name}</span></a>`)}</div>`
  : '');

function folderTiles(kind, folders) {
  return html`<div class="disk_crumbs">${navButtons()}${icon('server', 16)}<b>Диск</b></div>
    <div class="disk_dirs disk_roots">${folders.map((f) => html`
    <a class="disk_dir" href="${dirHref(kind, f.id)}">${icon('server', 20)}<span>${f.name}</span></a>`)}</div>`;
}

let diskTracks = [];

/** Перемикач для музики: усі треки одним списком чи папки. */
const views = (kind, active) => (kind !== 'audio' ? '' : html`
  <div class="disk_views" role="group" aria-label="Як показати музику з диска">
    <a href="${TAB.audio}" class="${active === 'list' ? 'on' : ''}"${active === 'list' ? html` aria-current="page"` : ''}>${icon('music', 16)}Усі треки</a>
    <a href="${ROOT.audio}" class="${active === 'folders' ? 'on' : ''}"${active === 'folders' ? html` aria-current="page"` : ''}>${icon('folder', 16)}Папки</a>
  </div>`);

/* ---------- Історія перегляду відео ---------- */

/** На обкладинці: досмотрено за останні 30 днів — позначка (давніше — нічого), почато — смужка, скільки переглянуто. */
function watchMark(w) {
  if (!w) return '';
  if (w.done) return w.seen ? html`<span class="video_badge seen_badge">${icon('check', 12)}переглянуто</span>` : '';
  const pct = w.duration ? Math.min(100, Math.round((w.position / w.duration) * 100)) : 0;
  return html`<span class="vc_progress" aria-hidden="true"><i style="width:${pct}%"></i></span>`;
}

/** «Продовжити перегляд»: недодивлене з того самого місця й наступне в папці після досмотреного. */
export async function continueRow() {
  let items = [];
  try {
    items = (await get('/library/continue')).items;
  } catch {}
  if (!items.length) return '';
  return html`<section class="disk_continue" aria-label="Продовжити перегляд">
    <h3>${icon('clock', 18)}Продовжити перегляд</h3>
    <div class="video_grid disk_videos">${items.map((it) => html`
      <div class="dc_item">
        <a class="video_card disk_card" href="${videoHref(it.folder.id, it.path)}" data-play>
          <span class="vc_thumb"><span class="no_thumb"></span>${it.thumb ? html`<img src="${media(it.thumb)}" alt="" loading="lazy">` : ''}<span class="play_ico"></span>
            ${it.after ? html`<span class="video_badge">${icon('next', 12)}далі в папці</span>` : watchMark(it)}</span>
          <span class="vc_title">${it.title}</span>
          <span class="vc_meta">${it.after ? tr`після «${it.after}»` : tr`залишилося ${fdur(it.duration - it.position)}`} · ${[it.folder.name, it.dir].filter(Boolean).join(' / ')}</span>
        </a>
        <button type="button" class="icon_btn dc_forget" data-act="disk-forget" data-f="${it.folder.id}" data-path="${it.entry}" title="Прибрати з «Продовжити перегляд»" aria-label="Прибрати «${it.title}» з «Продовжити перегляд»">${icon('x', 16)}</button>
      </div>`)}</div>
  </section>`;
}

action('disk-forget', async (el) => {
  await del(`/library/${el.dataset.f}/progress`, { path: el.dataset.path });
  const section = el.closest('.disk_continue');
  el.closest('.dc_item').remove();
  if (section && !section.querySelector('.dc_item')) section.remove();
});

/**
 * Плеєр повідомляє серверу, де людина зупинилася: раз на 10 секунд перегляду, на паузі й наприкінці.
 * Повертає функцію «відео переглянуто» (length — довжина від сервера, якщо плеєр своєї ще не знає).
 */
function trackWatch(v, fid, rel, next, length) {
  let sent = -100;
  let finished = false; // позначено переглянутим — пауза під час переходу вже не повертає старе місце
  const send = (position, duration) => {
    post(`/library/${fid}/progress`, { path: rel, position, duration, next }).catch(() => {});
  };
  const save = (force) => {
    const d = v.duration;
    if (finished || !Number.isFinite(d) || d <= 0) return;
    const t = v.currentTime;
    if (!force && Math.abs(t - sent) < 10) return;
    sent = t;
    send(t, d);
  };
  v.addEventListener('timeupdate', () => {
    if (!v.paused) save(false);
  });
  v.addEventListener('pause', () => save(true));
  v.addEventListener('ended', () => save(true));
  return () => {
    const d = Number.isFinite(v.duration) ? v.duration : length;
    if (!(d > 0)) return;
    finished = true;
    send(d, d);
  };
}

action('disk-direct', (el) => connectDirect(el.dataset.id, reload));

action('disk-restart', (el) => {
  const v = $('#page_body .vp_player video');
  if (v) {
    v.currentTime = 0;
    v.play().catch(() => {});
  }
  el.closest('.disk_resume')?.remove();
});

/**
 * Фото з диска — сітка мініатюр; натиснули — перегляд на весь екран (lightbox у photo-viewer.js) з переходом
 * між фото папки й кнопкою «Оригінал». HEIC чи TIFF, які без ffmpeg ні показати, ні зменшити, — лише завантажити.
 */
function photoGrid(files) {
  if (!files.length) return '';
  return html`<div class="muted disk_photo_count">${pl(files.length, 'фото', 'фото', 'фото')}</div>
    <div class="disk_photos" data-photo-group>${lazyRows(files, (f) => (f.url
      ? html`<a role="button" tabindex="0" class="disk_photo" data-act="photo-zoom" data-src="${media(f.url)}" data-orig="${media(f.orig)}" data-caption="${f.name}" title="${f.name}" aria-label="Відкрити фото ${f.name}">
          <span class="no_thumb"></span>${f.thumb ? html`<img src="${media(f.thumb)}" alt="" loading="lazy">` : ''}</a>`
      : html`<a class="disk_photo disk_photo_raw" href="${media(f.orig)}" download="${f.name}" title="${f.name}" aria-label="Завантажити ${f.name}">
          <span class="no_thumb"></span><span class="disk_photo_ext">${f.ext.toUpperCase()}</span></a>`), { first: 72 })}</div>`;
}

/** Вміст вкладки «Диск»: уся музика списком, список папок або вміст однієї з них. */
export async function diskView(kind, query) {
  const folders = await diskFolders(kind);
  const what = { video: tr('відео'), audio: tr('музикою'), photo: tr('фото') }[kind];
  if (!folders.length) {
    return html`<div class="empty empty_big">${icon('server', 44)}<b>Папок з диска ще немає</b>Додайте папку з ${what} в налаштуваннях, на вкладці «Цей пристрій».</div>`;
  }
  if (kind === 'audio' && query.view !== 'folders' && !query.f && !query.path) return trackList(query);
  const folder = folders.find((f) => f.id === Number(query.f)) || (folders.length === 1 ? folders[0] : null);
  // на початку «Диска» — що людина недодивилася
  const top = kind === 'video' && !query.path && (!query.f || folders.length === 1) ? await continueRow() : '';
  if (!folder) return html`${views(kind, 'folders')}${top}${folderTiles(kind, folders)}`;

  let data;
  try {
    data = await get(`/library/${folder.id}/browse`, { path: query.path || '' });
  } catch (e) {
    if (e.status === 404) forgetDiskPlace(kind); // папки вже немає — наступного разу «Диск» почнеться спочатку
    return html`${views(kind, 'folders')}<div class="disk_crumbs">${navButtons()}${icon('server', 16)}${crumbs(folders.length > 1 ? [[ROOT[kind], tr('Диск')], html`<b>${folder.name}</b>`] : [html`<b>${folder.name}</b>`])}</div>
      <div class="empty empty_big">${icon('server', 44)}<b>Не вдалося відкрити папку</b>${e.message}${e.status === 404 ? ''
        : html`<span class="disk_fix">${e.data?.system ? html`<a role="button" tabindex="0" class="btn btn_small" data-act="disk-direct" data-id="${folder.id}">${icon('wifi', 15)} Підключати напряму</a>` : ''}
          <a role="button" tabindex="0" class="btn btn_small${e.data?.system ? ' btn_gray' : ''}" data-act="route-retry">Спробувати ще раз</a></span>`}</div>`;
  }
  // серіал у папці: кнопка вмикає серію, на якій зупинилися (на початку «Диска» це видно в «Продовжити перегляд»)
  const go = !String(top) && data.continue;
  const head = html`${top}${diskCrumbs(kind, folders, data)}${go
    ? continueBar({ ...go, href: videoHref(go.folder.id, go.path), place: go.dir.slice(data.path ? data.path.length + 1 : 0) }) : ''}`;
  const more = data.truncated ? html`<p class="muted disk_more">Показано перші 2000 — решту розкладіть по вкладених папках.</p>` : '';
  const empty = !data.dirs.length && !data.files.length
    ? html`<div class="empty">${{ video: tr('У цій папці немає відео'), audio: tr('У цій папці немає музики'), photo: tr('У цій папці немає фото') }[kind]}</div>` : '';

  if (kind === 'video') {
    return html`${head}${dirGrid(kind, data)}
      ${data.files.length ? html`<div class="video_grid disk_videos">${lazyRows(data.files, (f) => html`
        <a class="video_card disk_card${f.watch?.seen ? ' seen' : ''}" href="${videoHref(data.folder.id, f.path)}">
          <span class="vc_thumb"><span class="no_thumb"></span>${f.thumb ? html`<img src="${media(f.thumb)}" alt="" loading="lazy">` : ''}<span class="play_ico"></span>${watchMark(f.watch)}</span>
          <span class="vc_title">${f.title}</span>
          <span class="vc_meta">${f.ext.toUpperCase()} · ${fsize(f.size)}${f.watch && !f.watch.done ? tr` · зупинилися на ${fdur(f.watch.position)}` : ''}</span>
        </a>`, { first: 36 })}</div>` : ''}${empty}${more}`;
  }

  if (kind === 'photo') return html`${head}${dirGrid(kind, data)}${photoGrid(data.files)}${empty}${more}`;

  diskTracks = data.files;
  const key = player.registerList(data.files);
  return html`${views(kind, 'folders')}${head}${dirGrid(kind, data)}
    ${data.files.length ? html`
      <div class="audio_toolbar">
        <a role="button" tabindex="0" class="btn btn_small" data-act="play" data-pl="${key}" data-idx="0">${icon('play', 15)}Слухати папку</a>
        <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="disk-shuffle">${icon('shuffle', 15)}Перемішати</a>
        ${off.listButton(key)}
        <span class="muted">${pl(data.files.length, 'трек', 'треки', 'треків')}</span>
      </div>
      <div class="audio_list audio_list_big">${lazyRows(data.files, (a, i) => player.audioRow(a, { pl: key, idx: i, disk: true, diskAdd: true }), { after: markNew })}</div>` : ''}${empty}${more}`;
}

action('disk-shuffle', () => {
  if (diskTracks.length) player.playList(diskTracks.slice().sort(() => Math.random() - 0.5), 0);
});

/* ---------- Уся музика з диска одним списком ---------- */

const PAGE = 200;
let list = null; // { q, items, key, count, total, scan } — список, відкритий зараз
let listSeq = 0;
let scanTimer = 0;
let searchTimer = 0;

function setList(q, data) {
  const items = data.items.slice();
  // той самий масив доповнюється кнопкою «Показати ще», тож рядки й плеєр бачать усі завантажені треки
  list = { q, items, key: player.registerList(items), count: data.count, total: data.total, scan: data.scan };
  return list;
}

function countText(s) {
  if (!s.total && s.scan.running) return tr('Сервер складає список музики з диска…');
  let t = s.q ? tr`Знайдено ${pl(s.count, 'трек', 'треки', 'треків')} з ${s.total}` : pl(s.total, 'трек', 'треки', 'треків');
  if (s.scan.running) t += s.scan.to_read ? tr` · сервер читає назви з файлів: ${s.scan.read} з ${s.scan.to_read}` : tr(' · сервер оновлює список');
  return t;
}

const moreButton = (s) => (s.count > s.items.length
  ? html`<a role="button" tabindex="0" class="show_more disk_more_tracks" data-act="disk-more" data-auto-more>Показати ще ${Math.min(PAGE, s.count - s.items.length)}</a>` : '');
/** Домальовані рядки пісень: позначити ту, що грає зараз. */
const markNew = (root) => player.markRows(root, false);

function listBody(s) {
  let empty = '';
  if (!s.items.length) {
    empty = s.q
      ? html`<div class="empty">Нічого не знайдено</div>`
      : html`<div class="empty empty_big">${icon('music', 44)}<b>${s.scan.running ? tr('Список ще складається') : tr('Музики не знайдено')}</b>${s.scan.running
        ? tr('Сервер переглядає папки з музикою — пісні з’являться тут за хвилину-дві.')
        : tr('У підключених папках немає аудіофайлів. Їх можна переглянути на вкладці «Папки».')}</div>`;
  }
  return html`
    <div class="list_count disk_count" role="status">${countText(s)}</div>
    ${s.items.length ? html`<div class="audio_list audio_list_big disk_tracks">${lazyRows(s.items.slice(), (a, i) => player.audioRow(a, { pl: s.key, idx: i, disk: true, diskAdd: true }), { after: markNew })}</div>` : ''}
    ${moreButton(s)}${empty}`;
}

async function trackList(query) {
  const q = (query.q || '').trim();
  const s = setList(q, await get('/library/tracks', { q, limit: PAGE }));
  watchScan();
  return html`${views('audio', 'list')}
    <div class="audio_toolbar disk_tracks_bar">
      <input type="search" class="disk_search" value="${q}" placeholder="Виконавець, назва чи альбом" aria-label="Пошук музики на диску" autocomplete="off">
      <a role="button" tabindex="0" class="btn btn_small" data-act="disk-play-all">${icon('play', 15)}Слухати все</a>
      <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="disk-shuffle-all">${icon('shuffle', 15)}Перемішати</a>
    </div>
    <div class="disk_list_body">${listBody(s)}</div>`;
}

/** Новий пошук: оновлюється лише список під полем, щоб не збивати введення. */
async function refreshList(q) {
  const seq = ++listSeq;
  const data = await get('/library/tracks', { q, limit: PAGE });
  const body = $('.disk_list_body');
  if (seq !== listSeq || !body) return;
  body.innerHTML = String(listBody(setList(q, data)));
  player.markRows();
  // адреса пам’ятає пошук (для «Оновити»), а позначки кнопок «Назад / Вперед» лишаються
  if (location.hash.startsWith('#/audio?tab=disk')) history.replaceState(history.state, '', `${TAB.audio}${q ? `&q=${encodeURIComponent(q)}` : ''}`);
  watchScan();
}

/** Поки сервер складає список, підпис оновлюється, а коли закінчить — оновлюється й сам список. */
function watchScan() {
  clearTimeout(scanTimer);
  if (!list?.scan.running) return;
  const s = list;
  scanTimer = setTimeout(async () => {
    if (s !== list || !$('.disk_list_body')) return;
    let d;
    try {
      d = await get('/library/tracks', { q: s.q, limit: 0 });
    } catch {
      return watchScan();
    }
    if (s !== list) return;
    const appeared = !s.items.length && d.count;
    if ((appeared || !d.scan.running) && s.items.length <= PAGE) return refreshList(s.q).catch(() => {});
    Object.assign(s, { count: d.count, total: d.total, scan: d.scan });
    const c = $('.disk_count');
    if (c) c.textContent = countText(s);
    watchScan();
  }, 3000);
}

document.addEventListener('input', (e) => {
  if (!e.target.matches?.('.disk_search')) return;
  clearTimeout(searchTimer);
  const q = e.target.value.trim();
  searchTimer = setTimeout(() => refreshList(q).catch(() => {}), 250);
});

action('disk-more', async (el) => {
  const s = list;
  if (!s) return;
  await busy(el, async () => {
    const d = await get('/library/tracks', { q: s.q, offset: s.items.length, limit: PAGE });
    if (s !== list) return;
    const start = s.items.length;
    s.items.push(...d.items);
    s.count = d.count;
    $('.disk_tracks')?.insertAdjacentHTML('beforeend', String(lazyRows(d.items, (a, i) => player.audioRow(a, { pl: s.key, idx: start + i, disk: true, diskAdd: true }), { after: markNew })));
    el.outerHTML = String(moreButton(s));
    player.markRows();
  });
});

// «+» біля пісні з диска: сервер робить свою копію, і вона стає треком у «Моїй музиці»
action('disk-to-music', async (el) => {
  const a = await busy(el, () => post(`/library/${el.dataset.f}/to-music`, { path: el.dataset.path }));
  if (!a) return;
  // у списку пісня запам’ятовується доданою — щоб і після «Показати ще» вона була з позначкою
  for (const t of list?.items || []) if (t.path === el.dataset.path && String(t.folder) === el.dataset.f) t.mine = true;
  el.outerHTML = String(player.diskAddButton({ mine: true }));
  toast(tr`«${a.title}» — у вашій музиці`);
});

action('disk-play-all', async () => {
  const s = list;
  if (!s) return;
  // увесь список (до 1000 треків), а не лише показані
  const tracks = s.count > s.items.length ? (await get('/library/tracks', { q: s.q, limit: 1000 })).items : s.items;
  if (tracks.length) player.playList(tracks, 0);
});

action('disk-shuffle-all', async () => {
  const s = list;
  if (!s) return;
  const d = await get('/library/tracks', { q: s.q, shuffle: 1, limit: 500 });
  if (d.items.length) player.playList(d.items, 0);
});

/* ---------- Перегляд відео з диска ---------- */

function playerBox(s, title = '', key = '') {
  if (s.copy) return html`<video src="${off.localUrl(s.copy)}" controls preload="metadata" playsinline aria-label="Відео: ${title}"></video>`;
  // вбудований плеєр: файл приходить потоком (streamplayer.js), src ставить він сам
  if (s.mode === 'stream') return html`<video controls preload="auto" playsinline data-key="${key}" aria-label="Відео: ${title}"></video>`;
  if (s.status === 'ready') return html`<video src="${media(s.url)}" controls preload="metadata" playsinline aria-label="Відео: ${title}"></video>`;
  if (s.status === 'failed') {
    // обірвався зв’язок (NAS заснув, Wi‑Fi зник) — «Спробувати ще раз» продовжить з того місця, де зупинилися
    return html`<div class="vp_wait disk_wait">${icon('info', 28)}<b>${s.net ? tr('Відео перервалося') : tr('Це відео не вдалося відкрити')}</b><span>${s.error}</span>
      ${s.net ? html`<a role="button" tabindex="0" class="btn btn_small disk_retry" data-act="route-retry">Спробувати ще раз</a>` : ''}</div>`;
  }
  const pct = Math.round((s.progress || 0) * 100);
  return html`
    <div class="vp_wait disk_wait" role="status">
      ${icon('sparkle', 28)}
      <b>${s.mode === 'remux' ? tr('Готуємо відео для браузера…') : tr`Перетворюємо відео в ${videoRes()}p…`}</b>
      <div class="disk_progress"><div style="width:${pct}%"></div></div>
      <span>${s.queued ? tr('Чекає в черзі: сервер зараз готує інше відео') : `${pct}%`}</span>
      <small>${s.mode === 'remux'
        ? tr('Файл лише перепаковується, якість не змінюється. Зазвичай це кілька секунд.')
        : tr('Браузер не відтворює цей формат, тож сервер робить копію. Для фільму це може тривати кілька хвилин — можна піти й повернутися пізніше.')}</small>
    </div>`;
}

const CODEC = { h264: 'H.264', hevc: 'H.265', vp9: 'VP9', av1: 'AV1', mpeg4: 'MPEG-4', msmpeg4v3: 'DivX 3', mpeg2video: 'MPEG-2', wmv3: 'WMV', vc1: 'VC-1' };

function aboutLine(s) {
  if (s.copy) return tr`Збережено на комп’ютері: ${off.savedText(s.copy)}`;
  const parts = [fsize(s.size)];
  if (s.duration) parts.push(fdur(s.duration));
  if (s.width) parts.push(`${s.width}×${s.height}`);
  if (s.mode === 'stream') {
    parts.push(CODEC[s.codec] || String(s.codec || '').toUpperCase());
    parts.push(s.intact || s.direct ? tr('як є') : tr('перетворюється на льоту, у своєму розмірі'));
  }
  if (s.mode === 'transcode') parts.push(tr`у браузері — ${videoRes()}p`);
  return parts.join(' · ');
}

/** Звукова доріжка: та, якою людина дивилася минулого разу (за мовою), інакше — основна у файлі. */
function pickAudio(s) {
  const want = localStorage.getItem('zd_audio_lang');
  const def = s.audioDefault || 0;
  if (!want || s.audio[def]?.lang === want) return def;
  const i = s.audio.findIndex((a) => a.lang === want);
  return i >= 0 ? i : def;
}

/** Субтитри: тією ж мовою, що минулого разу (повні раніше за «лише написи»), або жодних. */
function pickSubs(s) {
  const want = localStorage.getItem('zd_subs_lang');
  if (!want) return null;
  const same = s.subs.filter((x) => (x.lang || '?') === want);
  return same.find((x) => !x.forced) || same[0] || null;
}

/** Під плеєром: вибір звукової доріжки й субтитрів (лише коли є з чого вибирати). */
function tracksBar(s) {
  if (s.mode !== 'stream') return '';
  const many = s.audio.length > 1;
  if (!many && !s.subs.length) return '';
  const ai = pickAudio(s);
  const sub = pickSubs(s);
  return html`<div class="vp_tracks">
    ${many ? html`<label class="vp_track">${icon('volume', 16)}<span>Звук</span>
      <select data-k="audio">${s.audio.map((a, i) => html`<option value="${i}"${i === ai ? html` selected` : ''}>${a.label}</option>`)}</select></label>` : ''}
    ${s.subs.length ? html`<label class="vp_track">${icon('chat', 16)}<span>Субтитри</span>
      <select data-k="subs"><option value="">Вимкнено</option>${s.subs.map((x) => html`<option value="${x.id}"${x.id === sub?.id ? html` selected` : ''}>${x.label}</option>`)}</select></label>` : ''}
  </div>`;
}

function folderQueue(dir, at) {
  if (at < 0 || dir.files.length < 2) return '';
  const href = (file) => videoHref(dir.folder.id, file.path);
  const stepLink = (file, label, arrow) => file
    ? html`<a class="icon_btn" href="${href(file)}" aria-label="${label}" title="${label} — ${file.title}">${icon(arrow, 17)}</a>`
    : html`<button class="icon_btn" disabled aria-label="${label}">${icon(arrow, 17)}</button>`;
  return html`<section class="folder_queue" aria-label="Відео в папці">
    <header class="queue_head">
      <div><h3>Далі в папці</h3><small>${at + 1} із ${dir.files.length}${dir.truncated ? '+' : ''}</small></div>
      <div class="queue_steps">
        ${stepLink(dir.files[at - 1], tr('Попереднє відео'), 'prev')}
        ${stepLink(dir.files[at + 1], tr('Наступне відео'), 'next')}
      </div>
    </header>
    <ol class="queue_files">${dir.files.map((f, i) => {
      // переглянуте за останні 30 днів — галочка, почате — де зупинилися: видно, з чого продовжити
      const w = f.watch;
      const seen = w?.seen ? ' seen' : '';
      const mark = w?.seen ? html`<span class="qi_seen" title="Переглянуто">${icon('check', 15)}</span>`
        : w && !w.done ? html`<span class="qi_at" title="Зупинилися на ${fdur(w.position)}">${fdur(w.position)}</span>` : '';
      const label = f.title + (w?.seen ? tr(' — переглянуто') : w && !w.done ? tr` — зупинилися на ${fdur(w.position)}` : '');
      return html`<li>
      ${i === at ? html`<span class="queue_item${seen}" aria-current="true"><small>${i + 1}</small><b>${f.title}</b><span class="qi_marks">${icon('video', 16)}</span></span>`
        : html`<a class="queue_item${seen}" href="${href(f)}" aria-label="${label}" title="${label}"><small>${i + 1}</small><span>${f.title}</span><span class="qi_marks">${mark}${i === at + 1 ? icon('next', 14) : ''}</span></a>`}
    </li>`;
    })}</ol>
    <label class="queue_auto"><input type="checkbox"${localStorage.getItem('zd_video_autoplay') === 'on' ? html` checked` : ''}>Автоматично грати наступне</label>
  </section>`;
}

/** «Додати до моїх відео» або, якщо вже додано, посилання на це відео. */
function mineLink(fid, rel, mine) {
  if (mine && mine.status !== 'failed') {
    return html`<a class="side_link disk_mine" href="#/video/${mine.id}">${icon('check', 18)}${mine.status === 'importing' ? tr('Додається до моїх відео…') : tr('У моїх відео')}</a>`;
  }
  return html`<a role="button" tabindex="0" class="side_link disk_mine" data-act="disk-to-videos" data-f="${fid}" data-path="${rel}">${icon('plus', 18)}Додати до моїх відео</a>`;
}

action('disk-to-videos', async (el) => {
  const v = await busy(el, () => post(`/library/${el.dataset.f}/to-videos`, { path: el.dataset.path }));
  el.outerHTML = String(mineLink(el.dataset.f, el.dataset.path, v));
  toast(v.status === 'importing' ? tr('Додається до ваших відео — сервер готує копію, це займе кілька хвилин') : tr('Відео у ваших відео'));
});

export async function diskVideoPage(ctx) {
  const continuation = takeContinuation();
  const resume = continueAt === location.hash;
  continueAt = '';
  const fid = Number(ctx.query.f);
  const rel = ctx.query.path || '';
  const dirPath = rel.includes('/') ? rel.slice(0, rel.lastIndexOf('/')) : '';
  const okey = off.diskVideoKey(fid, rel);
  let copy = off.savedItem(okey);
  const fromDock = dockedPage() === location.hash; // відео повертається з вікна в кутку — зі своїм місцем
  let [state, dir, folders] = await Promise.all([
    // збережене на комп’ютері грає з диска — серверу не треба нічого готувати, лише сказати, де людина зупинилася
    copy
      ? get(`/library/${fid}/progress`, { path: rel }).then((r) => ({ status: 'ready', copy, ...r }), () => ({ status: 'ready', copy }))
      : post(`/library/${fid}/play`, { path: rel, client: streamCaps() }),
    get(`/library/${fid}/browse`, { path: dirPath }).catch(() => null),
    diskFolders('video').catch(() => []),
  ]);
  if (!ctx.alive()) return;
  const at = dir?.files.findIndex((f) => f.path === rel) ?? -1;
  const file = dir?.files[at];
  const nextFile = at >= 0 ? dir.files[at + 1] : null;
  // збережене — від іншого файлу (папку прибрали й підключили іншу з тим самим номером, файл замінили): не воно
  const ver = file?.ver || '';
  if (copy && ver && !off.savedFor(okey, ver)) {
    copy = null;
    state = await post(`/library/${fid}/play`, { path: rel, client: streamCaps() });
    if (!ctx.alive()) return;
  }
  const title = file?.title || rel.split('/').pop().replace(/\.[^.]+$/, '');
  setTitle(title);
  const w = state.watch;
  const resumeAt = !fromDock && w && !w.done && w.position > 5 ? w.position : 0;
  const path = [[TAB.video, tr('Диск')]];
  if (dir) {
    if (folders.length > 1 || dir.crumbs.length) path.push([dirHref('video', fid), dir.folder.name]);
    dir.crumbs.forEach((c) => path.push([dirHref('video', fid, c.path), c.name]));
  }

  ctx.render(html`
    <div class="page_block video_page disk_video">
      <div class="page_head">${navButtons()}<h2>${crumbs(path)}</h2></div>
      <div class="disk_watch">
        <div class="disk_screen">
          <div class="vp_player">${playerBox(state, title, `disk:${fid}:${rel}`)}</div>
          ${tracksBar(state)}
          <h3 class="vp_title">${title}</h3>
          <div class="vp_meta disk_about">${aboutLine(state)}</div>
          ${resumeAt ? html`<div class="disk_resume">${icon('clock', 16)}<span>Продовжуємо з ${fdur(resumeAt)}, де ви зупинилися.</span>
            <a role="button" tabindex="0" data-act="disk-restart">Дивитися з початку</a></div>` : ''}
          <div class="disk_actions">
            ${mineLink(fid, rel, state.mine)}
            ${off.videoLink(okey, { title, duration: state.duration || copy?.duration || 0, thumb: file?.thumb || '', ...(ver ? { at: ver } : {}) })}
            ${state.original ? html`<a class="side_link" href="${media(state.original)}" target="_blank" rel="noopener" download>${icon('download', 18)}Завантажити оригінал</a>` : ''}
          </div>
        </div>
        ${folderQueue(dir, at)}
      </div>
    </div>`);

  const screen = $('.vp_player', ctx.el);
  const queue = $('.folder_queue', ctx.el);
  const goNext = () => continueTo(videoHref(fid, nextFile.path).slice(1), $('video', screen));
  if (queue) {
    const list = $('.queue_files', queue);
    list.scrollTop = $('[aria-current]', list).offsetTop - list.clientHeight / 3;
    const auto = $('.queue_auto input', queue);
    auto.onchange = () => localStorage.setItem('zd_video_autoplay', auto.checked ? 'on' : 'off');
    queue.addEventListener('click', (e) => {
      const link = e.target.closest('a[href]');
      if (!link || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
      const video = $('video', screen);
      if (video && !video.paused) {
        continueAt = link.hash;
        video.pause(); // попередній ролик не переходить у мініплеєр
      }
    });
    screen.addEventListener('ended', () => {
      if (ctx.alive() && auto.checked && nextFile) goNext();
    }, true);
  }
  // вбудований плеєр: потік з місця, де людина зупинилася, звук і субтитри — як вибирала минулого разу
  let stopSubs = () => {};
  if (state.mode === 'stream') {
    const v = $('video', screen);
    const stream = playStream(v, state, {
      start: resumeAt,
      audio: pickAudio(state),
      onError: (msg, kind) => {
        if (!ctx.alive() && !v.isConnected) return;
        screen.innerHTML = String(playerBox({ status: 'failed', error: msg, net: kind === 'net' }, title));
      },
    });
    const sub = pickSubs(state);
    if (sub) stopSubs = showSubs(v, sub);
    $('.vp_tracks', ctx.el)?.addEventListener('change', (e) => {
      const k = e.target.dataset.k;
      if (k === 'audio') {
        const i = Number(e.target.value);
        stream.setAudio(i);
        if (state.audio[i]?.lang) localStorage.setItem('zd_audio_lang', state.audio[i].lang);
      } else if (k === 'subs') {
        stopSubs();
        const pick = state.subs.find((x) => x.id === e.target.value) || null;
        stopSubs = showSubs(v, pick);
        if (pick) localStorage.setItem('zd_subs_lang', pick.lang || '?');
        else localStorage.removeItem('zd_subs_lang');
      }
    });
  }
  const resumeVideo = () => {
    const v = $('video', screen);
    if (v && continuation) playContinued(ctx, v, continuation);
    else if (resume) v?.play().catch(() => {});
  };
  // місце в історії: продовжити звідти й записувати, де людина зупиниться (і коли плеєр з’явиться після перетворення)
  let seeked = !resumeAt;
  const hookVideo = () => {
    const v = $('video', screen);
    if (!v || v.dataset.watch) return;
    v.dataset.watch = '1';
    const finish = trackWatch(v, fid, rel, nextFile?.path || '', state.duration || copy?.duration);
    const next = nextFile && {
      label: tr('Наступне відео в папці'),
      title: nextFile.title,
      go() {
        finish();
        goNext();
      },
    };
    bindVideoPlayer(ctx, v, { cinema: continuation?.cinema, next });
    if (seeked) return;
    seeked = true;
    // звідки продовжили, видно перші пів хвилини перегляду, а не весь фільм
    const note = $('.disk_resume', ctx.el);
    v.addEventListener('playing', () => setTimeout(() => note?.remove(), 30_000), { once: true });
    const seek = () => {
      if (v.currentTime < 1) v.currentTime = resumeAt;
    };
    if (v.readyState >= 1) seek();
    else v.addEventListener('loadedmetadata', seek, { once: true });
  };
  hookVideo();
  resumeVideo();

  // поки відео готується — питаємо сервер щосекунди-дві й оновлюємо лише плеєр
  let timer = 0;
  let stopped = false;
  const poll = (s) => {
    if (stopped || s.status !== 'converting') return;
    timer = setTimeout(async () => {
      let fresh;
      try {
        fresh = await post(`/library/${fid}/play`, { path: rel, client: streamCaps() });
      } catch {
        fresh = s; // мережа зникла на мить — спробуємо ще
      }
      if (stopped) return;
      if (fresh.status !== s.status || fresh.status === 'converting') {
        screen.innerHTML = String(playerBox(fresh, title));
        hookVideo();
        resumeVideo();
      }
      const about = $('.disk_about', ctx.el);
      if (about) about.textContent = aboutLine(fresh);
      poll(fresh);
    }, 1500);
  };
  poll(state);
  if (copy) off.touch(copy.id);
  ctx.onLeave(() => {
    stopped = true;
    clearTimeout(timer);
    // відео, що поїхало у вікно в кутку, лишається на сторінці документа — субтитри йдуть з ним
    if (!$('video', ctx.el)) return;
    stopSubs();
    $('video', ctx.el).pause();
  });
}
