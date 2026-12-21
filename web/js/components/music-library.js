import { get, post, put, patch, del, media, on } from '../api.js';
import { $, $$, html, pl, modal, action, toast, confirmBox, busy, debounce, showError, popover } from '../ui.js';
import { me } from '../state.js';
import { inviteFriends } from './session-invite.js';
import { icon } from '../icons.js';
import { go, reload } from '../router.js';
import { tr } from '../i18n.js';

const sections = {
  tracks: [tr('Треки'), 'music'], playlists: [tr('Плейлисти'), 'playlist'], favorites: [tr('Улюблені'), 'heart'],
  albums: [tr('Альбоми'), 'disc'], artists: [tr('Виконавці'), 'mic'], history: [tr('Історія'), 'clock'],
};
const parents = { album: 'albums', artist: 'artists', playlist: 'playlists' };
const href = (view, args = {}) => view === 'tracks' ? '#/audio' : '#/audio?' + new URLSearchParams({ view, ...args });
const playlists = '/audio/playlists';
const tracks = (n) => pl(n, 'трек', 'треки', 'треків');

export function libraryView(query) {
  const view = query.view;
  if (view === 'playlist') return { view, id: Number(query.id) };
  if (view === 'artist' || view === 'album') return { view, artist: query.artist || '', album: query.album || '' };
  return { view: Object.hasOwn(sections, view) ? view : 'tracks' };
}

export function libraryData(params) {
  const { view } = params;
  if (view === 'playlists') return get(playlists);
  if (view === 'albums' || view === 'artists') return get('/audio/groups', { by: view });
  // плейлист — цілком (його впорядковують перетягуванням), решта — першою сторінкою (track-list.js довантажує)
  return get('/audio/library', view === 'playlist' ? params : { ...params, limit: 100 });
}

export function libraryNav({ view }) {
  const current = parents[view] || view;
  return html`<nav class="music_nav" aria-label="Моя музика">
    ${Object.entries(sections).map(([key, [name, ico]]) => html`<a href="${href(key)}"${key === current ? html` aria-current="page"` : ''}>
      ${icon(ico, 19)}<span>${name}</span></a>`)}
  </nav>`;
}

export const isGrid = ({ view }) => ['artists', 'albums', 'playlists'].includes(view);

// Одна обкладинка для картки та заголовка незалежно від місця у списку.
export function musicArt(view, name, cover) {
  let hash = 0;
  for (const ch of name) hash = (hash * 31 + ch.codePointAt(0)) >>> 0;
  const initials = name.trim().split(/\s+/).slice(0, 2).map((part) => Array.from(part)[0]).join('').toUpperCase();
  return html`<span aria-hidden="true" class="music_art art_${view} art_tone_${hash % 6}">
    ${cover ? html`<img loading="lazy" src="${media(cover)}" alt="">`
      : view === 'artist' ? html`<b>${initials || '♪'}</b>`
      : html`<span class="music_print"></span>${view === 'playlist' ? icon('playlist', 32) : ''}`}
  </span>`;
}

function tile(view, item) {
  const { title, id, artist, album, count, cover } = item;
  const name = title || (view === 'artists' ? artist : album || tr('Без альбому'));
  const type = view === 'artists' ? 'artist' : view === 'albums' ? 'album' : 'playlist';
  const link = href(type, type === 'artist' ? { artist } : type === 'album' ? { artist, album } : { id });
  return html`<div class="music_tile" data-find="${name} ${artist || ''}">
    <a href="${link}" aria-label="${name}" aria-description="${type === 'album' ? artist + ' · ' : ''}${item.members ? tr('Спільний · ') : ''}${tracks(count)}">
      ${musicArt(type, name, cover)}
      <strong title="${name}">${name}</strong>
      ${type === 'album' ? html`<small title="${artist}">${artist}</small>` : ''}
      <small>${item.members ? html`${icon('users', 14)} Спільний · ` : ''}${tracks(count)}</small>
    </a>
    ${count ? html`<button type="button" class="music_quick" data-act="music-quick"
      title="Слухати · ${name}" aria-label="Слухати · ${name}">${icon('play', 17)}</button>` : ''}
  </div>`;
}

