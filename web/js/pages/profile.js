import { get, post, del, media } from '../api.js';
import {
  html, $, action, fileButton, busy, avatarUrl, fmt, fbirthday, lastSeenText, setTitle, blockHead, plural, pl,
  confirmBox, toast, showError, raw, empty, emptyState, popover, MONTHS_GEN,
} from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { profileStyle } from '../profile-style.js';
import { statusBlock, editStatus, coverImage, editAppearance } from '../components/profile-editor.js';
import { mountWall } from '../components/wall.js';
import { registerList } from '../player.js';
import { mountTrackList } from '../components/track-list.js';
import { videoCard } from './videos.js';
import { reload } from '../router.js';
import { tr } from '../i18n.js';

function birthdayShort(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  return m ? `${Number(m[3])} ${MONTHS_GEN[Number(m[2]) - 1]}` : '';
}

function siteLink(s) {
  if (!s) return '';
  const href = /^https?:\/\//i.test(s) ? s : `http://${s}`;
  return html`<a href="${href}" target="_blank" rel="noopener noreferrer">${s}</a>`;
}

function infoRow(label, value, ico = '') {
  if (!value || (typeof value === 'string' && !value.trim())) return '';
  return html`<div class="info_row">${ico ? icon(ico, 18) : ''}<div class="info_label">${label}</div><div class="info_value">${value}</div></div>`;
}

export function friendGrid(list) {
  return html`<div class="friend_grid">${list.map((f) => html`
    <a href="#/u/${f.id}" class="fg_item"><img src="${avatarUrl(f)}" alt="" loading="lazy"><span class="fg_name">${f.first_name}</span></a>`)}</div>`;
}

function friendButton(u) {
  switch (u.friend_status) {
    case 'none':
      return html`<a role="button" tabindex="0" class="btn btn_gray" data-act="friend-add" data-id="${u.id}">${icon('user-plus', 18)}Додати в друзі</a>`;
    case 'requested':
      return html`<a role="button" tabindex="0" class="btn btn_outline" data-act="friend-remove" data-id="${u.id}" title="Скасувати заявку">${icon('check', 18)}Заявку надіслано</a>`;
    case 'incoming':
      return html`<a role="button" tabindex="0" class="btn" data-act="friend-add" data-id="${u.id}">${icon('user-plus', 18)}Прийняти заявку</a>
        <a role="button" tabindex="0" class="btn btn_gray" data-act="friend-remove" data-id="${u.id}">Відхилити</a>`;
    case 'friends':
      return html`<a role="button" tabindex="0" class="btn btn_gray" data-act="friend-menu" data-id="${u.id}">${icon('user-check', 18)}У друзях</a>`;
    default:
      return '';
  }
}

function profilePhotos(photos) {
  return html`${photos.map((p) => html`<a href="#/photo/${p.id}" data-act="photo-zoom" data-caption="${p.caption}"
    aria-label="${p.caption || tr('Переглянути фото ') + p.id}"><img src="${media(p.url)}" alt="" loading="lazy">
    ${p.caption ? html`<span>${p.caption}</span>` : ''}</a>`)}`;
}

function avatarBlock(u, self, style) {
  const image = html`<img src="${avatarUrl(u)}" alt="">`;
  return html`<div class="hero_ava" data-frame="${style.frame}">
    ${u.avatar ? html`<a href="${u.avatar_photo_id ? '#/photo/' + u.avatar_photo_id : '#/albums/' + u.id}"
      data-act="photo-zoom" aria-label="Переглянути фото профілю">${image}</a>` : image}
    ${self ? fileButton(html`${icon('camera', 18)}<span>Завантажити нове фото профілю</span>`, 'avatar',
      { accept: 'image/*', cls: 'ava_edit' }) : u.online ? html`<span class="hero_online" title="онлайн"></span>` : ''}
  </div>`;
}

function renderProfile(ctx, user, page) {
  ctx.render(page);
  const trigger = $('.cover_btn', ctx.el);
  if (!trigger) return;
  let dialog;
  ctx.onLeave(() => dialog?.close());
  const status = $('.profile_status.self', ctx.el);
  status.onclick = () => { dialog = editStatus(status); };
  const sky = $('.hero_cover', ctx.el);
  trigger.onclick = () => {
    dialog = editAppearance(user, sky, () => {
      if (!ctx.alive()) return;
      sky.dataset.backdrop = user.style.backdrop;
      $('.profile_sky', sky).innerHTML = String(coverImage(user.cover, user.style));
      $('.hero_ava', ctx.el).dataset.frame = user.style.frame;
    });
  };
}

