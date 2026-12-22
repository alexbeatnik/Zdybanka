import { bindNextEpisode, continueBar, continueTo, playContinued, takeContinuation } from '../components/next-episode.js';
import { bindVideoPlayer } from '../components/video-player.js';
import { getServer, get, post, put, patch, del, upload, media } from '../api.js';
import {
  html, $, action, uploadHandler, fileButton, setTitle, pageHead, crumbs, tabs, modal, confirmBox, toast, pl, fdate, fmt, avatar, userLink, fdur, fsize, busy,
} from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { commentsBlock, likeButton } from '../components/wall.js';
import { prepareImage, videoThumb, frameFromVideo, progressBox } from '../media.js';
import { go, reload } from '../router.js';
import { diskFolders, diskView, videoHref } from './library.js';
import { diskTabHref } from '../lastplace.js';
import * as off from '../offline.js';
import { videoTools } from '../components/video-tools.js';
import { bindWatchParty, watchLobby } from '../watch-party.js';
import { isDocked } from '../videodock.js';
import { tr } from '../i18n.js';

const views = (n) => pl(n, 'перегляд', 'перегляди', 'переглядів');

/** Чи відтворить браузер файл як є (AVI, 3GP, WMV… спершу перетворюються на сервері). */
const playable = (v) => /\.(mp4|m4v|mov|webm)$/i.test(v.url || '');

function statusBadge(v) {
  if (v.status === 'fetch') return html`<span class="video_badge">${icon('download', 12)}${v.held && !v.ask ? tr('не вмістилося') : v.remote ? tr('ще в друга') : tr('ще на іншому пристрої')}</span>`;
  if (v.status === 'failed') return html`<span class="video_badge bad">не вдалося обробити</span>`;
  if (v.status === 'queued') return html`<span class="video_badge">${icon('sparkle', 12)}${playable(v) ? tr('стискається') : tr('перетворюється')}</span>`;
  if (v.status === 'importing') return html`<span class="video_badge">${icon('sparkle', 12)}додається з диска</span>`;
  return '';
}

function statusNote(v) {
  if (v.status === 'fetch' && v.ask) {
    return html`<div class="vp_note">${icon('download', 16)} Відео ще на пристрої друга. Натисніть «Завантажити» — воно завантажиться, щойно ви будете поруч, і тоді його можна буде дивитися й без зв’язку. Щоб відео й музика друзів завантажувалися самі, увімкніть це в <a href="#/settings">налаштуваннях</a>.</div>`;
  }
  if (v.status === 'fetch' && v.held) {
    return html`<div class="vp_note">${icon('download', 16)} Для цього відео забракло місця на цьому пристрої. Натисніть «Завантажити» — воно завантажиться першим, щойно пристрій, де воно є, буде поруч, а місце звільнить давніше.</div>`;
  }
  if (v.status === 'fetch') {
    return html`<div class="vp_note">${icon('download', 16)} ${v.remote
      ? tr('Відео ще на пристрої друга. Воно завантажиться саме, коли ви будете поруч, — і тоді його можна буде дивитися й без зв’язку.')
      : tr('Відео ще на іншому вашому пристрої. Воно завантажиться саме, коли пристрої будуть поруч, — і тоді його можна буде дивитися й без зв’язку.')}</div>`;
  }
  if (v.status === 'failed') {
    return html`<div class="vp_note bad">${icon('info', 16)} Сервер не зміг перетворити це відео, тому браузер може його не показати. Збережіть його як MP4 і завантажте ще раз.</div>`;
  }
  if (v.status === 'importing') {
    return html`<div class="vp_note">${icon('sparkle', 16)} Відео додається з диска: сервер готує свою копію${v.progress ? html` — готово ${Math.round(v.progress * 100)}%` : ''}. Сторінка оновиться сама, щойно воно буде готове.</div>`;
  }
  if (v.status !== 'queued') return '';
  return playable(v)
    ? html`<div class="vp_note">${icon('sparkle', 16)} Відео стискається на сервері — за кілька хвилин воно важитиме в рази менше. Можна дивитися вже зараз, а запросити друзів — після стиснення.</div>`
    : html`<div class="vp_note">${icon('sparkle', 16)} Сервер перетворює відео у формат, який відтворюють браузери. Коли відео буде готове, сторінка оновиться автоматично.</div>`;
}