export function libraryGrid({ view }, items, invites = []) {
  const lists = view === 'playlists';
  return html`<div class="music_heading">
    <h3>${sections[view][0]} <small>${items.length}</small></h3>
    ${lists ? html`<button class="btn btn_small" data-act="playlist-new">${icon('plus', 16)}Створити</button>` : ''}
  </div>
  ${invites.map((list) => html`<div class="music_invitation" data-id="${list.id}">
    <div><small>${list.owner} запрошує редагувати плейлист</small><strong>${list.title}</strong></div>
    <button class="btn btn_small" data-act="playlist-join">Приєднатися</button>
    <button class="btn btn_small btn_gray" data-act="playlist-decline">Відхилити</button>
  </div>`)}
  ${items.length ? html`
    ${items.length > 6 ? html`<input type="search" class="music_find" placeholder="Пошук за назвою" aria-label="Пошук за назвою">` : ''}
    <div class="music_grid music_${view}">${items.map((item) => tile(view, item))}</div>
    <div class="empty music_no_match" hidden>Нічого не знайдено</div>` : invites.length ? '' : html`<div class="empty empty_big">
      ${icon(sections[view][1], 40)}<b>${lists ? tr('Створіть перший плейлист') : tr('Тут поки тихо')}</b>
      ${lists ? tr('Додавайте треки через меню «•••». Запрошуйте друзів, щоб складати плейлисти разом.') : html`<a href="#/audio?tab=all">Знайти музику в мережі</a>`}
    </div>`}`;
}

export function bindGrid(ctx) {
  const input = $('.music_find', ctx.el);
  if (!input) return;
  const tiles = $$('.music_tile', ctx.el);
  input.oninput = () => {
    const q = input.value.trim().toLowerCase();
    for (const el of tiles) el.hidden = !el.dataset.find.toLowerCase().includes(q);
    $('.music_no_match', ctx.el).hidden = tiles.some((el) => !el.hidden);
  };
}

export function libraryHeading({ view, artist, album }, data) {
  if (view === 'tracks') return '';
  const title = data.list?.title || (view === 'album' ? album || tr('Без альбому') : artist || sections[view][0]);
  const back = parents[view];
  const cover = data.items.find((track) => track.cover)?.cover;
  return html`<div class="music_heading${back ? ' music_detail' : ''}">
    ${back ? musicArt(view, title, cover) : ''}
    <div class="music_detail_name">${back ? html`<a class="music_back" href="${href(back)}">${icon('chevron-left', 15)}${sections[back][0]}</a>` : ''}
      <h3>${title}</h3>
      <small>${view === 'album' ? artist + ' · ' : ''}${tracks(data.count)}</small>
      ${data.list?.remote ? html`<small class="music_status">${icon('wifi', 15)}
        ${data.list.waiting ? tr('Очікуємо на власника') : data.list.pending ? tr('Зміни очікують на синхронізацію') : tr('Спільний плейлист P2P')}</small>` : ''}
      ${data.list?.missing ? html`<small class="music_status">Ще немає на цьому пристрої · ${data.list.missing}</small>` : ''}</div>
    ${data.list ? html`<div class="music_actions">
      <button class="btn btn_small" data-act="playlist-pick" data-id="${data.list.id}">${icon('plus', 16)}Додати трек</button>
      <button class="btn btn_gray btn_small" data-people>${icon('users', 17)} Учасники${data.list.remote ? '' : ' · ' + (1 + data.list.members.filter((m) => m.joined).length)}</button>
      ${data.list.user_id === me().id ? html`<button class="icon_btn" data-act="playlist-options" data-id="${data.list.id}" data-title="${title}" aria-label="Дії з плейлистом">${icon('more', 19)}</button>` : ''}
    </div>` : ''}
    ${view === 'history' && data.count ? html`<button class="btn btn_gray btn_small" data-act="history-clear">Очистити історію</button>` : ''}
  </div>`;
}

export function emptyLibrary(view) {
  const info = {
    playlist: tr('Натисніть «Додати трек», щоб наповнити плейлист.'),
    favorites: tr('Натисніть сердечко біля треку, щоб додати його сюди.'),
    history: tr('Тут з’являться останні прослухані треки з музичної бібліотеки.'),
  };
  return html`<div class="empty empty_big">${icon(sections[parents[view] || view][1], 40)}
    ${info[view] || tr('Треків більше немає.')}<a href="#/audio">До моєї музики</a></div>`;
}

function nameDialog({ id, title = '', audio_id } = {}) {
  const box = modal({
    title: id ? tr('Перейменувати плейлист') : tr('Новий плейлист'),
    body: html`<label class="music_label">Назва плейлиста<input maxlength="100" class="box_input" value="${title}" placeholder="Наприклад, Дорога додому"></label>
      ${id ? '' : html`<small>Плейлист приватний, поки ви не запросите друзів.</small>`}`,
    buttons: [{ text: id ? tr('Зберегти') : tr('Створити'), primary: true, onClick: async (b) => {
      const value = $('input', b.body).value.trim();
      if (!value) throw new Error(tr('Введіть назву плейлиста'));
      const list = id ? await patch(playlists + '/' + id, { title: value }) : await post(playlists, { title: value, audio_id });
      if (!b.el.isConnected) return;
      if (audio_id) toast(tr`Додано до «${list.title}»`);
      else go(href('playlist', { id: list.id }).slice(1));
    } }, { text: tr('Скасувати') }],
  });
  $('input', box.body).onkeydown = (e) => { if (e.key === 'Enter') box.buttons[0].click(); };
}
action('playlist-new', () => nameDialog());

