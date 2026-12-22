import {
  get, post, getToken, setToken, needsServer, onUnauthorized, connectRealtime, disconnectRealtime, on, isApp, media,
} from './api.js';
import { route, render, go, onNotFound, onRouteError, current, parseHash, leaveRoute, beforeNavigate } from './router.js';
import { keepPlaying, closeDock, dockedPage } from './videodock.js';
import { html, $, $$, action, formHandler, notifier, avatarUrl, setTitle, showError, empty, emptyState, popover, closeOverlays, NO_AVATAR } from './ui.js';
import { icon, brandMark } from './icons.js';
import { me, setMe, setCounters, getCounters } from './state.js';
import * as player from './player.js';
import { leaveListening } from './listening.js';
import { showAuth, showServerSetup } from './pages/auth.js';
import { notifText, notifHref } from './pages/notifications.js';
import { msgSnippet } from './pages/messages.js';
import { registerRoutes } from './pages/index.js';
import { desktop, useLocalServer } from './desktop.js';
import { initOffline, resumeOffline, hasSaved } from './offline.js';
import { sectionHref } from './lastplace.js';
import { askLink } from './linkmodal.js';
import { startUpdates } from './components/updates.js';
import { tr } from './i18n.js';

let started = false;

const SOCIAL_NAV = [
  { key: 'feed', text: tr('Стрічка'), icon: 'home', href: () => '#/feed' },
  { key: 'messages', text: tr('Повідомлення'), icon: 'chat', href: () => '#/chat', counter: 'messages' },
  { key: 'friends', text: tr('Друзі'), icon: 'users', href: () => '#/friends', counter: 'friends' },
  { key: 'nearby', text: tr('Поруч'), icon: 'wifi', href: () => '#/nearby', when: () => window.SERVER_INFO?.p2p },
  { key: 'family', text: tr('Родина'), icon: 'family', href: () => '#/family' },
  { key: 'bookmarks', text: tr('Закладки'), icon: 'bookmark', href: () => '#/bookmarks' },
  { key: 'news', text: tr('Новини'), icon: 'newspaper', href: () => '#/news', when: () => window.SERVER_INFO?.news },
  { key: 'notifications', text: tr('Сповіщення'), icon: 'bell', href: () => '#/notifications', counter: 'notifications' },
];
const MEDIA_NAV = [
  { key: 'media', text: tr('Огляд'), icon: 'media', href: () => '#/media' },
  { key: 'photos', text: tr('Фото'), icon: 'image', href: () => `#/albums/${me().id}` },
  // з іншого розділу — туди, де були на «Диску» (lastplace.js)
  { key: 'videos', text: tr('Відео'), icon: 'video', href: () => (menuKey(current.path || '') === 'videos' ? '#/videos' : sectionHref('video')) },
  { key: 'audio', text: tr('Музика'), icon: 'music', href: () => (menuKey(current.path || '') === 'audio' ? '#/audio' : sectionHref('audio')) },
  { key: 'podcasts', text: tr('Подкасти'), icon: 'mic', href: () => '#/podcasts', when: () => window.SERVER_INFO?.podcasts },
  { key: 'offline', text: tr('Збережене'), icon: 'download', href: () => '#/offline', when: () => !!desktop },
];