const TABS = [
  ['posts', tr('Дописи')], ['info', tr('Інформація')], ['photos', tr('Фото')], ['videos', tr('Відео')], ['music', tr('Музика')],
];

export async function profilePage(ctx) {
  const id = Number(ctx.params.id);
  const tab = TABS.some(([k]) => k === ctx.query.tab) ? ctx.query.tab : 'posts';
  const [u, data] = await Promise.all([
    get(`/users/${id}`),
    // профіль друга іншої людини пристрою (hidden) — без дописів, фото, відео й музики: їх бачать лише його друзі
    tab === 'photos' ? Promise.all([get(`/users/${id}/albums`), get(`/users/${id}/photos`, { limit: 24 })])
      : tab === 'videos' ? get('/videos', { user_id: id, limit: 200 })
      : tab === 'music' ? get('/audio', { user_id: id }) : null,
  ]);
  if (!ctx.alive()) return;
  const self = u.id === me().id;
  setTitle(u.name);
  const c = u.counters;
  const base = `#/u/${u.id}`;
  const tabHref = (k) => (k === 'posts' ? base : `${base}?tab=${k}`);

  const chips = [
    u.city ? html`<span class="chip">${icon('pin', 15)}${u.city}</span>` : '',
    u.birthday ? html`<span class="chip">${icon('cake', 15)}${birthdayShort(u.birthday)}</span>` : '',
    u.job ? html`<span class="chip">${icon('briefcase', 15)}${u.job}</span>` : '',
  ].filter(Boolean);

  const style = profileStyle(u.style);
  const hero = html`
    <section class="hero profile_header">
      <div class="hero_cover" data-backdrop="${style.backdrop}">
        <div class="profile_sky">${coverImage(u.cover, style)}</div>
        ${self ? html`<button type="button" class="cover_btn" aria-label="Оформлення профілю" title="Оформлення профілю">${icon('edit', 17)}<span>Оформлення</span></button>` : ''}
      </div>
      <div class="hero_row">
        ${avatarBlock(u, self, style)}
        <div class="hero_main">
          <h1 class="hero_name">${u.name}${u.is_admin ? html`<span class="badge">адмін</span>` : ''}
            ${!self ? html`<span class="hero_seen${u.online ? ' on' : ''}">${lastSeenText(u)}</span>` : ''}</h1>
          ${statusBlock(u, self)}
          ${chips.length ? html`<div class="hero_chips">${chips}</div>` : ''}
        </div>
        <div class="hero_actions">
          ${self
            ? html`<a class="btn" href="#/edit">${icon('edit', 18)}Редагувати профіль</a>`
            : html`<a class="btn" href="#/chat/${u.id}">${icon('chat', 18)}Написати</a>
                ${friendButton(u)}
                <a role="button" tabindex="0" class="btn btn_gray" data-act="poke" data-id="${u.id}" title="Помахати" aria-label="Помахати">👋</a>`}
        </div>
      </div>
      ${u.hidden ? '' : html`<div class="hero_stats">
        <a class="hero_stat" href="#/friends?id=${u.id}">${icon('users', 18)}<b>${c.friends}</b>${plural(c.friends, 'друг', 'друзі', 'друзів')}</a>
        <a class="hero_stat" href="${tabHref('photos')}">${icon('image', 18)}<b>${c.photos}</b>фото</a>
        <a class="hero_stat" href="${tabHref('videos')}">${icon('video', 18)}<b>${c.videos}</b>відео</a>
        <a class="hero_stat" href="${tabHref('music')}">${icon('music', 18)}<b>${c.audios}</b>${plural(c.audios, 'трек', 'треки', 'треків')}</a>
      </div>
      <nav class="hero_tabs" aria-label="Розділи профілю">
        ${TABS.map(([k, t]) => html`<a href="${tabHref(k)}" class="hero_tab${k === tab ? ' active' : ''}"${k === tab ? html` aria-current="page"` : ''}>${t}</a>`)}
      </nav>`}
    </section>`;

  if (u.hidden) {
    ctx.render(html`<div class="profile">${hero}
      <div class="page_block">${empty(tr`${u.first_name} — друг іншої людини на цьому пристрої. Дописи, фото, відео й музику бачать лише друзі.`)}</div>
      ${u.mutual_friends.length ? html`<div class="page_block">
        ${blockHead(tr('Спільні друзі'), { count: c.mutual, right: html`<a href="#/friends?id=${u.id}&section=mutual">Усі</a>` })}
        ${friendGrid(u.mutual_friends)}
      </div>` : ''}
    </div>`);
    return;
  }

  if (tab === 'posts') {
    renderProfile(ctx, u, html`
      <div class="profile">
        ${hero}
        <div class="cols">
          <div class="cols_main profile_wall"></div>
          <button type="button" class="profile_details" aria-expanded="false" aria-controls="profile_details">
            ${icon('user', 17)}Огляд профілю${icon('chevron-down', 18)}
          </button>
          <aside id="profile_details" class="cols_side">${sideCards(u, self)}</aside>
        </div>
      </div>`);
    const toggle = $('.profile_details', ctx.el);
    toggle.onclick = () => toggle.setAttribute('aria-expanded', String(toggle.getAttribute('aria-expanded') !== 'true'));
    await mountWall($('.profile_wall', ctx.el), {
      ownerId: u.id, ownerName: u.name, onLeave: ctx.onLeave,
      placeholder: self ? tr('Що у вас нового?') : tr('Залиште допис на цій сторінці…'),
    });
    return;
  }

  let body;
  let key;
  if (tab === 'info') body = infoTab(u, self);
  else if (tab === 'photos') {
    const [albums, photos] = data;
    body = html`<div class="page_block profile_media">
      ${blockHead(tr('Фотографії'), { count: photos.count, right: html`<a href="#/albums/${u.id}">Усі альбоми ${icon('chevron-right', 16)}</a>` })}
      ${photos.items.length ? html`<div class="profile_gallery" data-photo-group>${profilePhotos(photos.items)}</div>
        ${photos.items.length < photos.count ? html`<button type="button" class="gallery_more show_more">Показати ще фото</button>` : ''}`
        : emptyState('image', tr('Фотографій поки немає'), { actions: self ? html`<a class="btn" href="#/albums/${u.id}">До альбомів</a>` : '' })}
    </div>
    ${albums.items.length ? html`<div class="page_block profile_media">
      ${blockHead(tr('Альбоми'), { count: albums.items.length })}
      ${albumsGrid(albums.items)}
    </div>` : ''}`;
  } else if (tab === 'videos') {
    body = html`<div class="page_block">
      ${blockHead(tr('Відео'), { count: data.count || '', right: self ? html`<a href="#/videos">Додати відео</a>` : '' })}
      ${data.items.length ? html`<div class="video_grid">${data.items.map((v) => videoCard(v))}</div>` : empty(tr('Відео поки немає.'))}
    </div>`;
  } else {
    key = registerList(data.items, ctx);
    body = html`<div class="page_block">
      ${blockHead(tr('Музика'), { count: data.count || '', right: data.items.length ? html`<a role="button" tabindex="0" class="btn btn_small" data-act="audio-all" data-pl="${key}">${icon('play', 14)}Слухати все</a>` : '' })}
      ${data.items.length ? html`<div class="audio_list audio_list_big"></div>` : empty(tr('Музики поки немає.'))}
    </div>`;
  }
  renderProfile(ctx, u, html`<div class="profile">${hero}${body}</div>`);
  if (tab === 'photos') {
    const more = $('.gallery_more', ctx.el);
    const grid = $('.profile_gallery', ctx.el);
    if (more) more.onclick = () => busy(more, async () => {
      const next = await get(`/users/${id}/photos`, { offset: grid.children.length, limit: 24 });
      if (!ctx.alive()) return;
      grid.insertAdjacentHTML('beforeend', String(profilePhotos(next.items)));
      more.hidden = grid.children.length >= next.count;
    }).catch(showError);
  }
  if (key) mountTrackList(ctx, key, { own: self, count: data.count, userId: u.id });
}

