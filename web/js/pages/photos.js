import { get, put, post, patch, del, upload, media } from '../api.js';
import {
  html, $, action, setTitle, pageHead, crumbs, modal, confirmBox, toast, pl, fdate, fmt, avatar, userLink, busy, fileButton, uploadHandler, popover, dropZone, tabs,
} from '../ui.js';
import { icon } from '../icons.js';
import { me, setMe } from '../state.js';
import { swipePhotos } from '../components/photo-viewer.js';
import { commentsBlock, likeButton } from '../components/wall.js';
import { prepareImage, progressBox } from '../media.js';
import { go, reload, canGoBack } from '../router.js';
import { diskFolders, diskView } from './library.js';
import { tr } from '../i18n.js';

const KIND_NAMES = { profile: tr('Фото профілю'), wall: tr('Фото з дописів') };
const photos = (n) => pl(n, 'фото', 'фото', 'фото');
const emptyBig = (ic, title, text = '') => html`<div class="empty empty_big">${icon(ic, 44)}<b>${title}</b>${text}</div>`;

export async function albumsPage(ctx) {
  const uid = Number(ctx.params.id);
  const self = uid === me().id;
  // свої фото — альбоми й, якщо адміністратор підключив папки з фото, вкладка «Диск» (див. library.js)
  const disk = self && ctx.query.tab === 'disk';
  const [data, folders, diskBody] = await Promise.all([
    disk ? { items: [], owner: me() } : get(`/users/${uid}/albums`),
    self ? diskFolders('photo').catch(() => []) : [],
    disk ? diskView('photo', ctx.query) : '',
  ]);
  setTitle(self ? tr('Фото') : tr`${data.owner.name} — фото`);
  const tabBar = self && (folders.length || disk) ? tabs([
    { key: 'albums', text: tr('Альбоми'), href: `#/albums/${uid}` },
    { key: 'disk', text: tr('Диск'), href: `#/albums/${uid}?tab=disk` },
  ], disk ? 'disk' : 'albums') : '';
  ctx.render(html`
    <div class="page_block${disk ? ' disk_page' : ''}">
      ${pageHead(self ? tr('Фото') : crumbs([[`#/u/${uid}`, data.owner.name], tr('Фото')]),
        self && !disk ? html`<a role="button" tabindex="0" class="btn btn_small" data-act="album-create">${icon('plus', 16)}Новий альбом</a>` : '')}
      ${tabBar}
      ${disk ? diskBody : data.items.length
        ? html`<div class="albums_grid">${data.items.map((a) => html`
          <a class="album_item" href="#/album/${a.id}">
            <span class="album_cover">${a.cover ? html`<img src="${media(a.cover)}" alt="" loading="lazy">` : html`<span class="album_nocover"></span>`}</span>
            <span class="album_title">${KIND_NAMES[a.kind] || a.title}</span>
            <span class="album_meta">${photos(a.count)}</span>
          </a>`)}</div>`
        : emptyBig('album', tr('Альбомів поки немає'), self ? tr('Створіть перший альбом і додайте туди фото.') : '')}
    </div>`);
}

function albumForm(a = {}) {
  return html`
    <label class="form_row"><span class="form_label">Назва</span><span class="form_input"><input name="title" maxlength="100" value="${a.title || ''}"></span></label>
    <label class="form_row"><span class="form_label">Опис</span><span class="form_input"><textarea name="description" rows="3">${a.description || ''}</textarea></span></label>`;
}

action('album-create', () => {
  modal({
    title: tr('Новий альбом'),
    body: albumForm(),
    buttons: [
      {
        text: tr('Створити'),
        primary: true,
        onClick: async (b) => {
          const a = await post('/albums', { title: $('[name=title]', b.body).value, description: $('[name=description]', b.body).value });
          go(`/album/${a.id}`);
        },
      },
      { text: tr('Скасувати') },
    ],
  });
});

export async function albumPage(ctx) {
  const a = await get(`/albums/${ctx.params.id}`);
  const title = KIND_NAMES[a.kind] || a.title;
  setTitle(title);
  const own = a.owner_id === me().id;
  const drop = own && a.can_edit ? html`${dropZone(tr('Відпустіть, щоб додати фото в альбом'), { upload: 'album-photos', accept: 'image/*', multiple: true })} data-album="${a.id}"` : '';
  ctx.render(html`
    <div class="page_block album_page"${drop}>
      ${pageHead(crumbs([[`#/u/${a.owner.id}`, own ? tr('Я') : a.owner.name], [`#/albums/${a.owner.id}`, tr('Фото')], title]),
        a.can_edit ? html`${own ? fileButton(html`${icon('upload', 16)}Додати фото`, 'album-photos', { accept: 'image/*', multiple: true, cls: 'btn btn_small', data: { album: a.id } }) : ''}
          <a role="button" tabindex="0" class="icon_btn" data-act="album-menu" data-id="${a.id}" data-edit="${a.kind === 'normal' ? 1 : ''}" title="Дії з альбомом" aria-label="Дії з альбомом">${icon('more', 20)}</a>` : '')}
      ${a.description ? html`<div class="album_desc">${fmt(a.description)}</div>` : ''}
      <div class="album_info muted">${photos(a.count)} · оновлено ${fdate(a.updated_at)}</div>
      ${a.photos.length
        ? html`<div class="photos_grid">${a.photos.map((p) => html`<a href="#/photo/${p.id}" class="photo_thumb"><img src="${media(p.url)}" alt="" loading="lazy"></a>`)}</div>`
        : emptyBig('image', tr('Тут поки порожньо'), own ? tr('Натисніть «Додати фото» або перетягніть знімки сюди з комп’ютера.') : '')}
    </div>`);
}

uploadHandler('album-photos', async (files, el) => {
  const pb = progressBox(tr('Завантаження фотографій'));
  try {
    // по 5 файлів за запит, щоб прогрес був плавним, а запити — невеликими
    for (let i = 0; i < files.length; i += 5) {
      const chunk = files.slice(i, i + 5);
      const fd = new FormData();
      for (const f of chunk) {
        const img = await prepareImage(f);
        fd.append('photos', img.blob, img.name);
      }
      await upload(`/albums/${el.dataset.album}/photos`, fd, (p) => {
        const done = i + p * chunk.length;
        pb.set(tr`Фото ${Math.min(files.length, Math.floor(done) + 1)} з ${files.length}`, done / files.length);
      });
    }
    toast(tr`Завантажено ${photos(files.length)}`);
  } finally {
    pb.close();
    reload();
  }
});

action('album-menu', (el) => {
  const items = [];
  if (el.dataset.edit) items.push({ text: tr('Редагувати альбом'), icon: 'edit', onClick: () => albumEdit(el.dataset.id) });
  items.push({ text: tr('Видалити альбом'), icon: 'trash', danger: true, onClick: () => albumDelete(el.dataset.id) });
  popover(el, items);
});

async function albumEdit(id) {
  const a = await get(`/albums/${id}`);
  modal({
    title: tr('Редагування альбому'),
    body: albumForm(a),
    buttons: [
      {
        text: tr('Зберегти'),
        primary: true,
        onClick: async (b) => {
          await patch(`/albums/${a.id}`, { title: $('[name=title]', b.body).value, description: $('[name=description]', b.body).value });
          reload();
        },
      },
      { text: tr('Скасувати') },
    ],
  });
}

async function albumDelete(id) {
  if (!(await confirmBox(tr('Видалити альбом разом з усіма фото? Цю дію не можна скасувати.'), { ok: tr('Видалити') }))) return;
  await del(`/albums/${id}`);
  go(`/albums/${me().id}`);
}

/* ---------- Перегляд фотографії ---------- */

export async function photoPage(ctx) {
  const p = await get(`/photos/${ctx.params.id}`);
  const albumTitle = KIND_NAMES[p.album.kind] || p.album.title;
  setTitle(albumTitle);
  ctx.render(html`
    <div class="page_block photo_view">
      ${pageHead(crumbs([[`#/albums/${p.owner.id}`, tr('Фото')], [`#/album/${p.album.id}`, albumTitle]]))}
      <div class="pv_stage">
        <button type="button" class="pv_close pv_zoom" data-act="photo-zoom" data-src="${media(p.url)}" data-caption="${p.caption}" aria-label="Розгорнути фото" title="Розгорнути фото">${icon('expand', 20)}</button>
        <a role="button" tabindex="0" class="pv_close" data-act="photo-close" data-album="${p.album.id}" title="Закрити (Esc)" aria-label="Закрити фото">${icon('x', 22)}</a>
        ${p.total > 1 ? html`<span class="pv_counter">${p.index} / ${p.total}</span>` : ''}
        ${p.total > 1 ? html`<a class="pv_nav pv_prev" href="#/photo/${p.prev_id}" data-act="photo-go" title="Попереднє (←)" aria-label="Попереднє фото">${icon('chevron-left', 26)}</a>` : ''}
        <a ${p.total > 1 ? html`href="#/photo/${p.next_id}" data-act="photo-go"` : ''} class="pv_img_link"><img class="pv_img" src="${media(p.url)}" alt="${p.caption || tr('Фото')}"></a>
        ${p.total > 1 ? html`<a class="pv_nav pv_next" href="#/photo/${p.next_id}" data-act="photo-go" title="Наступне (→)" aria-label="Наступне фото">${icon('chevron-right', 26)}</a>` : ''}
      </div>
      <div class="pv_bottom">
        <div class="pv_info">
          <div class="pv_author">${avatar(p.owner, 'xs')} ${userLink(p.owner)} <span class="muted">${fdate(p.created_at)}</span></div>
          <div class="pv_caption">${p.caption ? fmt(p.caption) : p.can_edit ? html`<span class="muted">Без підпису</span>` : ''}</div>
          <div class="pv_like">${likeButton('photo', p.id, p.likes, p.liked)}</div>
          ${commentsBlock({ type: 'photo', id: p.id, comments: p.comments, total: p.comments.length, open: true })}
        </div>
        <div class="pv_actions">
          <a class="side_link" href="${media(p.url)}" target="_blank" rel="noopener">${icon('download', 18)}Оригінал</a>
          ${p.can_edit ? html`
            <a role="button" tabindex="0" class="side_link" data-act="photo-caption" data-id="${p.id}">${icon('edit', 18)}Змінити підпис</a>
            ${p.owner.id === me().id ? html`<a role="button" tabindex="0" class="side_link" data-act="photo-cover" data-id="${p.id}">${icon('image', 18)}Зробити обкладинкою</a>` : ''}
            ${p.owner.id === me().id && !p.is_avatar ? html`<a role="button" tabindex="0" class="side_link" data-act="photo-avatar" data-id="${p.id}">${icon('user', 18)}Зробити фото профілю</a>` : ''}
            ${p.is_avatar ? html`<span class="side_note">${icon('check', 16)} Це фото профілю</span>` : ''}
            <a role="button" tabindex="0" class="side_link danger" data-act="photo-delete" data-id="${p.id}" data-album="${p.album.id}">${icon('trash', 18)}Видалити</a>` : ''}
        </div>
      </div>
    </div>`);
  ctx.el.querySelector('.pv_img').dataset.caption = p.caption || '';

  const onKey = (e) => {
    if (e.target.closest('input, textarea, dialog') || document.body.classList.contains('box_open')) return;
    if (e.key === 'ArrowLeft' && p.total > 1) go(`/photo/${p.prev_id}`, { replace: true });
    if (e.key === 'ArrowRight' && p.total > 1) go(`/photo/${p.next_id}`, { replace: true });
    if (e.key === 'Escape' && !document.body.classList.contains('box_open')) closePhoto(p.album.id);
  };
  document.addEventListener('keydown', onKey);
  ctx.onLeave(() => document.removeEventListener('keydown', onKey));

  if (p.total > 1) swipePhotos($('.pv_stage', ctx.el), (step) => {
    go(`/photo/${step < 0 ? p.prev_id : p.next_id}`, { replace: true });
  });
}

/** Закрити фото: назад, звідки його відкрили (допис, альбом), а якщо відкрили одразу за посиланням — до альбому. */
function closePhoto(albumId) {
  if (canGoBack()) history.back();
  else go(`/album/${albumId}`, { replace: true });
}

action('photo-close', (el) => closePhoto(el.dataset.album));

// перегортання (стрілки на екрані, клік по фото) замінює запис в історії, як і клавіші ← →:
// «Закрити» й «Назад» ведуть туди, звідки фото відкрили, а не на попереднє фото
action('photo-go', (el) => go(el.getAttribute('href').slice(1), { replace: true }));

action('photo-caption', (el) => {
  const current = $('.pv_img').dataset.caption || '';
  modal({
    title: tr('Підпис до фото'),
    body: html`<textarea class="box_textarea" rows="4" maxlength="2000">${current}</textarea>`,
    buttons: [
      { text: tr('Зберегти'), primary: true, onClick: async (b) => { await patch(`/photos/${el.dataset.id}`, { caption: $('textarea', b.body).value }); reload(); } },
      { text: tr('Скасувати') },
    ],
  });
});

action('photo-cover', async (el) => {
  await put('/me/cover', { photo_id: Number(el.dataset.id) });
  go('/u/' + me().id);
});

action('photo-avatar', async (el) => {
  await busy(el, async () => {
    const r = await post(`/photos/${el.dataset.id}/avatar`);
    setMe(r.user);
    toast(tr('Тепер це фото вашого профілю'));
    reload();
  });
});

action('photo-delete', async (el) => {
  if (!(await confirmBox(tr('Видалити це фото?'), { ok: tr('Видалити') }))) return;
  await del(`/photos/${el.dataset.id}`);
  go(`/album/${el.dataset.album}`, { replace: true });
});