action('playlist-join', (el) => busy(el, async () => {
  const id = el.closest('[data-id]').dataset.id;
  await post(playlists + '/' + id + '/join');
  if (el.isConnected) go('/audio?view=playlist&id=' + id);
}));
action('playlist-decline', (el) => busy(el, async () => {
  await del(playlists + '/' + el.closest('[data-id]').dataset.id + '/members/' + me().id);
  if (el.isConnected) reload();
}));

export function bindPlaylists(ctx, list) {
  ctx.onLeave(on('playlist_changed', ({ id, removed }) => {
    if (list && id !== list.id) return;
    if (list && removed) {
      toast(tr('Доступ до плейлиста завершено'));
      go('/audio?view=playlists');
    } else if (!$('.box_layer, dialog[open], .audio_filter:focus, .music_find:focus')) reload();
  }));
  if (!list) return;
  const owner = list.user_id === me().id;
  const path = playlists + '/' + list.id;
  $('[data-people]', ctx.el).onclick = () => {
    const box = modal({
      title: tr('Учасники плейлиста'),
      body: html`${list.remote ? html`<p>На цьому вузлі показано лише вас і власника.</p>` : ''}
        ${owner && !list.members.length ? html`<p>Після першого запрошення плейлист стане спільним. Керувати ним можна буде з цього вузла. На інших ваших вузлах приватна копія зникне.</p>` : ''}
        <p>Учасники можуть додавати й прибирати треки та змінювати їхній порядок.</p>
        <div class="music_person"><b>${list.owner.name}</b><small>Власник</small></div>
        ${list.members.map((u) => html`<div class="music_person">
          <b>${u.name}</b><small>${u.joined ? tr('Учасник') : tr('Запрошено')}</small>
          ${owner ? html`<button class="icon_btn" data-remove="${u.id}" aria-label="Відкликати доступ для ${u.name}">${icon('x', 16)}</button>` : ''}
        </div>`)}`,
      buttons: [{ text: tr('Закрити') }, owner ? { text: tr('Запросити друзів'), primary: true, onClick: async () => {
        await inviteFriends([me().id, ...list.members.map((m) => m.id)], ctx.alive, async (members) => {
          await post(path + '/invite', { members });
          if (ctx.alive()) reload();
        }, { playlist: true });
      } } : { text: tr('Вийти з плейлиста'), onClick: async () => {
        if (!await confirmBox(tr`Вийти з плейлиста «${list.title}»?`, { ok: tr('Вийти') })) return false;
        await del(path + '/members/' + me().id);
        if (ctx.alive()) go('/audio?view=playlists');
      } }],
    });
    for (const b of $$('[data-remove]', box.body)) b.onclick = () => busy(b, async () => {
      if (!await confirmBox(tr`Відкликати доступ для ${$('b', b.parentElement).textContent}?`, { ok: tr('Відкликати') })) return;
      await del(path + '/members/' + b.dataset.remove);
      box.close();
      if (ctx.alive()) reload();
    }).catch(showError);
  };
}

action('playlist-options', (el) => {
  const { id, title } = el.dataset;
  popover(el, [
    { text: tr('Перейменувати'), icon: 'edit', onClick: () => nameDialog({ id, title }) },
    { text: tr('Видалити плейлист'), icon: 'trash', danger: true, onClick: async () => {
      if (!(await confirmBox(tr`Видалити «${title}»? Самі треки залишаться.`, { ok: tr('Видалити') }))) return;
      await del(playlists + '/' + id);
      go('/audio?view=playlists');
    } },
  ]);
});