function albumsGrid(items) {
  const KIND = { profile: tr('Фото профілю'), wall: tr('Фото з дописів') };
  return html`<div class="albums_grid">${items.map((a) => html`
    <a class="album_item" href="#/album/${a.id}">
      <span class="album_cover">${a.cover ? html`<img src="${media(a.cover)}" alt="" loading="lazy">` : html`<span class="album_nocover"></span>`}</span>
      <span class="album_title">${KIND[a.kind] || a.title}</span>
      <span class="album_meta">${pl(a.count, 'фото', 'фото', 'фото')}</span>
    </a>`)}</div>`;
}

function sideCards(u, self) {
  const c = u.counters;
  const about = [
    u.hometown ? infoRow(tr('Родом з'), u.hometown, 'pin') : '',
    u.birthday ? infoRow(tr('День народження'), fbirthday(u.birthday), 'cake') : '',
    u.university ? infoRow(tr('Навчання'), u.university, 'school') : '',
    u.phone ? infoRow(tr('Телефон'), u.phone, 'phone') : '',
  ].filter(Boolean);
  return html`
    <div class="card">
      ${blockHead(tr('Про себе'), { right: html`<a href="#/u/${u.id}?tab=info">Детальніше</a>` })}
      ${u.about ? html`<p class="club_desc">${fmt(u.about.length > 220 ? `${u.about.slice(0, 220)}…` : u.about)}</p>` : ''}
      ${about.length ? html`<div class="info_rows side_info">${about}</div>`
        : !u.about ? html`<div class="profile_empty_info">${self ? html`Розкажіть про себе — <a href="#/edit">заповніть профіль</a>.` : tr('Інформації поки немає.')}</div>` : ''}
    </div>
    ${u.photos.length ? html`<div class="card">
      ${blockHead(tr('Фото'), { count: c.photos, right: html`<a href="#/u/${u.id}?tab=photos">Усі</a>` })}
      <div class="profile_photos" data-photo-group>${profilePhotos(u.photos)}</div>
    </div>` : ''}
    ${c.friends ? html`<div class="card">
      ${blockHead(tr('Друзі'), { count: c.friends, right: html`<a href="#/friends?id=${u.id}">Усі</a>` })}
      ${friendGrid(u.friends)}
    </div>` : ''}
    ${u.mutual_friends.length ? html`<div class="card">
      ${blockHead(tr('Спільні друзі'), { count: c.mutual, right: html`<a href="#/friends?id=${u.id}&section=mutual">Усі</a>` })}
      ${friendGrid(u.mutual_friends)}
    </div>` : ''}`;
}

