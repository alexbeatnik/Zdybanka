import { get, getServer, media, on } from '../api.js';
import { $, $$, busy, html, modal, showError, fdate } from '../ui.js';
import { me } from '../state.js';
import { icon } from '../icons.js';
import { markRows } from '../player.js';
import { tr } from '../i18n.js';

// Вікно з приватним вмістом не повинно залишатися поверх іншої розмови.
export function chatModal(options) {
  const box = modal({ ...options, onClose: () => {
    offRoute();
    options.onClose?.();
  } });
  const offRoute = on('route', box.close);
  return box;
}

const themes = [
  ['dots', tr('Крапки')], ['plain', tr('Однотонний')], ['bloom', tr('Бузок')],
  ['hills', tr('Карпати')], ['sea', tr('Море')], ['night', tr('Зорі')],
];

export const themeButton = () => html`<button type="button" class="icon_btn im_theme" title="Фон розмови" aria-label="Фон розмови">${icon('palette', 20)}</button>`;

export function bindTheme(ctx, peer) {
  const key = 'zd_chat_bg/' + JSON.stringify([getServer(), me().id, peer]);
  const thread = $('.im_thread', ctx.el);
  let current = 'dots';
  try {
    const saved = localStorage.getItem(key);
    if (themes.some(([id]) => id === saved)) current = saved;
  } catch {}
  thread.dataset.wallpaper = current;
  $('.im_theme', ctx.el).onclick = () => {
    const box = chatModal({
      title: tr('Фон розмови'), width: 500, autofocus: false,
      body: html`<div class="im_swatches">${themes.map(([id, name]) => html`
        <button type="button" data-bg="${id}" aria-pressed="${String(id === current)}">
          <span data-wallpaper="${id}"><i></i><i></i>${icon('check', 20)}</span>${name}
        </button>`)}</div>
        <p class="im_local_note">Лише для вас у цій розмові на цьому пристрої.</p>`,
      onClose: () => { thread.dataset.wallpaper = current; },
      buttons: [{ text: tr('Скасувати') }, { text: tr('Зберегти'), primary: true, onClick: () => {
        localStorage.setItem(key, thread.dataset.wallpaper);
        current = thread.dataset.wallpaper;
      } }],
    });
    const choices = $$('[data-bg]', box.body);
    for (const button of choices) button.onclick = () => {
      thread.dataset.wallpaper = button.dataset.bg;
      for (const b of choices) b.setAttribute('aria-pressed', b === button);
    };
  };
}

const kinds = [['photo', tr('Фото'), 'image'], ['video', tr('Відео'), 'video'], ['audio', tr('Аудіо'), 'music'], ['file', tr('Файли'), 'clip']];

export function openGallery(peer, attachment) {
  const box = chatModal({
    title: tr('Спільні вкладення'), width: 650, autofocus: false,
    body: html`<div class="im_tabs">${kinds.map(([id, name, glyph]) => html`
      <button type="button" data-kind="${id}">${icon(glyph, 17)}${name}</button>`)}</div>
      <div class="im_collection" data-photo-group></div>
      <button class="btn btn_gray im_load" hidden>Показати ще</button>`,
    onClose: () => unsubscribe(),
  });
  const grid = $('.im_collection', box.body);
  const more = $('.im_load', box.body);
  const tabs = $$('[data-kind]', box.body);
  let kind, before, generation = 0;
  const card = (m) => {
    const stamp = `${m.out ? tr('Ви') : peer.name} · ${fdate(m.created_at)}`;
    if (kind === 'photo') return html`<a href="${media(m.photo)}" data-act="photo-zoom" title="${stamp}" aria-label="Фото · ${stamp}">
      <img src="${media(m.photo)}" alt="" loading="lazy"></a>`;
    return html`<article data-attachment="${m.id}"><small>${stamp}</small>${attachment(m, kind)}</article>`;
  };
  const unsubscribe = on('message_update', ({ message }) => {
    const el = $(`[data-attachment="${message.id}"]`, grid);
    if (el && message.peer_id === peer.id && !$('video', el)) {
      el.outerHTML = String(card(message));
      markRows(grid);
    }
  });
  async function load() {
    const request = ++generation;
    more.hidden = true;
    grid.setAttribute('aria-busy', 'true');
    try {
      const page = await get('/messages/' + peer.id, { media: kind, before_id: before, limit: kind === 'video' ? 6 : 24 });
      if (request !== generation || !grid.isConnected) return;
      if (!before) grid.replaceChildren();
      grid.insertAdjacentHTML('beforeend', String(html`${page.items.map(card)}`));
      if (!grid.childElementCount) grid.innerHTML = String(html`<div class="im_blank">${icon(kinds.find(([id]) => id === kind)[2], 30)}
        <b>Тут поки порожньо</b>Вкладення цього типу з’являться тут після надсилання.</div>`);
      before = page.items.at(-1)?.id;
      more.hidden = !page.has_more;
      markRows(grid);
    } catch (e) {
      if (request !== generation || !grid.isConnected) return;
      if (!before) grid.innerHTML = String(html`<div class="im_blank">Не вдалося завантажити вкладення</div>`);
      more.hidden = false;
      showError(e);
    } finally {
      if (request === generation) grid.removeAttribute('aria-busy');
    }
  }
  function select(tab) {
    if (kind === tab.dataset.kind) return;
    kind = grid.dataset.kind = tab.dataset.kind;
    for (const t of tabs) t.setAttribute('aria-pressed', t === tab);
    before = undefined;
    box.body.scrollTop = 0;
    grid.innerHTML = String(html`<div class="im_blank" role="status">Завантаження…</div>`);
    load();
  }
  more.onclick = () => busy(more, load);
  for (const t of tabs) t.onclick = () => select(t);
  select(tabs[0]);
}
