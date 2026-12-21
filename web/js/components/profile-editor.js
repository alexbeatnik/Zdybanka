import { get, put, media } from '../api.js';
import { html, $, $$, modal, toast, avatarUrl, showError, busy } from '../ui.js';
import { icon } from '../icons.js';
import { setMe } from '../state.js';
import { BACKDROPS, FRAMES, profileStyle } from '../profile-style.js';
import { tr } from '../i18n.js';

function statusLabel(status) {
  return html`${status || tr('Додати статус')}${icon('edit', 15)}`;
}

export function statusBlock(u, self) {
  if (!self) return u.status ? html`<div class="profile_status">${u.status}</div>` : '';
  return html`<button type="button" class="profile_status self" data-status="${u.status}"
    title="Змінити статус">${statusLabel(u.status)}</button>`;
}

export function editStatus(button) {
  const presets = [tr('💬 На зв’язку'), tr('🎧 Слухаю музику'), tr('🌿 На прогулянці'), tr('🌙 Відпочиваю')];
  const dialog = modal({
    title: tr('Мій статус'),
    body: html`<div class="status_editor">
      <label for="profile_status_text">Що у вас на думці?<output></output></label>
      <input id="profile_status_text" aria-label="Статус" maxlength="160" value="${button.dataset.status}" placeholder="Напишіть кілька слів">
      <div>${presets.map((s) => html`<button type="button" class="btn btn_gray btn_small">${s}</button>`)}</div>
      <button type="button" class="status_clear">${icon('x', 15)}Очистити статус</button>
    </div>`,
    buttons: [{ text: tr('Скасувати') }, { text: tr('Зберегти'), primary: true, onClick: async () => {
      const { status } = await put('/me/status', { status: input.value });
      setMe({ status });
      button.dataset.status = status;
      button.innerHTML = String(statusLabel(status));
      toast(status ? tr('Статус оновлено') : tr('Статус прибрано'));
    } }],
  });
  const input = $('input', dialog.body);
  const clear = $('.status_clear', dialog.body);
  const update = () => {
    $('output', dialog.body).textContent = input.value.length + ' / 160';
    clear.disabled = !input.value;
    dialog.buttons[1].disabled = input.value.trim() === button.dataset.status;
  };
  input.oninput = update;
  input.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) dialog.buttons[1].click(); };
  for (const option of $$('button', dialog.body)) option.onclick = () => {
    input.value = option === clear ? '' : option.textContent;
    input.focus();
    update();
  };
  update();
  return dialog;
}

export function coverImage(url, style) {
  return url ? html`<img src="${media(url)}" alt="" style="object-position:50% ${style.position}%">` : '';
}

function options(group, choices) {
  return html`<div class="look_options">${Object.entries(choices).map(([value, title]) => html`
    <button type="button" data-look="${group}" value="${value}">
      ${group === 'backdrop' ? html`<span class="look_sky" data-backdrop="${value}"></span>`
        : html`<span class="look_frame" data-frame="${value}"></span>`}
      <span>${title}</span>
    </button>`)}</div>`;
}

function photoOptions(items) {
  return html`${items.map((photo) => html`<button type="button" data-photo="${photo.id}" aria-label="${photo.caption || tr('Фото ') + photo.id}">
    <img src="${media(photo.url)}" loading="lazy" alt="">
  </button>`)}`;
}