// Локальна позиція прив’язана до сервера, користувача й конкретного завантаження.
const progressKey = (v) => 'zd_watch/' + JSON.stringify([getServer(), me()?.id, v.id, v.created_at]);
/** Скільки тримається позначка «переглянуто» (як SEEN_DAYS у server/src/watch.js). */
const SEEN_MS = 30 * 86400e3;

/** Де людина зупинилася: { position, duration, done, seen } — seen: досмотрено за останні 30 днів. */
function progress(v) {
  if (v.watch) return v.watch;
  try {
    const { position, duration, done, at } = JSON.parse(localStorage.getItem(progressKey(v)) || '{}');
    if (position > 0 && duration >= position) return { position, duration, done, seen: !!done && at > Date.now() - SEEN_MS };
  } catch {}
  return null;
}

/** Продовжити з місця, де людина зупинилася, й записувати його. Повертає функцію «відео переглянуто». */
function bindPlayback(video, v, ctx) {
  const key = progressKey(v);
  const previous = ctx.query.watch ? null : progress(v);
  const resume = () => {
    if (previous && !previous.done && !video.currentTime && previous.position < video.duration) video.currentTime = previous.position;
  };
  if (video.readyState) resume();
  else video.addEventListener('loadedmetadata', resume, { once: true });

  let lastSaved = 0;
  let lastPosition = previous?.position ?? 0;
  const uid = me().id;
  let played = false;
  let finished = false; // позначено переглянутим — пауза й вихід зі сторінки вже не повертають старе місце
  video.addEventListener('play', () => { played = true; });
  const store = (position, duration) => {
    lastPosition = position;
    lastSaved = Date.now();
    try { localStorage.setItem(key, JSON.stringify({ position, duration, done: position >= duration * 0.95, at: Date.now() })); } catch {}
    put('/videos/' + v.id + '/watch', { position, duration }).then(() => {
      if (position === lastPosition) localStorage.removeItem(key);
    }).catch(() => {});
  };
  const save = () => {
    if (finished || !played || me()?.id !== uid || !Number.isFinite(video.duration) || !video.duration) return;
    const duration = video.duration;
    const position = Math.min(duration, video.currentTime);
    if (position === lastPosition || (!previous && !lastSaved && position < Math.min(2, duration * 0.95))) return;
    store(position, duration);
  };
  video.addEventListener('timeupdate', () => { if (Date.now() - lastSaved > 5000) save(); });
  for (const event of ['pause', 'ended', 'seeked']) video.addEventListener(event, save);
  window.addEventListener('pagehide', save);
  ctx.onLeave(() => {
    window.removeEventListener('pagehide', save);
    save();
  });
  return () => {
    const duration = Number.isFinite(video.duration) ? video.duration : v.duration;
    if (!(duration > 0)) return;
    finished = true;
    store(duration, duration);
  };
}

const episode = (v) => tr('Сезон ') + v.season + tr(' · Серія ') + v.episode;
const listUrl = (query) => '#/videos?' + new URLSearchParams(Object.entries(query).filter(([, value]) => value));
const seriesUrl = (v, season) => listUrl({ tab: 'series', id: v.owner_id, series: v.series, season });

function laterButton(v, compact = false) {
  const label = v.later ? tr('Прибрати зі списку «На потім»') : tr('Переглянути пізніше');
  return html`<button class="${compact ? 'vc_later' : 'side_link vp_later'}" type="button" title="${label}" aria-label="${label}"
    data-act="video-later" data-id="${v.id}" aria-pressed="${String(!!v.later)}">${icon(v.later ? 'check' : 'clock', 18)}${compact ? '' : label}</button>`;
}

action('video-later', (el) => busy(el, async () => {
  const id = Number(el.dataset.id);
  const later = el.getAttribute('aria-pressed') !== 'true';
  await put('/videos/' + id + '/later', { later });
  if (!el.isConnected) return;
  if (!later && el.closest('.later_list')) return reload();
  for (const button of document.querySelectorAll(`[data-act="video-later"][data-id="${id}"]`)) {
    button.outerHTML = String(laterButton({ id, later }, button.classList.contains('vc_later')));
  }
  toast(later ? tr('Збережено на потім') : tr('Прибрано зі списку'));
}));

