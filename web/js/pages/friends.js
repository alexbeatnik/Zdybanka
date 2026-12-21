import { get, post, del } from '../api.js';
import { html, $, emptyState, setTitle, tabs, pageHead, crumbs, avatarUrl, fdate, debounce, action, popover, confirmBox, busy, showError, pl, g, lastSeenText } from '../ui.js';
import { icon } from '../icons.js';
import { me, getCounters } from '../state.js';
import { reload } from '../router.js';
import { tr } from '../i18n.js';

/** Рядок людини у списках (друзі, пошук). */
export function personRow(u, acts = '') {
  return html`
    <div class="person_row people_card">
      <a href="#/u/${u.id}" aria-label="Профіль · ${u.name}" class="person_ava ava${u.online ? ' is_online' : ''}"><img src="${avatarUrl(u)}" alt="" loading="lazy"></a>
      <div class="person_info">
        <a href="#/u/${u.id}" class="person_name">${u.name}</a>
        <div class="people_meta">
          ${u.online ? html`<span class="people_online">онлайн</span>` : ''}
          ${u.city ? html`<span>${icon('pin', 13)}${u.city}</span>` : ''}
        </div>
      </div>
      ${u.status ? html`<div class="person_status" title="${u.status}">${u.status}</div>` : ''}
      <div class="person_acts">${acts}</div>
    </div>`;
}

export function personActions(u) {
  if (u.id === me().id) return html`<span class="chip">це ви</span>`;
  const st = u.friend_status;
  return html`
    ${st === 'none' ? html`<a role="button" tabindex="0" class="btn btn_small" data-act="friend-add" data-id="${u.id}">${icon('user-plus', 16)}Додати</a>` : ''}
    ${st === 'incoming' ? html`<a role="button" tabindex="0" class="btn btn_small" data-act="friend-add" data-id="${u.id}">${icon('check', 16)}Прийняти</a>` : ''}
    ${st === 'requested' ? html`<span class="chip">${icon('check', 14)} Заявку надіслано</span>` : ''}
    ${st === 'friends' && !u.mine ? html`<span class="chip chip_accent">${icon('user-check', 14)} У друзях</span>` : ''}
    <a href="#/chat/${u.id}" class="btn btn_small btn_gray">${icon('chat', 16)}Написати</a>
    <a role="button" tabindex="0" class="icon_btn" data-act="person-menu" data-id="${u.id}" data-friend="${st === 'friends' && u.mine ? 1 : ''}" title="Ще" aria-label="Ще дії">${icon('more', 20)}</a>`;
}

action('person-menu', (el) => {
  const id = el.dataset.id;
  const items = [
    { text: tr('Відкрити профіль'), icon: 'user', href: `#/u/${id}` },
    { text: tr('Друзі цієї людини'), icon: 'users', href: `#/friends?id=${id}` },
  ];
  if (el.dataset.friend) {
    items.push('sep', { text: tr('Видалити з друзів'), icon: 'x', danger: true, onClick: async () => {
      if (!(await confirmBox(tr('Видалити цю людину з друзів?'), { ok: tr('Видалити') }))) return;
      await del(`/friends/${id}`);
      reload();
    } });
  }
  popover(el, items);
});

/* ---------- Друг зареєструвався заново ---------- */
// Після очищення пристрою друг — нова людина з новими ключами; старий профіль лишається в друзях, і повідомлення
// на нього вже не дійдуть. Сервер упізнає такі пари (server/src/p2p/renewed.js), а тут ми пропонуємо прибрати старий.

action('renewed-drop', async (el) => {
  const name = el.dataset.name ? ` ${el.dataset.name}` : '';
  if (!(await confirmBox(tr`Прибрати старий профіль з друзів? Переписка з ним залишиться, а${name || tr(' людина')} і далі буде у ваших друзях — у новому профілі.`, { ok: tr('Прибрати') }))) return;
  await busy(el, () => del(`/friends/${el.dataset.id}`));
  reload();
});

action('renewed-keep', async (el) => {
  await busy(el, () => post(`/friends/renewed/${el.dataset.id}/keep`, { renewed_id: Number(el.dataset.renewed) }));
  reload();
});