function infoTab(u, self) {
  const section = (title, rows) => {
    const r = rows.filter(Boolean);
    return r.length ? html`<div class="info_section"><h3>${title}</h3><div class="info_rows">${r}</div></div>` : '';
  };
  const parts = [
    section(tr('Основне'), [
      infoRow(tr('День народження'), fbirthday(u.birthday), 'cake'),
      infoRow(tr('Рідне місто'), u.hometown, 'pin'),
    ]),
    section(tr('Контакти'), [
      infoRow(tr('Місто'), u.city, 'pin'),
      infoRow(tr('Телефон'), u.phone, 'phone'),
      infoRow(tr('Сайт'), siteLink(u.site), 'link'),
    ]),
    section(tr('Освіта й робота'), [
      infoRow(tr('Школа'), u.school, 'school'),
      infoRow(tr('Університет'), u.university, 'school'),
      infoRow(tr('Робота'), u.job, 'briefcase'),
    ]),
    section(tr('Інтереси'), [
      infoRow(tr('Діяльність'), u.activities),
      infoRow(tr('Інтереси'), u.interests),
      infoRow(tr('Улюблена музика'), u.music),
      infoRow(tr('Улюблені фільми'), u.movies),
      infoRow(tr('Улюблені книги'), u.books),
      infoRow(tr('Улюблені ігри'), u.games),
      infoRow(tr('Улюблені цитати'), u.quotes && fmt(u.quotes)),
    ]),
    u.about ? html`<div class="info_section"><h3>Про себе</h3><p class="club_desc">${fmt(u.about)}</p></div>` : '',
  ].filter(Boolean);
  return html`<div class="page_block">
    ${blockHead(tr('Інформація'), { right: self ? html`<a href="#/edit">Редагувати</a>` : '' })}
    ${parts.length ? parts : empty(self ? tr('Ви ще нічого не розповіли про себе.') : tr('Інформації поки немає.'))}
  </div>`;
}

action('friend-add', async (el) => {
  await busy(el, () => post(`/friends/${el.dataset.id}`));
  reload();
});

action('friend-remove', async (el) => {
  if (el.dataset.confirm && !(await confirmBox(tr('Видалити цю людину з друзів?'), { ok: tr('Видалити') }))) return;
  await del(`/friends/${el.dataset.id}`);
  reload();
});

action('friend-menu', (el) => {
  popover(el, [
    { text: tr('Видалити з друзів'), icon: 'x', danger: true, onClick: async () => {
      if (!(await confirmBox(tr('Видалити цю людину з друзів?'), { ok: tr('Видалити') }))) return;
      await del(`/friends/${el.dataset.id}`);
      reload();
    } },
  ], { align: 'left' });
});

action('poke', async (el) => {
  await post(`/users/${el.dataset.id}/poke`);
  toast(tr('👋 Ви помахали! Людина побачить це у сповіщеннях.'));
});

export { raw };