async function choosePlaylist(track) {
  const box = modal({ title: tr('Додати до плейлиста'), body: html`<p>${track.title} · ${track.artist}</p>
    <button class="btn btn_small" data-new>${icon('plus', 16)}Новий плейлист</button><div class="music_pick"></div>` });
  $('[data-new]', box.body).onclick = () => { box.close(); nameDialog({ audio_id: track.id }); };
  const { items } = await get(playlists, { audio_id: track.id });
  const root = $('.music_pick', box.body);
  root.innerHTML = String(html`${items.map((l) => html`<button data-id="${l.id}" ${l.included ? 'disabled' : ''}>
    ${icon(l.included ? 'check' : 'playlist', 18)}<span>${l.title}</span><small>${l.included ? tr('У плейлисті') : tracks(l.count)}</small></button>`)}`);
  root.onclick = (e) => {
    const el = e.target.closest('button');
    if (!el) return;
    busy(el, async () => {
      await put(playlists + '/' + el.dataset.id + '/' + track.id, {});
      box.close();
      toast(tr('Трек додано до плейлиста'));
    }).catch(showError);
  };
}

action('playlist-pick', (el) => {
  const box = modal({ title: tr('Додати трек'), body: html`<input class="box_input" type="search" aria-label="Знайти трек" placeholder="Назва або виконавець" maxlength="100">
    <div class="music_pick"></div>` });
  const input = $('input', box.body);
  const root = $('.music_pick', box.body);
  let seq = 0;
  async function find(version, offset = 0) {
    if (!box.el.isConnected || version !== seq) return;
    const { items, count } = await get('/audio/search', {
      q: input.value.trim(), exclude_playlist: el.dataset.id, limit: 50, offset,
    });
    if (seq !== version || !box.el.isConnected) return;
    if (!offset) root.replaceChildren();
    $('[data-offset]', root)?.remove();
    const next = offset + items.length;
    root.insertAdjacentHTML('beforeend', String(html`
      ${items.map((a) => html`<button data-id="${a.id}">${icon('plus', 18)}
        <span>${a.title}<small>${a.artist}</small></span></button>`)}
      ${next < count && items.length ? html`<button data-offset="${next}">Показати ще</button>` : ''}
      ${!count ? html`<div class="empty">${input.value.trim() ? tr('Нічого не знайдено') : tr('Усі доступні треки вже в плейлисті')}</div>` : ''}`));
  }
  const run = (v) => find(v).catch(showError);
  const later = debounce(run, 200);
  input.oninput = () => { root.replaceChildren(); later(++seq); };
  run(seq);
  root.onclick = (e) => {
    const choice = e.target.closest('button');
    if (!choice) return;
    if (choice.dataset.offset) return busy(choice, () => find(seq, Number(choice.dataset.offset))).catch(showError);
    busy(choice, async () => {
      await put(playlists + '/' + el.dataset.id + '/' + choice.dataset.id, {});
      box.close();
      if (el.isConnected) reload();
    }).catch(showError);
  };
});

action('history-clear', async () => {
  if (!(await confirmBox(tr('Очистити всю історію прослуховування цього профілю?'), { ok: tr('Очистити') }))) return;
  await del('/audio/history');
  reload();
});

export function collectionActions(track, row) {
  if (!Number.isSafeInteger(track?.id) || track.id <= 0 || track.offline_id) return [];
  const container = row.closest('.audio_page');
  const list = container?.dataset.playlist;
  const path = playlists + '/' + list + '/' + track.id;
  const update = async (direction) => {
    if (direction) await patch(path, { direction });
    else await del(path);
    if (row.isConnected) reload();
  };
  return [
    { text: tr('Додати до плейлиста'), icon: 'playlist', onClick: () => choosePlaylist(track) },
    list && { text: tr('Перемістити вище'), icon: 'chevron-up', onClick: () => update('up') },
    list && { text: tr('Перемістити нижче'), icon: 'chevron-down', onClick: () => update('down') },
    list && { text: tr('Прибрати з плейлиста'), icon: 'x', onClick: () => update() },
    track.played_at && { text: tr('Прибрати з історії'), icon: 'x', onClick: async () => {
      await del('/audio/history/' + track.id);
      if (row.isConnected) reload();
    } },
  ];
}

on('favorite_changed', ({ id, favorite }) => {
  if ($('[data-library="favorites"]') && !$('.audio_filter:focus')) return reload();
  for (const el of $$(`.music_favorite[data-id="${id}"]`)) paintFavorite(el, favorite);
});

action('audio-favorite', (el) => busy(el, async () => {
  const favorite = el.getAttribute('aria-pressed') !== 'true';
  await put('/audio/' + el.dataset.id + '/favorite', { favorite });
  if (!el.isConnected) return;
  if (!favorite && el.closest('[data-library="favorites"]')) return reload();
  paintFavorite(el, favorite);
}));

function paintFavorite(el, favorite) {
  el.setAttribute('aria-pressed', String(favorite));
  el.setAttribute('aria-label', favorite ? tr('Прибрати з улюблених') : tr('До улюблених'));
  el.innerHTML = String(icon(favorite ? 'heart-fill' : 'heart', 18));
}