/** Кнопки «Прибрати старий» і «Це різні люди» для пари old → renewed. */
export function renewedActs(old, renewed) {
  return html`
    <button type="button" class="btn btn_small" data-act="renewed-drop" data-id="${old.id}" data-renewed="${renewed.id}" data-name="${old.name}">${icon('x', 16)}Прибрати старий</button>
    <button type="button" class="btn btn_small btn_gray" data-act="renewed-keep" data-id="${old.id}" data-renewed="${renewed.id}">Це різні люди</button>`;
}

function renewedCard({ old, renewed }) {
  const seen = lastSeenText(old);
  return html`
    <div class="renewed_card" role="group" aria-label="Старий профіль ${old.name}">
      <div class="renewed_head">${icon('info', 20)}<div>
        <b>Схоже, ${renewed.name} ${g(renewed, tr('зареєструвався'), tr('зареєструвалася'))} заново</b>
        <p>Старий профіль не з’являвся відтоді, як з’явився новий (${fdate(renewed.since)}), тож повідомлення на нього вже не дійдуть. Прибрати його з друзів? Переписка залишиться.</p>
      </div></div>
      <div class="renewed_pair">
        <a href="#/u/${old.id}" class="renewed_person"><span class="ava"><img src="${avatarUrl(old)}" alt=""></span>
          <span><b>Старий профіль</b><small>${seen || tr('давно не з’являвся')}</small></span></a>
        ${icon('chevron-right', 18)}
        <a href="#/u/${renewed.id}" class="renewed_person"><span class="ava${renewed.online ? ' is_online' : ''}"><img src="${avatarUrl(renewed)}" alt=""></span>
          <span><b>Новий профіль</b><small>${renewed.online ? tr('онлайн') : tr('у друзях')}</small></span></a>
      </div>
      <div class="renewed_acts">${renewedActs(old, renewed)}</div>
    </div>`;
}