action('video-forget', (el) => busy(el, async () => {
  await del('/videos/' + el.dataset.id + '/watch');
  try { localStorage.removeItem(el.dataset.key); } catch {}
  if (el.isConnected) reload();
}));

export function videoCard(v, showOwner = false, history = false) {
  const watched = progress(v);
  // переглянуто понад 30 днів тому — картка знову як нова: без позначки й смужки
  const place = watched?.done && !watched.seen ? null : watched;
  const duration = v.duration || watched?.duration;
  return html`<div class="vc_wrap">
    <a class="video_card${place?.done ? ' seen' : ''}" href="#/video/${v.id}">
      <span class="vc_thumb">${v.thumb ? html`<img src="${media(v.thumb)}" alt="" loading="lazy">` : html`<span class="no_thumb"></span>`}
        <span class="play_ico"></span>${duration ? html`<span class="video_dur">${fdur(duration)}</span>` : ''}
        ${statusBadge(v) || (place?.done ? html`<span class="video_badge seen_badge">${icon('check', 13)}Переглянуто</span>` : '')}
        ${place ? html`<span class="vc_progress" aria-label="Переглянуто ${fdur(place.position)}"><i style="width:${100 * place.position / place.duration}%"></i></span>` : ''}</span>
      <span class="vc_title">${v.title}</span>
      ${v.series ? html`<span class="vc_series">${v.series} · ${episode(v)}</span>` : ''}
      <span class="vc_meta">${showOwner && v.owner ? html`${v.owner.name} · ` : ''}${place && !place.done ? tr`Залишилось ${fdur(place.duration - place.position)}` : views(v.views)}</span>
    </a>
    ${laterButton(v, true)}
    ${history ? html`<button class="vc_forget" data-act="video-forget" data-id="${v.id}" data-key="${progressKey(v)}">Прибрати з історії</button>` : ''}
  </div>`;
}

function seriesCard(v) {
  return html`<a class="video_card series_card" href="${seriesUrl(v)}">
    <span class="vc_thumb">${v.thumb ? html`<img src="${media(v.thumb)}" alt="" loading="lazy">` : html`<span class="no_thumb"></span>`}
      <span class="video_badge">${icon('video', 14)}${pl(v.seasons, 'сезон', 'сезони', 'сезонів')}</span>
    </span>
    <span class="vc_title">${v.series}</span>
    <span class="vc_meta">${v.owner.name} · ${pl(v.episodes, 'серія', 'серії', 'серій')}</span>
  </a>`;
}

/** Велика картка на початку «Відео»: останнє, що людина дивилася, — зі своїх відео чи з диска. */
function continueVideo({ href, thumb, title, position, duration, after, place }) {
  return html`<a class="video_resume" href="${href}" data-play>
    ${thumb ? html`<img src="${media(thumb)}" alt="">` : ''}
    <span class="resume_info">
      <small>${icon('clock', 15)}${after ? tr`після «${after}»` : tr`Залишилося ${fdur(duration - position)}`}${place ? ` · ${place}` : ''}</small>
      <strong>${title}</strong>
      <span class="resume_play">${icon('play', 15)}${after ? tr('Продовжити дивитися') : tr`Продовжити з ${fdur(position)}`}</span>
    </span>
    ${after ? '' : html`<progress aria-label="Переглянуто" max="${duration}" value="${position}"></progress>`}
  </a>`;
}

/** Недодивлене своє відео чи відео з диска — те, яке дивилися останнім. */
function lastWatched(video, disk) {
  if (disk && !(video && video.watch.updated_at > disk.updated_at * 1000)) {
    return { ...disk, href: videoHref(disk.folder.id, disk.path), place: disk.dir.split('/').join(' / ') };
  }
  return video && { href: `#/video/${video.id}`, thumb: video.thumb, title: video.title, ...video.watch };
}