function menuKey(path) {
  const m = me();
  if (path === `/u/${m.id}` || path === '/edit') return 'profile';
  const map = [
    [/^\/(feed|post\/)/, 'feed'], [/^\/friends/, 'friends'], [/^\/(albums|album|photo)\//, 'photos'], [/^\/(video|watch|disk\/video)/, 'videos'],
    [/^\/audio/, 'audio'], [/^\/podcast/, 'podcasts'], [/^\/chat/, 'messages'], [/^\/news/, 'news'], [/^\/notifications/, 'notifications'],
    [/^\/family/, 'family'], [/^\/media/, 'media'], [/^\/bookmarks/, 'bookmarks'], [/^\/(settings|admin)/, 'settings'], [/^\/offline/, 'offline'], [/^\/nearby/, 'nearby'],
  ];
  for (const [re, key] of map) if (re.test(path)) return key;
  return '';
}

const navItem = (key, text, ico, href, counter) => html`
  <a href="${href}" class="nav_item" aria-label="${text}" data-menu="${key}" title="${text}">${icon(ico, 22)}<span>${text}</span>${counter ? html`<span class="cnt" data-counter="${counter}"></span>` : ''}</a>`;

const navGroup = (label, items) => html`<div class="nav_group" role="group" aria-label="${label}">
  <div class="nav_label" aria-hidden="true">${label}</div>
  ${items.filter((n) => !n.when || n.when()).map((n) => navItem(n.key, n.text, n.icon, n.href(), n.counter))}
</div>`;

const navItems = () => html`
  ${navGroup(tr('Моя мережа'), SOCIAL_NAV)}
  ${navGroup(tr('Медіатека'), MEDIA_NAV)}
  <div class="nav_sep"></div>
  ${navItem('settings', tr('Налаштування'), 'settings', '#/settings')}`;

function layout() {
  const name = window.SITE_NAME || tr('Здибанка');
  const u = me();
  return html`
    <header id="topbar">
      <div class="topbar_in">
        <a href="#/feed" class="brand" aria-label="${name}">${brandMark()}<span class="brand_name">${name.toLowerCase()}</span></a>
        <form class="top_search" data-form="head-search" role="search">${icon('search', 18)}<input name="q" type="search" placeholder="Пошук" aria-label="Пошук" aria-keyshortcuts="Control+K Meta+K"><kbd aria-hidden="true">${/Mac|iPhone|iPad/.test(navigator.platform) ? '⌘ K' : 'Ctrl K'}</kbd></form>
        <div class="top_actions">
          <a class="watch_shortcut" href="#/videos?tab=together" aria-label="Спільний перегляд" title="Спільний перегляд">${icon('video', 20)}<span>Дивитися разом</span><b class="cnt"></b></a>
          <button type="button" class="icon_btn nav_compact" data-act="nav-compact" aria-controls="sidenav" aria-label="Компактне меню" title="Компактне меню">${icon('sidebar', 21)}</button>
          <a href="#/chat" class="icon_btn" title="Повідомлення" aria-label="Повідомлення" data-menu="messages">${icon('chat', 22)}<span class="cnt" data-counter="messages"></span></a>
          <a href="#/notifications" class="icon_btn" title="Сповіщення" aria-label="Сповіщення" data-menu="notifications">${icon('bell', 22)}<span class="cnt" data-counter="notifications"></span></a>
          <button type="button" class="me_btn" data-act="account-menu" aria-label="Мій обліковий запис"><img class="me_ava" src="${avatarUrl(u)}" alt=""></button>
        </div>
      </div>
    </header>
    <div class="shell">
      <aside id="sidenav">
        <button type="button" class="icon_btn drawer_close" data-act="menu-close" aria-label="Закрити меню">${icon('x', 18)}</button>
        <a href="#/u/${u.id}" class="me_card" data-menu="profile" aria-label="Мій профіль">
          <img class="me_ava" src="${avatarUrl(u)}" alt="">
          <span><b class="me_name">${u.name}</b><small>Мій профіль</small></span>
        </a>
        <nav class="nav" aria-label="Розділи">${navItems()}</nav>
        <div class="np" aria-label="Зараз грає">${player.controls('pl_side')}</div>
      </aside>
      <main id="page_body"></main>
    </div>
    <div class="side_overlay" data-act="menu-close"></div>
    <div class="mobile_player" aria-label="Зараз грає">${player.controls('pl_mobile')}</div>
    <nav id="tab_bar" aria-label="Швидкі розділи">
      <a href="#/feed" data-menu="feed">${icon('home', 24)}<span>Стрічка</span></a>
      <a href="#/chat" data-menu="messages">${icon('chat', 24)}<span>Чати</span><b class="cnt" data-counter="messages"></b></a>
      ${window.SERVER_INFO?.p2p ? html`<a href="#/nearby" data-menu="nearby">${icon('wifi', 24)}<span>Поруч</span></a>` : html`<a href="#/friends" data-menu="friends">${icon('users', 24)}<span>Друзі</span><b class="cnt" data-counter="friends"></b></a>`}
      <a href="#/media" data-menu="media">${icon('media', 24)}<span>Медіа</span></a>
      <button type="button" data-act="menu-toggle" aria-expanded="false" aria-controls="sidenav">${icon('menu', 24)}<span>Меню</span>${window.SERVER_INFO?.p2p ? html`<b class="cnt" data-counter="friends"></b>` : ''}</button>
    </nav>`;
}

function updateCounters() {
  const c = getCounters();
  for (const el of $$('[data-counter]')) {
    const n = c[el.dataset.counter] || 0;
    el.textContent = n ? (n > 99 ? '99+' : String(n)) : '';
  }
  const base = window.PAGE_TITLE || document.title.replace(/^\(\d+\) /, '');
  document.title = c.messages ? `(${c.messages}) ${base}` : base;
}

// Прокручуємо лише список розділів, не зсуваючи сторінку чи плеєр.
function revealMenuItem() {
  const item = $('#sidenav .nav_item.active');
  if (!item) return;
  const nav = item.closest('.nav');
  const box = nav.getBoundingClientRect();
  const rect = item.getBoundingClientRect();
  if (rect.top < box.top || rect.bottom > box.bottom) {
    nav.scrollTop += rect.top - box.top - (box.height - rect.height) / 2;
  }
}

const navObserver = 'ResizeObserver' in window ? new ResizeObserver(revealMenuItem) : null;

function updateMenu() {
  const key = menuKey(current.path);
  for (const a of $$('[data-menu]')) {
    const active = a.dataset.menu === key || (a.closest('#tab_bar') && a.dataset.menu === 'media' && ['audio', 'videos', 'photos', 'podcasts', 'offline'].includes(key));
    a.classList.toggle('active', active);
    if (active) a.setAttribute('aria-current', 'location');
    else a.removeAttribute('aria-current');
  }
  setDrawer(false);
  requestAnimationFrame(revealMenuItem);
}

/* ---------- Тема й акцент ---------- */

const darkMq = matchMedia('(prefers-color-scheme: dark)');
const THEMES = ['auto', 'light', 'dark'];
export const ACCENTS = { teal: '#006d68', violet: '#7357f6', coral: '#c64327', blue: '#2f6fec', rose: '#c63569' };

export function applyTheme(theme, accent) {
  const u = me();
  let t = theme || u?.theme || localStorage.getItem('zd_theme') || 'auto';
  if (!THEMES.includes(t)) t = 'auto';
  let a = accent || u?.accent || localStorage.getItem('zd_accent') || 'teal';
  if (!ACCENTS[a]) a = 'teal';
  localStorage.setItem('zd_theme', t);
  localStorage.setItem('zd_accent', a);
  const dark = t === 'dark' || (t === 'auto' && darkMq.matches);
  document.documentElement.dataset.theme = dark ? 'dark' : 'light';
  document.documentElement.dataset.accent = a;
  const meta = document.querySelector('meta[name=theme-color]');
  if (meta) meta.content = getComputedStyle(document.documentElement).getPropertyValue('--bg').trim();
  paintBars();
}
darkMq.addEventListener?.('change', () => applyTheme());

/**
 * Застосунок на Android (MainActivity.Bars): рядок стану — кольору верхньої смуги сторінки, смуга жестів — кольору
 * нижнього меню. Інакше в темній темі зверху й знизу світлі смуги. Перефарбовуємо, коли змінюється тема чи весь екран.
 */
function paintBars() {
  const bars = window.ZdybankaBars;
  if (!bars) return;
  requestAnimationFrame(() => {
    const parse = (c) => {
      const h = /^#([0-9a-f]{6})$/i.exec(c.trim());
      return h ? [0, 2, 4].map((i) => parseInt(h[1].slice(i, i + 2), 16)) : (c.match(/[\d.]+/g) || []).map(Number);
    };
    let base = parse(getComputedStyle(document.body).backgroundColor);
    if (base.length < 3 || base[3] === 0) base = parse(getComputedStyle(document.documentElement).getPropertyValue('--bg'));
    // напівпрозора смуга (скло) — змішана з тлом сторінки під нею
    const colorOf = (sel) => {
      const el = document.querySelector(sel);
      if (!el || !el.getClientRects().length) return base;
      const [r, g, b, a = 1] = parse(getComputedStyle(el).backgroundColor);
      return [r, g, b].map((v, i) => Math.round(v * a + base[i] * (1 - a)));
    };
    const hex = (c) => `#${c.slice(0, 3).map((v) => Math.max(0, Math.min(255, v | 0)).toString(16).padStart(2, '0')).join('')}`;
    const dark = (c) => 0.299 * c[0] + 0.587 * c[1] + 0.114 * c[2] < 140;
    const top = colorOf('#topbar');
    const bottom = colorOf('#tab_bar');
    bars.set(hex(top), hex(bottom), dark(top), dark(bottom));
  });
}
if (window.ZdybankaBars) new MutationObserver(paintBars).observe(document.getElementById('app'), { childList: true });

/* ---------- Звук нового повідомлення ---------- */
let audioCtx = null;
function beep() {
  if (localStorage.getItem('zd_sound') === 'off') return;
  try {
    audioCtx = audioCtx || new (window.AudioContext || window.webkitAudioContext)();
    const t = audioCtx.currentTime;
    for (const [i, f] of [[0, 784], [0.1, 1047]]) {
      const o = audioCtx.createOscillator();
      const gN = audioCtx.createGain();
      o.frequency.value = f;
      o.type = 'sine';
      gN.gain.setValueAtTime(0.0001, t + i);
      gN.gain.exponentialRampToValueAtTime(0.13, t + i + 0.02);
      gN.gain.exponentialRampToValueAtTime(0.0001, t + i + 0.22);
      o.connect(gN).connect(audioCtx.destination);
      o.start(t + i);
      o.stop(t + i + 0.26);
    }
  } catch {}
}

function compactMenu(compact) {
  document.body.classList.toggle('compact_menu', compact);
  $('.nav_compact').setAttribute('aria-pressed', String(compact));
}
action('nav-compact', () => {
  const compact = !document.body.classList.contains('compact_menu');
  compactMenu(compact);
  localStorage.setItem('zd_compact', compact ? '1' : '0');
});

function startApp() {
  if (started) return;
  started = true;
  const app = document.getElementById('app');
  document.body.className = '';
  applyTheme();
  app.innerHTML = String(layout());
  compactMenu(localStorage.getItem('zd_compact') === '1');
  navObserver?.observe($('#sidenav .nav'));
  player.markRows();
  updateCounters();

  connectRealtime();
  resumeOffline(); // незавершене збереження з минулого разу
  startUpdates();
  if (!location.hash || location.hash === '#' || location.hash === '#/') history.replaceState(null, '', '#/feed');
  render();
}

function bindAppEvents() {
  on('route', updateMenu);
  on('counters', (c) => setCounters(c));
  on('hello', (d) => setCounters(d.counters));
  on('counters_changed', updateCounters);
  // змінилося, які розділи є на сервері (наприклад, адмін додав перший канал Telegram — з’являються «Новини»)
  on('server_info_stale', () => get('/server-info').then((info) => {
    const was = window.SERVER_INFO || {};
    window.SERVER_INFO = info;
    const nav = $('#sidenav .nav');
    if (!nav || (!!was.news === !!info.news && !!was.p2p === !!info.p2p)) return;
    nav.innerHTML = String(navItems());
    updateCounters();
    updateMenu();
  }).catch(() => {}));
  // свої ім’я чи аватарку змінено на іншому своєму пристрої — перечитати
  on('me_changed', () => {
    const session = getToken();
    get('/me').then((r) => {
      if (session !== getToken()) return;
      setMe(r.user);
      if (desktop) localStorage.setItem(LS_ME, JSON.stringify({ id: r.user.id, name: r.user.name, login: r.user.login, site: window.SITE_NAME || '' }));
    }).catch(() => {});
  });
  on('me', (u) => {
    if (!u) return;
    applyTheme();
    for (const img of $$('.me_ava')) img.src = avatarUrl(u);
    const nm = $('.me_name');
    if (nm) nm.textContent = u.name;
  });

  on('message_new', ({ message, from }) => {
    if (message.out) return;
    const inChat = current.path === `/chat/${message.peer_id}` && document.visibilityState === 'visible';
    if (inChat) return;
    beep();
    notifier({
      title: from.name,
      text: msgSnippet(message).slice(0, 140),
      image: avatarUrl(from),
      href: `#/chat/${from.id}`,
    });
  });
  on('notification', (n) => {
    if (!n.actor || (n.type === 'family_invite' && current.path === '/family') ||
        (n.type === 'playlist_invite' && current.path === '/audio' && current.query.view === 'playlists')) return;
    notifier({ title: n.type === 'family_reminder' ? tr('Родина') : n.actor.name, text: notifText(n), image: avatarUrl(n.actor), href: notifHref(n) });
  });
  on('link_request', (l) => {
    // свій новий пристрій просить стати вашим — вікно з кодом поверх застосунку, де б людина не була
    beep();
    askLink(l);
  });
  on('friend_request', ({ from, code }) => {
    // знайомство з людиною з іншого вузла — з кодом, який має збігтися в обох
    if (code) notifier({ title: from.name, text: tr`хоче дружити, код ${code.slice(0, 3)} ${code.slice(3)}`, image: avatarUrl(from), href: '#/nearby' });
    else notifier({ title: from.name, text: tr('хоче додати вас у друзі'), image: avatarUrl(from), href: '#/friends?section=requests' });
  });

  // Сторінка повертається з фону — оновити лічильники
  document.addEventListener('visibilitychange', () => {
    const session = getToken();
    if (document.visibilityState === 'visible' && session) get('/counters').then((c) => {
      if (session === getToken()) setCounters(c);
    }).catch(() => {});
  });
}

export async function enterApp() {
  const r = await get('/me');
  setMe(r.user);
  // для офлайн-режиму застосунку: хто ми, коли сервер недоступний
  if (desktop) localStorage.setItem(LS_ME, JSON.stringify({ id: r.user.id, name: r.user.name, login: r.user.login, site: window.SITE_NAME || '' }));
  setCounters(r.counters);
  startApp();
}

export function leaveApp() {
  navObserver?.disconnect();
  closeDock();
  leaveRoute();
  closeOverlays();
  disconnectRealtime();
  player.stop();
  setToken(null);
  setMe(null);
  localStorage.removeItem(LS_ME);
  started = false;
  window.FT_OFFLINE = false;
  document.body.className = '';
  history.replaceState(null, '', '#/');
  document.getElementById('app').replaceChildren();
  document.getElementById('notifiers').replaceChildren();
  return boot();
}

/* ---------- Глобальні дії ---------- */

async function logout() {
  await player.saveAll();
  await leaveListening().catch(() => {});
  try {
    await post('/auth/logout');
  } catch {}
  leaveApp();
}
action('logout', logout);
function setDrawer(open) {
  const toggle = $('[data-act="menu-toggle"]');
  if (!toggle || open === document.body.classList.contains('side_open')) return;
  document.body.classList.toggle('side_open', open);
  toggle.setAttribute('aria-expanded', String(open));
  for (const el of $$('#topbar, #page_body, #tab_bar, .mobile_player')) el.inert = open;
  if (open) $('#sidenav .me_card').focus();
  else if (toggle.getClientRects().length) toggle.focus({ preventScroll: true });
}

action('menu-toggle', () => setDrawer(true));
action('menu-close', () => setDrawer(false));
document.addEventListener('click', (e) => {
  if (e.target.closest('#sidenav a[href]')) setDrawer(false);
});
matchMedia('(max-width: 760px)').addEventListener('change', () => setDrawer(false));
document.addEventListener('keydown', (e) => {
  if (e.key === 'Escape') setDrawer(false);
  if ((e.metaKey || e.ctrlKey) && !e.altKey && !e.shiftKey && e.code === 'KeyK') {
    const search = $('.top_search input');
    if (search && !search.closest('[inert]') && !$('.popover')) {
      e.preventDefault();
      search.focus();
      search.select();
    }
  }
});

action('account-menu', (el) => {
  const u = me();
  popover(el, [
    { text: tr('Мій профіль'), icon: 'user', href: `#/u/${u.id}` },
    { text: tr('Редагувати профіль'), icon: 'edit', href: '#/edit' },
    { text: tr('Налаштування'), icon: 'settings', href: '#/settings' },
    'sep',
    { text: tr('Вийти'), icon: 'logout', danger: true, onClick: logout },
  ], { head: html`<b>${u.name}</b><small>@${u.login}</small>` });
});

formHandler('head-search', (f) => {
  const q = f.q.value.trim();
  go(`/search?q=${encodeURIComponent(q)}`);
  f.q.value = '';
  f.q.blur();
});

action('audio-add', async (el) => {
  await post(`/audio/${el.dataset.id}/add`);
  el.outerHTML = String(html`<span class="ar_act ar_done" title="Додано">${icon('check', 16)}</span>`);
});

/* ---------- Запуск ---------- */

onUnauthorized(() => {
  if (started) {
    leaveApp();
    notifier({ text: tr('Сесія завершилась — увійдіть знову'), error: true });
  }
});

onNotFound(({ el }) => {
  setTitle(tr('Сторінку не знайдено'));
  el.innerHTML = String(emptyState('search', tr('Сторінку не знайдено'), {
    text: tr('Можливо, сторінку видалили або в посиланні є помилка.'),
    actions: html`<a class="btn" href="#/feed">Перейти до стрічки</a>`,
  }));
});

onRouteError((e, ctx) => {
  const missing = e.status === 404;
  const title = missing ? tr('Сторінку не знайдено') : tr('Не вдалося завантажити сторінку');
  setTitle(title);
  const saved = desktop && e.status === 0 && hasSaved() ? html`<a class="btn btn_gray" href="#/offline">${icon('download', 16)}Збережене</a>` : '';
  ctx.render(emptyState(missing ? 'search' : 'info', title, {
    text: e.message,
    actions: html`<button type="button" class="btn" data-act="route-retry">${icon('refresh', 16)}Спробувати ще раз</button>
      ${saved || (missing ? html`<a class="btn btn_gray" href="#/feed">Перейти до стрічки</a>` : '')}`,
  }));
});
action('route-retry', () => render({ keepScroll: true }));

bindAppEvents();
registerRoutes(route, go);
// відео, що грає, не зупиняється, коли йдеш на іншу сторінку (videodock.js)
beforeNavigate(keepPlaying);
// відео чекає у вікні в кутку — пункт меню його розділу («Відео») веде назад до нього, а не до списку
document.addEventListener('click', (e) => {
  const back = dockedPage();
  const a = back && e.target.closest?.('a[data-menu]');
  if (!a || e.button !== 0 || e.ctrlKey || e.metaKey || e.shiftKey || e.altKey) return;
  const path = back.slice(1).split('?')[0];
  if (a.dataset.menu !== menuKey(path) || menuKey(current.path) === a.dataset.menu) return;
  e.preventDefault();
  location.hash = back;
}, true);

/* ---------- Офлайн-режим застосунку для комп’ютера ---------- */
// Сервер недоступний, а на комп’ютері є збережене — показуємо його й плеєр. Коли сервер з’явиться, кнопка
// «Підключитися» відкриє застосунок як завжди (самі не перемикаємо, щоб не обірвати музику).

const LS_ME = 'zd_me';
let offlineTimer = 0;

function offlineLayout() {
  const u = me();
  return html`
    <header id="topbar">
      <div class="topbar_in">
        <a href="#/offline" class="brand" aria-label="${window.SITE_NAME}">${brandMark()}<span class="brand_name">${window.SITE_NAME.toLowerCase()}</span></a>
        <div class="offline_banner" role="status">${icon('info', 18)}<span class="ob_text">Немає зв’язку з сервером — доступне збережене на комп’ютері</span>
          <a role="button" tabindex="0" class="btn btn_small" data-act="offline-reconnect">Підключитися</a></div>
      </div>
    </header>
    <div class="shell">
      <aside id="sidenav">
        <div class="me_card"><img class="me_ava" src="${NO_AVATAR}" alt=""><span><b class="me_name">${u.name}</b><small>Офлайн</small></span></div>
        <nav class="nav" aria-label="Розділи">
          ${navItem('offline', tr('Збережене'), 'download', '#/offline')}
          <div class="nav_sep"></div>
          <a role="button" tabindex="0" class="nav_item" data-act="change-server">${icon('server', 22)}<span>Інший сервер</span></a>
        </nav>
        <div class="np" aria-label="Зараз грає">${player.controls('pl_side')}</div>
      </aside>
      <main id="page_body"></main>
    </div>
    <div class="mobile_player" aria-label="Зараз грає">${player.controls('pl_mobile')}</div>`;
}

function startOffline() {
  let cached = {};
  try {
    cached = JSON.parse(localStorage.getItem(LS_ME)) || {};
  } catch {}
  setMe({ id: cached.id || 0, name: cached.name || tr('Я'), login: cached.login || '', avatar: '' });
  window.SITE_NAME = cached.site || window.SITE_NAME || tr('Здибанка');
  window.SERVER_INFO = {};
  window.FT_OFFLINE = true;
  started = true;
  document.body.className = 'offline_mode';
  applyTheme();
  document.getElementById('app').innerHTML = String(offlineLayout());
  player.markRows();
  if (!location.hash.startsWith('#/offline')) history.replaceState(null, '', '#/offline');
  render();
  // поки сервер недоступний — перевіряти щопівхвилини, а коли з’явиться, сказати про це
  clearInterval(offlineTimer);
  offlineTimer = setInterval(async () => {
    try {
      await get('/server-info');
    } catch {
      return;
    }
    clearInterval(offlineTimer);
    const t = $('.ob_text');
    if (t) t.textContent = tr('Сервер знову доступний');
    $('.offline_banner')?.classList.add('back');
  }, 30000);
}

action('offline-reconnect', async (el) => {
  try {
    await get('/server-info');
  } catch {
    notifier({ text: tr('Сервер досі недоступний'), error: true });
    return;
  }
  el.textContent = tr('Підключаємося…');
  history.replaceState(null, '', '#/feed');
  location.reload();
});

async function boot() {
  applyTheme();
  const app = document.getElementById('app');
  if (desktop) {
    // «Цей комп’ютер — сервер»: дочекатися, поки застосунок його запустить
    const local = await useLocalServer(() => {
      app.innerHTML = String(html`<div class="boot boot_text"><img class="brand_mark" src="img/favicon.svg" alt="Здибанка"><span>Запускаємо сервер…</span></div>`);
    });
    await initOffline(); // збережене прив’язане до адреси сервера, тож — після того, як вона відома
    if (local?.mode === 'local' && local.state !== 'running') return showServerSetup(local.error || tr('Сервер на цьому комп’ютері не запустився'));
  }
  if (needsServer()) return showServerSetup();
  try {
    const info = await get('/server-info');
    window.SITE_NAME = tr(info.name || '');
    window.SERVER_INFO = info;
    setTitle('');
  } catch (e) {
    if (desktop && e.status === 0 && getToken() && hasSaved()) return startOffline();
    if (isApp) return showServerSetup(e.message);
    app.innerHTML = String(html`<div class="fatal">${empty(tr`Сервер недоступний: ${e.message}`)}<div class="center"><a class="btn" href="">Оновити</a></div></div>`);
    return undefined;
  }
  if (!getToken()) return showAuth();
  try {
    await enterApp();
  } catch (e) {
    if (e.status === 401) {
      setToken(null);
      return showAuth();
    }
    app.innerHTML = String(html`<div class="fatal">${empty(tr`Не вдалося з’єднатися з сервером: ${e.message}`)}<div class="center"><a class="btn" href="">Оновити</a></div></div>`);
  }
  return undefined;
}

window.addEventListener('error', (e) => console.error(e.error || e.message));
window.addEventListener('unhandledrejection', (e) => showError(e.reason));

export { media, parseHash };
boot();
