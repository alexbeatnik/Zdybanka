import { get, patch, del, upload, on } from '../api.js';
import { html, $, action, busy, closeOverlays, formHandler, fileButton, uploadHandler, setTitle, pageHead, crumbs, tabs, modal, confirmBox, toast, pl, fdur } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { musicArt, libraryView, libraryData, libraryNav, libraryGrid, libraryHeading, isGrid, bindGrid, bindPlaylists, emptyLibrary } from '../components/music-library.js';
import { mountTrackList, collectionTracks, completeList, FIRST_PAGE } from '../components/track-list.js';
import { bindListening } from '../listening.js';
import * as player from '../player.js';
import { prepareImage, audioMeta, progressBox } from '../media.js';
import { go, reload } from '../router.js';
import { diskFolders, diskView } from './library.js';
import { diskTabHref } from '../lastplace.js';
import { listButton } from '../offline.js';
import { tr } from '../i18n.js';

export async function audioPage(ctx) {
  const tab = ['all', 'disk', 'together'].includes(ctx.query.tab) ? ctx.query.tab : 'user';
  const params = libraryView(ctx.query);
  const personal = tab === 'user' && params.view !== 'tracks';
  const uid = personal ? me().id : Number(ctx.query.id) || me().id;
  const self = uid === me().id;
  const q = ctx.query.q || '';
  const [folders, data, disk] = await Promise.all([
    tab === 'disk' ? [] : diskFolders('audio').catch(() => []),
    // перша сторінка невелика: решту список довантажує, коли людина гортає (track-list.js)
    tab === 'all' ? get('/audio/search', { q, limit: FIRST_PAGE })
      : personal ? libraryData(params)
      : tab === 'user' ? get('/audio', { user_id: uid, limit: FIRST_PAGE }) : { count: 0, items: [] },
    tab === 'disk' ? diskView('audio', ctx.query) : '',
  ]);
  if (!ctx.alive()) return;
  const owner = data.owner || me();
  setTitle(tab !== 'user' || self ? tr('Музика') : tr`${owner.name} — музика`);
  const grid = personal && isGrid(params);
  const plKey = grid ? null : player.registerList(data.items, ctx);
  const own = tab === 'user' && self && !personal;
  const title = tab === 'user' && !self ? crumbs([[`#/u/${uid}`, owner.name], tr('Музика')])
    : tr('Музика');
  const uploadButton = fileButton(html`${icon('upload', 16)}Завантажити`, 'audio', {
    accept: 'audio/*,.mp3,.ogg,.flac,.m4a,.wav,.opus', multiple: true, cls: 'btn btn_small',
  });

  ctx.render(html`
    <div class="page_block audio_page${own ? ' music_home' : ''}" data-library="${params.view}" data-playlist="${data.list?.id}">
      ${own ? musicBanner(data, plKey, uploadButton) : pageHead(title, uploadButton)}
      ${tabs([
        { key: 'user', text: self || tab !== 'user' ? tr('Моя музика') : tr('Музика'), href: self || tab !== 'user' ? '#/audio' : `#/audio?id=${uid}` },
        { key: 'all', text: tr('Уся мережа'), href: '#/audio?tab=all' },
        { key: 'together', text: tr('Разом'), href: '#/audio?tab=together' },
        folders.length || tab === 'disk' ? { key: 'disk', text: tr('Диск'), href: diskTabHref('audio') } : null,
      ].filter(Boolean), tab)}
      ${tab === 'together' ? html`<div class="listen_root"></div>` : tab === 'disk' ? disk : html`
      ${own || personal ? libraryNav(params) : ''}
      ${own || (personal && params.view === 'history') ? html`<div class="music_resume" hidden></div>` : ''}
      ${own ? html`<section class="music_shelf" hidden></section>` : ''}
      ${grid ? libraryGrid(params, data.items, data.invites) : html`
      ${personal ? libraryHeading(params, data) : ''}
      ${trackPanel({ tab, personal, view: params.view, own, data, self, q, plKey, uploadButton })}`}`}
    </div>
    <div class="audio_now" aria-label="Зараз грає">${player.controls('pl_page')}</div>`);
  player.updateUI();
  const resume = $('.music_resume', ctx.el);
  if (resume) bindResume(ctx, resume);
  if (own) bindShelf(ctx, data.items);
  if (personal && ['playlist', 'playlists'].includes(params.view)) bindPlaylists(ctx, data.list);
  if (tab === 'together') bindListening(ctx);
  else if (tab === 'disk') player.markRows(ctx.el);
  else if (grid) bindGrid(ctx);
  else mountTrackList(ctx, plKey, { own, editable: true, count: data.count, userId: tab === 'user' ? uid : null, q, library: personal ? params : null });
}

export function bindResume(ctx, root) {
  let version = 0;
  async function refresh() {
    const request = ++version;
    if (player.isPlaying() || document.body.classList.contains('in_session')) {
      root.hidden = true;
      return;
    }
    const data = await get('/audio/resume').catch(() => null);
    if (!ctx.alive() || request !== version) return;
    const item = data?.item;
    root.hidden = !item || player.atPosition(item);
    if (root.hidden) return;
    root.innerHTML = String(html`<button class="music_continue">
      ${icon('play', 21)}<span><small>Продовжити з ${fdur(item.position)}${item.queue?.total > 1 ? item.queue.items.length === item.queue.total ? ` · ${pl_(item.queue.total)}` : tr` · Доступно ${item.queue.items.length} з ${item.queue.total}` : ''}</small>
      <strong>${item.track.title} · ${item.track.artist}</strong>
      <progress value="${item.position}" max="${item.duration}"></progress></span>
    </button>
    <button class="icon_btn" aria-label="Прибрати з продовження">${icon('x', 17)}</button>`);
    $('.music_continue', root).onclick = () => player.resumeTrack(item);
    $('.icon_btn', root).onclick = (e) => busy(e.currentTarget, async () => {
      await del('/audio/resume', { rev: item.rev });
      refresh();
    }).catch((e) => {
      toast(e.message);
      refresh();
    });
  }
  refresh();
  for (const event of ['resume_changed', 'hello', 'player']) ctx.onLeave(on(event, refresh));
}

function playButtons(key) {
  return html`<button class="btn btn_small" data-act="audio-all" data-pl="${key}">${icon('play', 15)}Слухати все</button>
    <button class="btn btn_gray btn_small" data-act="audio-shuffle" data-pl="${key}" aria-label="Перемішати" title="Перемішати">${icon('shuffle', 16)}<span>Перемішати</span></button>`;
}

function musicBanner(data, key, uploadButton) {
  return html`<header class="music_banner">
    <div class="music_sleeve" aria-hidden="true"><span class="music_record"></span>${musicArt('album', tr('Світанок'), data.items.find((t) => t.cover)?.cover)}</div>
    <h2>Музика</h2>
    <p>${data.count ? pl_(data.count) + tr(' у бібліотеці') : tr('Ваша музична бібліотека')}</p>
    <div>${data.items.length ? playButtons(key) : uploadButton}</div>
  </header>`;
}

function bindShelf(ctx, library) {
  const root = $('.music_shelf', ctx.el);
  const filter = $('.audio_filter', ctx.el);
  const recent = [];
  const key = player.registerList(recent, ctx);
  function visibility() {
    root.hidden = !!filter?.value.trim() || !root.childElementCount;
  }
  function render() {
    if (!ctx.alive()) return;
    const artists = new Map();
    for (const track of library) {
      if (track.artist && !artists.has(track.artist)) artists.set(track.artist, track.cover);
      if (artists.size === 8) break;
    }
    const focused = root.querySelector(':focus-visible');
    const history = !!recent.length;
    if (!history && !artists.size) return;
    const title = history ? tr('Нещодавно слухали') : tr('З вашої бібліотеки');
    const link = history ? '#/audio?view=history' : '#/audio?view=artists';
    root.innerHTML = String(html`<div class="shelf_title"><h3>${title}</h3>
      <a href="${link}">${history ? tr('Уся історія') : tr('Усі виконавці')}${icon('chevron-right', 16)}</a></div>
      <div class="shelf_items">
      ${history ? recent.map((t, i) => html`<button data-act="play" data-pl="${key}" data-idx="${i}" data-track="${t.id}" title="${t.title} · ${t.artist}">
        ${musicArt('album', t.album || t.title, t.cover)}
        <span><b>${t.title}</b><small>${t.artist}</small></span>
        ${icon('play', 16, 'i_play')}${icon('pause', 16, 'i_pause')}</button>`)
        : [...artists].map(([artist, cover]) => html`<a href="#/audio?view=artist&artist=${encodeURIComponent(artist)}">
          ${musicArt('artist', artist, cover)}<b>${artist}</b>${icon('chevron-right', 17)}</a>`)}
      </div>`);
    visibility();
    mark();
    if (focused) {
      const next = focused.dataset.track ? $(`[data-track="${focused.dataset.track}"]`, root) : $('.shelf_title a', root);
      next?.focus();
    }
  }
  function mark() {
    for (const item of root.querySelectorAll('[data-track]')) {
      const playing = item.dataset.track === String(player.current()?.id) && player.isPlaying();
      item.setAttribute('aria-pressed', String(playing));
    }
  }
  filter?.addEventListener('input', visibility);
  ctx.onLeave(on('player', mark));
  let revision = 0;
  async function refresh() {
    const version = ++revision;
    const data = await get('/audio/library', { view: 'history', limit: 8 }).catch(() => null);
    if (!ctx.alive() || version !== revision) return;
    if (data) recent.splice(0, recent.length, ...data.items.filter((t) => t.status !== 'fetch'));
    render();
  }
  ctx.onLeave(on('audio_played', refresh));
  ctx.onLeave(on('audio_edited', render));
  refresh();
}

// Використовуємо ті самі параметри, що й при відкритті сторінки добірки.
action('music-quick', (el) => busy(el, async () => {
  const { hash } = $('a', el.closest('.music_tile'));
  const params = libraryView(Object.fromEntries(new URLSearchParams(hash.split('?')[1])));
  const items = await collectionTracks(params, () => el.isConnected);
  if (!el.isConnected) return;
  if (!items.some((t) => t.status !== 'fetch')) return toast(tr('Немає доступних треків на цьому пристрої'));
  player.playList(items);
}));

function trackPanel({ tab, personal, view, own, data, self, q, plKey, uploadButton }) {
  if (personal && !data.count) return emptyLibrary(view);
  return html`
      <div class="audio_toolbar">
        ${tab === 'all'
          ? html`<form data-form="audio-search" class="audio_search"><input type="search" name="q" value="${q}" placeholder="Виконавець або назва" aria-label="Пошук музики"><button type="submit" class="icon_btn" aria-label="Знайти">${icon('search', 19)}</button></form>`
          : html`<input type="search" class="audio_filter" maxlength="100" placeholder="Пошук у списку" aria-label="Пошук у списку">`}
        ${data.items.length ? own ? html`${uploadButton}${listButton(plKey)}` : playButtons(plKey) : ''}
      </div>
      ${tab === 'all' ? html`<div class="list_count">${pl_(data.count)}</div>` : ''}
      ${data.items.length
        ? html`<div class="audio_results" role="status"></div><div class="audio_list audio_list_big"></div>`
        : html`<div class="empty empty_big">${icon('music', 44)}<b>${tab === 'all' ? tr('Нічого не знайдено') : tr('Тут поки тихо')}</b>${self && tab === 'user' ? tr('Завантажте улюблені пісні або додайте їх із вкладки «Уся мережа».') : ''}</div>`}`;
}

const pl_ = (n) => pl(n, 'трек', 'треки', 'треків');

formHandler('audio-search', (f) => go(`/audio?tab=all&q=${encodeURIComponent(f.q.value.trim())}`));

for (const name of ['audio-all', 'audio-shuffle']) action(name, (el) => busy(el, async () => {
  const list = await completeList(el.dataset.pl);
  if (!list.length || !el.isConnected) return;
  if (name === 'audio-all') return player.playList(list);
  const shuffled = list.slice();
  for (let i = shuffled.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [shuffled[i], shuffled[j]] = [shuffled[j], shuffled[i]];
  }
  player.playList(shuffled);
}));

uploadHandler('track-cover', async ([file], el) => {
  const id = Number(el.dataset.id);
  const img = await prepareImage(file, 720);
  const fd = new FormData();
  fd.append('cover', img.blob, img.name);
  const result = await upload(`/audio/${id}/cover`, fd);
  player.changeMetadata(id, { cover: result.cover });
  reload();
});

uploadHandler('audio', async (files) => {
  const pb = progressBox(tr('Завантаження музики'));
  let ok = 0;
  const errors = [];
  try {
    for (let i = 0; i < files.length; i++) {
      const f = files[i];
      pb.set(tr`${i + 1} з ${files.length}: ${f.name}`, i / files.length, tr('Читаємо теги…'));
      try {
        const meta = await audioMeta(f);
        const fd = new FormData();
        fd.append('artist', meta.artist);
        fd.append('title', meta.title);
        fd.append('album', meta.album || '');
        fd.append('track_no', meta.track_no || 0);
        fd.append('duration', meta.duration || 0);
        fd.append('audio', f, f.name);
        await upload('/audio', fd, (p) => pb.set(null, (i + p) / files.length, `${Math.round(((i + p) / files.length) * 100)}%`));
        ok++;
      } catch (e) {
        errors.push(`${f.name}: ${e.message}`);
      }
    }
  } finally {
    pb.close();
  }
  if (ok) toast(tr`Завантажено: ${pl_(ok)}`);
  if (errors.length) modal({ title: tr('Не всі файли завантажено'), body: html`<div class="box_text">${errors.map((e) => html`<div>${e}</div>`)}</div>`, buttons: [{ text: tr('Закрити'), primary: true }] });
  go('/audio');
});

action('audio-remove', async (el) => {
  await del(`/audio/${el.dataset.id}/add`);
  const row = el.closest('.audio_row');
  row.classList.add('removed');
  el.outerHTML = String(html`<a role="button" tabindex="0" class="ar_act ar_add" data-act="audio-add" data-id="${el.dataset.id}" title="Повернути" aria-label="Повернути до моєї музики">${icon('plus', 16)}</a>`);
});

action('audio-edit', async (el) => {
  const row = el.closest('.audio_row');
  const id = Number(el.dataset.id);
  const track = player.listOf($('.ar_more', row)?.dataset.pl).find((t) => t.id === id);
  const box = modal({
    title: tr('Редагування треку'),
    body: html`
      <label class="form_row"><span class="form_label">Виконавець</span><span class="form_input"><input name="artist" maxlength="200" value="${$('.ar_artist', row).textContent}"></span></label>
      <label class="form_row"><span class="form_label">Назва</span><span class="form_input"><input name="title" maxlength="200" value="${$('.ar_title', row).textContent}"></span></label>
      <label class="form_row"><span class="form_label">Альбом</span><span class="form_input"><input name="album" maxlength="200" value="${track?.album || ''}"></span></label>
      <label class="form_row"><span class="form_label">Номер треку</span><span class="form_input"><input type="number" name="track_no" min="1" max="9999" value="${track?.track_no || ''}"></span></label>
      <label class="form_row"><span class="form_label"></span><span class="form_input"><a role="button" tabindex="0" class="btn btn_small btn_outline btn_danger" data-act="audio-delete-file" data-id="${id}">${icon('trash', 15)}Видалити файл із сервера</a></span></label>`,
    buttons: [
      {
        text: tr('Зберегти'),
        primary: true,
        onClick: async (b) => {
          const a = await patch(`/audio/${id}`, { artist: $('[name=artist]', b.body).value, title: $('[name=title]', b.body).value,
            album: $('[name=album]', b.body).value, track_no: $('[name=track_no]', b.body).value });
          player.changeMetadata(a.id, { artist: a.artist, title: a.title, album: a.album, track_no: a.track_no });
          $('.ar_play', row)?.setAttribute('aria-label', tr`Слухати: ${a.artist} – ${a.title}`);
          $('.ar_artist', row).textContent = a.artist;
          $('.ar_title', row).textContent = a.title;
          if (row.closest('[data-library="album"], [data-library="artist"]')) reload();
        },
      },
      { text: tr('Скасувати') },
    ],
  });
  return box;
});

action('audio-delete-file', async (el) => {
  if (!(await confirmBox(tr('Видалити файл із сервера? Він зникне в усіх, хто його додав.'), { ok: tr('Видалити') }))) return;
  await del(`/audio/${el.dataset.id}`);
  closeOverlays();
  reload();
});