export function editAppearance(user, cover, apply) {
  const style = profileStyle(user.style);
  let selected = user.cover_id ? { id: user.cover_id, url: user.cover } : null;
  const photos = [...user.photos];
  let photoCount = user.counters.photos;
  const dialog = modal({
    title: tr('Оформлення профілю'), width: 578, autofocus: false,
    body: html`<div class="look_editor">
      <div class="look_preview" aria-label="Попередній перегляд">
        <div class="look_sky"></div>
        <span class="look_avatar"><img src="${avatarUrl(user)}" alt=""></span>
        <b>${user.name}</b>
      </div>
      <div class="look_position">
        <label>Положення фото<input type="range" min="0" max="100" value="${style.position}"></label>
        <button type="button" title="Прибрати фото з обкладинки" aria-label="Прибрати фото з обкладинки" class="icon_btn small">${icon('x', 17)}</button>
      </div>
      <fieldset><legend>Обкладинка</legend>${options('backdrop', BACKDROPS)}</fieldset>
      <fieldset><legend>Рамка аватара</legend>${options('frame', FRAMES)}</fieldset>
      <div class="look_photo_title"><b>Мої фото</b><a href="#/albums/${user.id}">До альбомів ${icon('chevron-right', 15)}</a></div>
      <div class="look_photos">${photoOptions(photos)}</div>
      ${photos.length ? '' : html`<small>Додайте фото в альбом, щоб вибрати його для обкладинки.</small>`}
      <button type="button" class="show_more">Ще фото</button>
    </div>`,
    buttons: [{ text: tr('Скасувати') }, { text: tr('Зберегти'), primary: true, onClick: async () => {
      const change = { photo_id: selected?.id ?? null, style: { ...style } };
      const url = selected?.url ?? null;
      await put('/me/cover', change);
      Object.assign(user, { cover: url, cover_id: change.photo_id, style: change.style });
      apply();
      toast(tr('Оформлення збережено'));
    } }],
  });
  const root = dialog.body;
  const sky = $('.look_preview .look_sky', root);
  // Показуємо той самий фрагмент, що й на сторінці з поточною шириною.
  if (cover.clientHeight) sky.style.aspectRatio = cover.clientWidth + ' / ' + cover.clientHeight;
  const slider = $('input', root);
  const position = $('.look_position', root);
  $('button', position).onclick = () => {
    selected = null;
    style.position = 50;
    paint();
    $('[data-look="backdrop"][aria-pressed=true]', root).focus();
  };
  const more = $('.show_more', root);
  function paint() {
    sky.dataset.backdrop = style.backdrop;
    sky.innerHTML = String(coverImage(selected?.url, style));
    $('.look_avatar', root).dataset.frame = style.frame;
    position.hidden = !selected;
    slider.value = style.position;
    for (const btn of $$('[data-look]', root)) {
      const key = btn.dataset.look;
      btn.setAttribute('aria-pressed', String((key !== 'backdrop' || !selected) && style[key] === btn.value));
    }
    for (const btn of $$('[data-photo]', root)) btn.setAttribute('aria-pressed', String(selected?.id === Number(btn.dataset.photo)));
    more.hidden = photos.length >= photoCount;
  }
  slider.oninput = () => {
    style.position = Number(slider.value);
    $('img', sky).style.objectPosition = '50% ' + style.position + '%';
  };
  root.onclick = (e) => {
    const btn = e.target.closest('[data-look], [data-photo]');
    if (!btn) return;
    if (btn.dataset.photo) {
      const photo = photos.find((p) => p.id === Number(btn.dataset.photo));
      if (selected?.id !== photo.id) style.position = 50;
      selected = photo;
    } else {
      const key = btn.dataset.look;
      style[key] = btn.value;
      if (key === 'backdrop') {
        selected = null;
        style.position = 50;
      }
    }
    paint();
    if (btn.dataset.photo) {
      // Після гортання довгого списку фото повертаємо прев’ю в поле зору.
      root.scrollTop = 0;
      slider.focus({ preventScroll: true });
    }
  };
  more.onclick = () => busy(more, async () => {
    const result = await get('/users/' + user.id + '/photos', { offset: photos.length, limit: 18 });
    photos.push(...result.items);
    $('.look_photos', root).insertAdjacentHTML('beforeend', String(photoOptions(result.items)));
    photoCount = result.count;
    paint();
  }).catch(showError);
  paint();
  return dialog;
}
