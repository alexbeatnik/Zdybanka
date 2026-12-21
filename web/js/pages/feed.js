import { mountActivity } from '../components/activity.js';
import { mountFloatTools } from '../components/floattools.js';
import { reload } from '../router.js';
import { get, post } from '../api.js';
import { html, $, setTitle, avatarUrl, blockHead, action, busy, pl, crumbs, pageHead, ownerHref, MONTHS_GEN } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { mountWall, renderPost } from '../components/wall.js';
import { locale, tr } from '../i18n.js';

export async function feedPage(ctx) {
  setTitle(tr('Стрічка'));
  ctx.render(html`
    <header class="feed_header">
      <h1 class="feed_title">Стрічка</h1>
      ${window.SERVER_INFO?.p2p ? html`<a href="#/nearby" class="near_badge">${icon('wifi', 17)}<span class="sync_badge">Поруч</span></a>` : ''}
      <button type="button" class="btn btn_gray btn_small feed_refresh" data-act="feed-refresh" aria-label="Оновити" title="Показати свіжі дописи">${icon('refresh', 16)}<span>Оновити</span></button>
      <div class="feed_day">${icon('calendar', 15)}${new Intl.DateTimeFormat(locale, { weekday: 'long', day: 'numeric', month: 'long' }).format(new Date())}</div>
    </header>
    <div class="feed_layout">
      <div class="feed_main">
        <div class="feed_wall"></div>
      </div>
      <aside class="rail feed_rail"></aside>
    </div>`);
  // Права колонка вантажиться паралельно й не заважає стрічці
  get('/home').then((d) => {
    if (ctx.alive()) $('.rail', ctx.el).innerHTML = String(rail(d));
  }).catch(() => {});
  // Форма вгорі публікує на мою сторінку, а список — це стрічка друзів і підписаних каналів
  const wall = mountWall($('.feed_wall', ctx.el), { ownerId: me().id, onLeave: ctx.onLeave, feed: true, context: 'feed', placeholder: tr('Що у вас нового?') });
  mountActivity(ctx, true);
  mountFloatTools(ctx, html`<button type="button" class="float_btn" data-act="feed-refresh" title="Показати свіжі дописи">${icon('refresh', 17)}<span>Оновити</span></button>`);
  await wall;
}

action('feed-refresh', () => {
  window.scrollTo(0, 0);
  reload();
});

function daysText(b) {
  if (b.days === 0) return tr('сьогодні 🎉');
  if (b.days === 1) return tr('завтра');
  return `${b.day} ${MONTHS_GEN[b.month - 1]}`;
}

function rail(d) {
  const person = (u, sub, btns = '') => html`
    <div class="rail_person">
      <a href="#/u/${u.id}"><img src="${avatarUrl(u)}" alt=""></a>
      <div class="rail_person_info"><a href="#/u/${u.id}">${u.name}</a><small>${sub}</small>${btns}</div>
    </div>`;
  return html`
    ${d.requests.count ? html`<div class="card">
      ${blockHead(html`${icon('user-plus', 19)}Заявки в друзі`, { count: d.requests.count, right: html`<a href="#/friends?section=requests">Усі</a>` })}
      ${d.requests.items.map((u) => person(u, tr('хоче додати вас у друзі'), html`<div class="rail_btns">
        <a role="button" tabindex="0" class="btn btn_small" data-act="rail-accept" data-id="${u.id}">Прийняти</a></div>`))}
    </div>` : ''}
    ${d.birthdays.length ? html`<div class="card">
      ${blockHead(html`${icon('cake', 19)}Дні народження`)}
      ${d.birthdays.map((u) => person(u, html`${icon('cake', 13)} ${daysText(u)}`))}
    </div>` : ''}
    <div class="card rail_online">
      ${blockHead(html`${icon('users', 19)}Друзі онлайн`, { count: d.online_count || '', right: d.online_count ? html`<a href="#/friends?section=online">Усі</a>` : '' })}
      ${d.online.length
        ? html`<div class="rail_chats">${d.online.map((u) => html`<a href="#/chat/${u.id}" title="Написати · ${u.name}">
            <span class="ava is_online"><img src="${avatarUrl(u)}" alt=""></span><span>${u.name}</span><span class="rail_message">${icon('chat', 18)}</span></a>`)}</div>`
        : html`<div class="muted">Зараз нікого немає в мережі.</div>`}
    </div>
    ${d.suggestions.length ? html`<div class="card">
      ${blockHead(html`${icon('user-plus', 19)}Можливо, ви знайомі`)}
      ${d.suggestions.map((u) => person(u, u.mutual ? pl(u.mutual, 'спільний друг', 'спільні друзі', 'спільних друзів') : tr('у вашій мережі'), html`<div class="rail_btns">
        <a role="button" tabindex="0" class="btn btn_small btn_gray" data-act="rail-add" data-id="${u.id}">${icon('user-plus', 15)}Додати</a></div>`))}
    </div>` : ''}
    <div class="rail_foot">${window.SITE_NAME || tr('Здибанка')} · ваша домашня мережа</div>`;
}

action('rail-accept', async (el) => {
  await busy(el, () => post(`/friends/${el.dataset.id}`));
  el.closest('.rail_btns').innerHTML = tr('<span class="muted">Тепер ви друзі</span>');
});

action('rail-add', async (el) => {
  await busy(el, () => post(`/friends/${el.dataset.id}`));
  el.closest('.rail_btns').innerHTML = tr('<span class="muted">Заявку надіслано</span>');
});

export async function postPage(ctx) {
  const p = await get(`/posts/${ctx.params.id}`);
  setTitle(tr('Допис'));
  ctx.render(html`
    <div class="feed_main single_post">
      ${pageHead(crumbs([[ownerHref(p.owner), p.owner.name], tr('Допис')]))}
      ${renderPost(p, { context: 'feed' })}
    </div>`);
}