export async function friendsPage(ctx) {
  const uid = Number(ctx.query.id) || me().id;
  const self = uid === me().id;
  const section = ['online', self ? 'requests' : 'mutual'].includes(ctx.query.section) ? ctx.query.section : 'all';
  const limit = 24;
  const path = `/users/${uid}/friends`;
  // друзі, які, схоже, зареєструвалися заново: старий профіль позначаємо й пропонуємо прибрати
  const renewed = self && section !== 'requests' ? (await get('/friends/renewed').catch(() => ({ items: [] }))).items : [];
  const oldIds = new Set(renewed.map((x) => x.old.id));
  const oldChip = (u) => (oldIds.has(u.id) ? html`<span class="chip">${icon('clock', 14)} Старий профіль</span>` : '');
  const cards = (items) => html`${items.map((u) => personRow(u, html`${oldChip(u)}${personActions({ ...u, friend_status: self ? 'friends' : u.friend_status, mine: self })}`))}`;
  const owner = self ? me() : await get(`/users/${uid}`);
  setTitle(self ? tr('Друзі') : tr`${owner.name} — друзі`);
  const reqCount = getCounters().friends;

  const tabList = [
    { key: 'all', text: tr('Усі'), href: `#/friends?id=${uid}` },
    { key: 'online', text: tr('Онлайн'), href: `#/friends?id=${uid}&section=online` },
  ];
  if (!self) tabList.push({ key: 'mutual', text: tr('Спільні'), href: `#/friends?id=${uid}&section=mutual` });
  if (self) tabList.push({ key: 'requests', text: tr('Заявки'), href: '#/friends?section=requests', count: reqCount || '' });

  const findFriends = html`<a class="btn" href="#/search?people=1">${icon('search', 16)}Знайти друзів</a>`;
  let content;
  let count = '';
  if (section === 'requests' && self) {
    const r = await get('/friends/requests');
    content = html`
      ${r.incoming.length ? html`<div class="sub_head">Хочуть дружити з вами</div>
        <div class="person_list">${r.incoming.map((u) => personRow(u, html`
          ${u.code ? html`<span class="chip">Код ${u.code.slice(0, 3)} ${u.code.slice(3)}</span>` : html`<span class="muted req_time">${fdate(u.requested_at)}</span>`}
          <a role="button" tabindex="0" class="btn btn_small" data-act="friend-add" data-id="${u.id}">${icon('check', 16)}Прийняти</a>
          <a role="button" tabindex="0" class="btn btn_small btn_gray" data-act="friend-remove" data-id="${u.id}">Відхилити</a>`))}</div>` : ''}
      ${r.outgoing.length ? html`<div class="sub_head">Надіслані заявки</div>
        <div class="person_list">${r.outgoing.map((u) => personRow(u, html`${u.code ? html`<span class="chip">Код ${u.code.slice(0, 3)} ${u.code.slice(3)}</span>` : ''}<a role="button" tabindex="0" class="btn btn_small btn_gray" data-act="friend-remove" data-id="${u.id}">Скасувати</a>`))}</div>` : ''}
      ${!r.incoming.length && !r.outgoing.length ? emptyState('user-plus', tr('Нових заявок немає'), {
        text: tr('Тут з’являться отримані й надіслані заявки в друзі.'),
        actions: findFriends,
      }) : ''}`;
  } else {
    const r = await get(path, { section, limit });
    count = r.count;
    content = r.items.length
      ? html`
        <div class="people_tools">
          <div class="search_box">${icon('search', 19)}
            <input type="search" class="friends_filter" maxlength="100" placeholder="Ім’я або місто" aria-label="Пошук серед друзів">
          </div>
          <select class="friends_sort" aria-label="Порядок друзів">
            <option value="">${section === 'mutual' ? tr('За замовчуванням') : tr('За активністю')}</option>
            <option value="name">За ім’ям</option>
          </select>
        </div>
        <div class="friends_matches" role="status"></div>
        <div class="person_list">${cards(r.items)}</div>
        <button type="button" class="show_more"${count <= limit ? ' hidden' : ''}>Показати ще</button>`
      : emptyState('users', section === 'online' ? tr('Зараз нікого немає в мережі')
        : section === 'mutual' ? tr('Спільних друзів поки немає') : tr('Список друзів поки порожній'), {
        actions: section !== 'all' ? html`<a class="btn btn_gray" href="${tabList[0].href}">Усі друзі</a>` : self ? findFriends : '',
      });
  }

  ctx.render(html`
    <div class="people_page">
      <div class="page_block people_head">
      ${pageHead(self ? html`Друзі${count ? html` <span class="head_cnt">${count}</span>` : ''}` : crumbs([[`#/u/${uid}`, owner.name], tr('Друзі')]),
        html`<a href="#/search" class="btn btn_small">${icon('user-plus', 16)}Знайти людей</a>`)}
      ${tabs(tabList, section)}
      </div>
      ${renewed.length ? html`<div class="renewed_list">${renewed.map(renewedCard)}</div>` : ''}
      <div class="friends_content">${content}</div>
    </div>`);

  const filter = $('.friends_filter', ctx.el);
  if (!filter) return;
  const list = $('.person_list', ctx.el);
  const sort = $('.friends_sort', ctx.el);
  const more = $('.show_more', ctx.el);
  const message = $('.friends_matches', ctx.el);
  let version = 0;
  async function update(id, append = false) {
    if (id !== version || !ctx.alive()) return;
    const q = filter.value.trim();
    try {
      const data = await get(path, { section, limit, q, sort: sort.value, offset: append ? list.children.length : 0 });
      if (id !== version || !ctx.alive()) return;
      if (!append) list.replaceChildren();
      list.insertAdjacentHTML('beforeend', String(cards(data.items)));
      more.hidden = list.children.length >= data.count;
      message.innerHTML = data.count
        ? (q ? String(html`Знайдено ${pl(data.count, 'людину', 'людини', 'людей')}`) : '')
        : String(html`<div class="empty">${icon('search', 28)}Збігів немає<button class="btn btn_gray btn_small">Скинути пошук</button></div>`);
    } catch (error) {
      if (id !== version || !ctx.alive()) return;
      showError(error);
      if (!append) {
        list.replaceChildren();
        message.innerHTML = tr('<button class="btn btn_gray btn_small">Спробувати знову</button>');
      }
    }
  }
  const find = debounce(update, 180);
  filter.oninput = () => { more.hidden = true; find(++version); };
  sort.onchange = () => { more.hidden = true; update(++version); };
  more.onclick = () => busy(more, () => update(++version, true));
  message.onclick = (e) => {
    if (!e.target.closest('button')) return;
    if (e.target.closest('.empty')) filter.value = '';
    filter.focus();
    update(++version);
  };
}
