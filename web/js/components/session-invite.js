import { get } from '../api.js';
import { $, $$, html, avatarUrl, modal, toast } from '../ui.js';
import { tr } from '../i18n.js';

export async function inviteFriends(occupied, alive, submit, { playlist, video } = {}) {
  const { items } = await get(video ? '/watching/friends' : playlist ? '/audio/playlist-friends' : '/listening/friends');
  if (!alive()) return;
  const taken = new Set(occupied);
  const friends = items.filter((u) => !taken.has(u.id)).sort((a, b) => Number(b.online) - Number(a.online));
  const limit = 32 - taken.size;
  const hint = video ? tr('Друзі з інших пристроїв отримають запрошення, якщо відкриють Здибанку в тій самій мережі під час сеансу.')
    : playlist ? tr('Друзі з інших вузлів отримають запрошення, коли з’явиться зв’язок.') : tr('Запросіть друзів із цього сервера.');
  const box = modal({
    title: tr('Запросити друзів'),
    autofocus: false,
    body: html`<div class="group_setup invite_list">
      ${video ? html`<b class="invite_title">${video.title}</b>` : ''}
      <p class="hint">${hint}</p>
      ${friends.length && limit ? html`
        <input type="search" placeholder="Знайти друга" aria-label="Знайти друга">
        <div class="pick_people">${friends.map((u) => html`
          <label class="pick_person"><img src="${avatarUrl(u)}" alt=""><span>${u.name}
            <small class="${u.online ? 'invite_online' : ''}">${u.online ? tr('Онлайн') : tr('Не в мережі')}${u.remote ? tr(' · Інший пристрій') : ''}</small></span>
            <input type="checkbox" value="${u.id}"></label>`)}</div>
        <p class="invite_none" hidden>За цим іменем нікого не знайдено.</p>
        <small aria-live="polite">Обрано <b>0</b> із ${limit} можливих</small>`
        : html`<p>${limit ? tr('Більше немає друзів, яких можна запросити.') : tr('Усі місця зайняті.')}</p>
          ${items.length ? '' : html`<a href="#/friends" class="invite_add">Знайти друзів</a>`}`}
    </div>`,
    buttons: [{ text: tr('Скасувати') }, { text: tr('Запросити'), primary: true, disabled: true, onClick: async () => {
      if (!alive()) return;
      const selected = $$('input:checked', box.body).map((e) => Number(e.value));
      await submit(selected);
      const waiting = video && friends.some((u) => selected.includes(u.id) && u.remote && !u.online);
      toast(waiting ? tr('Запрошення для друзів поза мережею чекатимуть до кінця сеансу') : tr('Запрошення надіслано'));
    } }],
  });
  const add = $('.invite_add', box.body);
  if (add) add.onclick = box.close;
  box.body.oninput = () => {
    const query = $('input[type=search]', box.body).value.trim().toLowerCase();
    const n = $$('input:checked', box.body).length;
    box.buttons[1].disabled = !n;
    $('small[aria-live] b', box.body).textContent = n;
    for (const [i, row] of $$('.pick_person', box.body).entries()) {
      row.hidden = !friends[i].name.toLowerCase().includes(query);
      const el = $('input', row);
      el.disabled = !el.checked && n >= limit;
    }
    $('.invite_none', box.body).hidden = !!$('.pick_person:not([hidden])', box.body);
  };
  return box;
}