function layoutButton(rows) {
  const label = rows ? tr('Показати сіткою') : tr('Показати списком');
  return html`<button type="button" class="icon_btn video_layout" title="${label}" aria-label="${label}">${icon(rows ? 'grid' : 'rows', 19)}</button>`;
}

export async function videosPage(ctx) {
  const query = ctx.query;
  const tab = ['all', 'disk', 'later', 'history', 'series', 'together'].includes(query.tab) ? query.tab : 'user';
  const uid = Number(query.id) || me().id;
  const self = uid === me().id;
  const series = tab === 'series' ? query.series : '';
  const grouped = tab === 'series' && !series;
  const list = tab === 'history' || tab === 'later' ? tab : '';
  const limit = 48;
  const offset = Math.max(0, Number(query.offset) || 0);
  const home = tab === 'user' && self && !query.q && !query.filter && !offset;
  const [folders, data, owner, disk, recent, fromDisk] = await Promise.all([
    tab === 'disk' ? [] : diskFolders('video').catch(() => []),
    tab === 'disk' || tab === 'together' ? { items: [], count: 0 } : get(grouped ? '/videos/series' : '/videos', {
      q: query.q, filter: query.filter, sort: query.sort, limit, offset, list, series,
      season: series ? query.season : '', user_id: tab === 'user' || series ? uid : '',
    }),
    tab === 'user' && !self ? get('/users/' + uid) : me(),
    tab === 'disk' ? diskView('video', query) : '',
    home ? get('/videos', { list: 'history', filter: 'resume', limit: 1 }).catch(() => null) : null,
    home ? get('/library/continue', { limit: 1 }).catch(() => null) : null,
  ]);
  if (!ctx.alive()) return;
  const url = (patch) => listUrl({ ...query, offset: 0, ...patch });
  const options = (key, pairs) => html`${pairs.map(([value, name]) => html`<option value="${value}"${query[key] === value ? ' selected' : ''}>${name}</option>`)}`;
  setTitle(series || (tab !== 'user' || self ? tr('Відео') : tr`${owner.name} — відео`));
  const resume = lastWatched(recent?.items.find((v) => v.status === 'ready' && v.watch?.position > 0 && !v.watch.done), fromDisk?.items[0]);
  const upNext = data.resume; // серія, з якої продовжити серіал
  const rows = localStorage.getItem('zd_video_layout') === 'rows';
  const empty = grouped ? tr('Серіалів поки немає') : list === 'later' ? tr('Тут з’являться збережені відео') : list ? tr('Історія порожня') : tr('Відео поки немає');
  ctx.render(html`
    <div class="page_block video_library${list === 'later' ? ' later_list' : ''}${home && !resume ? ' video_home' : ''}">
      ${pageHead(tab === 'user' && !self ? crumbs([[`#/u/${uid}`, owner.name], tr('Відео')]) : tr('Відео'),
        html`${data.items?.length ? layoutButton(rows) : ''}
          <a role="button" tabindex="0" class="btn btn_small" data-act="video-upload">${icon('upload', 16)}Завантажити</a>`)}
      ${resume ? continueVideo(resume) : ''}
      ${tabs([
        { key: 'user', text: self || tab !== 'user' ? tr('Мої') : tr('Відео'), href: self || tab !== 'user' ? '#/videos' : `#/videos?id=${uid}` },
        { key: 'all', text: tr('Уся мережа'), href: '#/videos?tab=all' },
        { key: 'together', text: tr('Разом'), href: '#/videos?tab=together' },
        { key: 'series', text: tr('Серіали'), href: '#/videos?tab=series' },
        { key: 'later', text: tr('На потім'), href: '#/videos?tab=later' },
        { key: 'history', text: tr('Історія'), href: '#/videos?tab=history' },
        folders.length || tab === 'disk' ? { key: 'disk', text: tr('Диск'), href: diskTabHref('video') } : null,
      ].filter(Boolean), tab)}
      ${tab === 'disk' ? disk : tab === 'together' ? html`<div class="watch_lobby"></div>` : html`
        ${series ? html`<h3 class="series_name">${crumbs([['#/videos?tab=series', tr('Серіали')], series])}</h3>
          <nav class="season_list"><a href="${url({ season: '' })}" class="${!query.season ? 'on' : ''}">Усі сезони</a>
          ${data.seasons.map((n) => html`<a href="${url({ season: n })}" class="${Number(query.season) === n ? 'on' : ''}">Сезон ${n}</a>`)}</nav>
          ${upNext ? continueBar({ ...(upNext.watch?.done ? null : upNext.watch), href: `#/video/${upNext.id}`, thumb: upNext.thumb, title: upNext.title, place: episode(upNext) }) : ''}` : ''}
        <form class="video_filters">
          <input type="search" name="q" value="${query.q || ''}" placeholder="${grouped ? tr('Назва серіалу') : tr('Пошук відео')}" aria-label="Пошук відео">
          <button class="icon_btn" type="submit" aria-label="Знайти">${icon('search', 19)}</button>
          ${grouped ? '' : html`<select name="filter" aria-label="Фільтр відео">${options('filter', [['', tr('Усі відео')], ['ready', tr('Доступні')], ['unseen', tr('Не початі')], ['continue', tr('Недодивлені')], ['done', tr('Переглянуті')]])}</select>
          <select name="sort" aria-label="Порядок відео">${options('sort', [['', series ? tr('За серіями') : list ? tr('Останні') : tr('Нові спочатку')], ['title', tr('За назвою')], ['duration', tr('За тривалістю')], ['views', tr('За переглядами')]])}</select>`}
        </form>
        ${data.items.length ? html`<div class="video_grid${rows ? ' video_rows' : ''}">${data.items.map((v) => grouped ? seriesCard(v) : videoCard(v, tab !== 'user', list === 'history'))}</div>`
          : html`<div class="empty empty_big">${icon('video', 42)}<b>${query.q || query.filter ? tr('Нічого не знайдено') : empty}</b>
            ${query.q || query.filter ? html`<a href="${url({ q: '', filter: '' })}">Скинути фільтри</a>` : grouped ? tr('Укажіть назву серіалу, сезон і серію під час завантаження або редагування відео.') : list === 'later' ? tr('Натисніть годинник на картці відео.') : ''}
            ${!query.q && !query.filter && (list || grouped) ? html`<a class="btn btn_small btn_gray" href="#/videos?tab=all">Переглянути відео</a>` : ''}</div>`}
        ${offset || data.count > limit ? html`<nav class="video_pages">
          ${offset ? html`<a href="${url({ offset: Math.max(0, offset - limit) })}">← Назад</a>` : ''}
          <span>${data.count ? Math.min(offset + 1, data.count) : 0}–${Math.min(data.count, offset + limit)} з ${data.count}</span>
          ${offset + limit < data.count ? html`<a href="${url({ offset: offset + limit })}">Далі →</a>` : ''}</nav>` : ''}`}
    </div>`);
  if (tab === 'together') return watchLobby(ctx);
  const form = $('.video_filters', ctx.el);
  if (!form) return;
  const layout = $('.video_layout', ctx.el);
  if (layout) layout.onclick = () => {
    const compact = $('.video_grid', ctx.el).classList.toggle('video_rows');
    const label = compact ? tr('Показати сіткою') : tr('Показати списком');
    layout.title = label;
    layout.setAttribute('aria-label', label);
    layout.innerHTML = String(icon(compact ? 'grid' : 'rows', 19));
    localStorage.setItem('zd_video_layout', compact ? 'rows' : 'grid');
  };
  const apply = () => go(url(Object.fromEntries(new FormData(form))).slice(1));
  form.onsubmit = (e) => { e.preventDefault(); apply(); };
  form.onchange = (e) => { if (e.target.tagName === 'SELECT') apply(); };
  form.elements.q.onsearch = () => { if (!form.elements.q.value && query.q) apply(); };
}

function episodeForm(v = {}) {
  return html`<details class="episode_fields"${v.series ? ' open' : ''}>
    <summary>Серіал, сезон і серія</summary>
    <label>Назва серіалу<input name="series" maxlength="120" placeholder="Наприклад, Подорожі" value="${v.series || ''}"></label>
    <div><label>Сезон<input type="number" name="season" min="1" max="999" value="${v.season || 1}"></label>
      <label>Серія<input type="number" name="episode" min="1" max="9999" value="${v.episode || 1}"></label></div>
    <small>Назва «Подорожі S01E02» розпізнається під час завантаження.</small>
  </details>`;
}

function readEpisode(body) {
  const series = $('[name=series]', body).value.trim();
  const season = Number($('[name=season]', body).value);
  const episode = Number($('[name=episode]', body).value);
  if (series && (!Number.isInteger(season) || season < 1 || season > 999 || !Number.isInteger(episode) || episode < 1 || episode > 9999)) throw Error(tr('Перевірте номери сезону й серії'));
  return { series, season, episode };
}

action('video-upload', () => {
  const limit = window.SERVER_INFO?.limits?.video_mb;
  const box = modal({
    title: tr('Нове відео'),
    width: 500,
    body: html`
      <label class="form_row"><span class="form_label">Файл</span><span class="form_input"><input type="file" name="video" accept="video/*"><span class="hint" style="display:block">${window.SERVER_INFO?.compression?.video
       ? tr`Будь-який формат: сервер сам стисне відео до ${window.SERVER_INFO.compression.video_res}p — файл важитиме в рази менше`
       : tr('MP4 (H.264) або WebM відтворюються всюди')}${limit ? tr`, до ${limit >= 1024 ? tr`${(limit / 1024).toFixed(0)} ГБ` : tr`${limit} МБ`}` : ''}.</span></span></label>
      <label class="form_row"><span class="form_label">Назва</span><span class="form_input"><input name="title" maxlength="200"></span></label>
      <label class="form_row"><span class="form_label">Опис</span><span class="form_input"><textarea name="description" rows="3"></textarea></span></label>${episodeForm()}`,
    buttons: [
      {
        text: tr('Завантажити відео'),
        primary: true,
        onClick: async (b) => {
          const file = $('[name=video]', b.body).files[0];
          if (!file) throw new Error(tr('Оберіть відеофайл'));
          const title = $('[name=title]', b.body).value.trim() || file.name.replace(/\.[^.]+$/, '');
          const description = $('[name=description]', b.body).value;
          const info = readEpisode(b.body);
          b.close();
          const pb = progressBox(tr('Завантаження відео'));
          pb.set(file.name, 0, tr('Готуємо обкладинку…'));
          try {
            const thumb = await videoThumb(file);
            const fd = new FormData();
            if (info.series) for (const [k, value] of Object.entries(info)) fd.append(k, value);
            fd.append('title', title);
            fd.append('description', description);
            fd.append('duration', thumb.duration || 0);
            if (thumb.blob) fd.append('thumb', thumb.blob, 'thumb.jpg');
            fd.append('video', file, file.name);
            const v = await upload('/videos', fd, (p) => pb.set(null, p, tr`${fsize(file.size * p)} з ${fsize(file.size)}`));
            pb.close();
            go(`/video/${v.id}`);
          } catch (e) {
            pb.close();
            throw e;
          }
          return false;
        },
      },
      { text: tr('Скасувати') },
    ],
  });
  return box;
});

export async function videoPage(ctx) {
  const continuation = takeContinuation();
  const v = await get(`/videos/${ctx.params.id}`);
  setTitle(v.title);
  const okey = off.videoKey(v.id);
  const copy = off.savedFor(okey, v.created_at); // збережене на комп’ютері грає з диска (якщо це саме це відео)
  const waiting = !copy && ['importing', 'fetch'].includes(v.status); // плеєра ще немає: копія готується чи йде з іншого пристрою
  const player = !waiting && (copy || playable(v) || v.status === 'failed');
  ctx.render(html`
    <div class="page_block video_page">
      ${pageHead(crumbs([[`#/u/${v.owner.id}`, v.owner.name], [`#/videos?id=${v.owner.id}`, tr('Відео')]]))}
      <div class="vp_player">
        ${v.status === 'importing' && !copy
          ? html`<div class="vp_wait">${icon('sparkle', 28)}<span>Відео додається з диска…</span></div>`
          : v.status === 'fetch' && !copy
          ? html`<div class="vp_wait">${v.thumb ? html`<img class="vp_wait_bg" src="${media(v.thumb)}" alt="">` : ''}${icon('download', 28)}${v.held
            ? html`<span>${v.ask ? tr('Відео ще на пристрої друга') : tr('Відео не вмістилося на цьому пристрої')}</span><a role="button" tabindex="0" class="btn btn_small" data-act="video-fetch" data-id="${v.id}">Завантажити</a>`
            : html`<span>Відео ще завантажується ${v.remote ? tr('з пристрою друга') : tr('з іншого вашого пристрою')}</span>`}</div>`
          : copy || playable(v) || v.status === 'failed'
          ? html`<video src="${copy ? off.localUrl(copy) : media(v.url)}" ${v.thumb ? html`poster="${media(v.thumb)}"` : ''} controls preload="metadata" playsinline crossorigin="anonymous" aria-label="Відео: ${v.title}"></video>`
          : html`<div class="vp_wait">${icon('sparkle', 28)}<span>Відео перетворюється…</span></div>`}
      </div>
      ${player ? html`<div class="video_tools"></div>` : ''}
      ${player && v.status === 'ready' ? html`<div class="watch_panel"></div>` : ''}
      <div class="vp_cols">
        <div class="vp_main">
          ${v.series ? html`<a href="${seriesUrl(v, v.season)}" class="vc_series">${v.series} · ${episode(v)}</a>` : ''}
          <h3 class="vp_title">${v.title}</h3>
          ${statusNote(v)}
          <div class="vp_meta">${avatar(v.owner, 'xs')} ${userLink(v.owner)} · ${fdate(v.created_at)} · ${views(v.views)}</div>
          ${v.description ? html`<div class="vp_desc">${fmt(v.description)}</div>` : ''}
          <div class="vp_like">${likeButton('video', v.id, v.likes, v.liked)}</div>
          ${commentsBlock({ type: 'video', id: v.id, comments: v.comments, total: v.comments.length, open: true })}
        </div>
        <div class="vp_side">
          ${laterButton(v)}
          ${v.next ? html`<a class="vp_next" href="#/video/${v.next.id}">${icon('next', 18)}<span>Наступна серія<b>${v.next.title}</b>${episode(v.next)}</span></a>` : ''}
          ${['fetch', 'importing'].includes(v.status) ? '' : html`${off.videoLink(okey, { title: v.title, duration: v.duration, thumb: v.thumb, at: v.created_at })}
          <a class="side_link" href="${media(v.url)}" target="_blank" rel="noopener" download>${icon('download', 18)}Завантажити файл</a>`}
          ${v.can_edit ? html`
            <a role="button" tabindex="0" class="side_link" data-act="video-edit" data-id="${v.id}" data-title="${v.title}" data-description="${v.description}" data-series="${v.series}" data-season="${v.season || 1}" data-episode="${v.episode || 1}">${icon('edit', 18)}Редагувати</a>
            ${fileButton(html`${icon('image', 18)}Завантажити постер`, 'video-poster', { accept: 'image/*', cls: 'side_link', data: { id: v.id } })}
            ${player ? html`<a role="button" tabindex="0" class="side_link" data-act="video-cover" data-id="${v.id}">${icon('image', 18)}Поточний кадр — на обкладинку</a>` : ''}` : ''}
          ${v.can_delete ? html`
            <a role="button" tabindex="0" class="side_link danger" data-act="video-delete" data-id="${v.id}">${icon('trash', 18)}Видалити${v.remote ? tr(' у себе') : ''}</a>` : ''}
          ${v.more.length ? html`<div class="vp_more_head">Ще від автора</div>
            <div class="vp_more">${v.more.map((m) => videoCard(m))}</div>` : ''}
        </div>
      </div>
    </div>`);
  const video = $('video', ctx.el);
  if (['importing', 'queued'].includes(v.status)) {
    // Після стиснення відкрити запрошення, не перериваючи розпочате відтворення.
    let timer;
    const check = async () => {
      const fresh = await get(`/videos/${v.id}`, { peek: 1 }).catch(() => null);
      if (!ctx.alive()) return;
      if (fresh && fresh.status !== v.status) {
        if (!video || v.status !== 'queued' || (!video.currentTime && video.paused)) return reload();
        if (fresh.status === 'ready') {
          $('.video_tools', ctx.el).insertAdjacentHTML('afterend', '<div class="watch_panel"></div>');
          bindWatchParty(ctx, fresh, video);
        }
      } else {
        timer = setTimeout(check, 3000);
      }
      const note = $('.vp_note', ctx.el);
      if (note && fresh) note.outerHTML = String(statusNote(fresh));
    };
    timer = setTimeout(check, 2000);
    ctx.onLeave(() => clearTimeout(timer));
  }
  if (!video) return; // відео ще перетворюється чи йде з іншого пристрою
  const finish = bindPlayback(video, v, ctx);
  const next = v.next && {
    label: tr('Наступна серія'),
    title: v.next.title,
    go() {
      finish();
      continueTo('/video/' + v.next.id, video);
    },
  };
  bindVideoPlayer(ctx, video, { cinema: continuation?.cinema, next });
  if (v.next && (v.next.status === 'ready' || (v.next.status === 'queued' && playable(v.next)) ||
      off.savedFor(off.videoKey(v.next.id), v.next.created_at))) bindNextEpisode(ctx, video, v.next);
  videoTools(ctx, video);
  if (v.status === 'ready') bindWatchParty(ctx, v, video);
  if (copy) video.addEventListener('play', () => off.touch(copy.id), { once: true });
  if (continuation) playContinued(ctx, video, continuation);
  ctx.onLeave(() => {
    if (!isDocked(video)) video.pause(); // грає далі у вікні в кутку — не зупиняти
  });
}

action('video-fetch', async (el) => {
  const r = await busy(el, () => post('/p2p/fetch', { video: Number(el.dataset.id) }));
  if (r) toast(r.near ? tr('Відео завантажується') : tr('Відео завантажиться першим, щойно пристрій, де воно є, буде поруч'));
  reload();
});

action('video-edit', (el) => {
  modal({
    title: tr('Редагування відео'),
    body: html`
      <label class="form_row"><span class="form_label">Назва</span><span class="form_input"><input name="title" maxlength="200" value="${el.dataset.title}"></span></label>
      <label class="form_row"><span class="form_label">Опис</span><span class="form_input"><textarea name="description" rows="4">${el.dataset.description}</textarea></span></label>${episodeForm(el.dataset)}`,
    buttons: [
      {
        text: tr('Зберегти'),
        primary: true,
        onClick: async (b) => {
          await patch(`/videos/${el.dataset.id}`, { ...readEpisode(b.body), title: $('[name=title]', b.body).value, description: $('[name=description]', b.body).value });
          reload();
        },
      },
      { text: tr('Скасувати') },
    ],
  });
});

uploadHandler('video-poster', async ([file], input) => {
  const img = await prepareImage(file, 1440);
  const fd = new FormData();
  fd.append('thumb', img.blob, img.name);
  const v = await upload(`/videos/${input.dataset.id}/thumb`, fd);
  if (!input.isConnected) return;
  const video = $('.vp_player video');
  if (video) video.poster = media(v.thumb);
  toast(tr('Постер оновлено'));
});

action('video-cover', async (el) => {
  const video = $('.vp_player video');
  if (!video?.videoWidth) throw new Error(tr('Спершу запустіть відео й зупиніть його на потрібному кадрі'));
  await busy(el, async () => {
    const blob = await frameFromVideo(video);
    if (!blob) throw new Error(tr('Не вдалося зняти кадр'));
    const fd = new FormData();
    fd.append('duration', video.duration || 0);
    fd.append('thumb', blob, 'thumb.jpg');
    const saved = await upload(`/videos/${el.dataset.id}/thumb`, fd);
    video.poster = media(saved.thumb);
    toast(tr('Обкладинку оновлено'));
  });
});

action('video-delete', async (el) => {
  if (!(await confirmBox(tr('Видалити відео? Файл буде видалено з сервера.'), { ok: tr('Видалити') }))) return;
  await del(`/videos/${el.dataset.id}`);
  go('/videos', { replace: true });
});
