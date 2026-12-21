// Простий hash-роутер: #/id1, #/im/5, #/search?q=... Працює і з file://, і в Capacitor.
import { emit } from './api.js';

const routes = [];
let navId = 0;
let leaveFns = [];
let notFoundHandler = null;
let errorHandler = null;
const navHooks = [];
let shownHash = null; // адреса сторінки, що зараз на екрані

/** fn(сторінка, її адреса) — перед тим, як сторінку замінить інша (не при оновленні тієї самої). */
export const beforeNavigate = (fn) => {
  navHooks.push(fn);
};
export const ABORT = Symbol('abort');

export const current = { path: '/', query: {} };

export function route(pattern, handler) {
  const keys = [];
  const re = new RegExp(`^${pattern.replace(/:(\w+)/g, (_, k) => {
    keys.push(k);
    return '(\\d+)'; // усі параметри маршрутів — числові id
  })}/?$`);
  routes.push({ re, keys, handler });
}

export const onNotFound = (fn) => {
  notFoundHandler = fn;
};
export const onRouteError = (fn) => {
  errorHandler = fn;
};

export function parseHash() {
  const h = location.hash.slice(1) || '/';
  const i = h.indexOf('?');
  const path = (i >= 0 ? h.slice(0, i) : h) || '/';
  const query = Object.fromEntries(new URLSearchParams(i >= 0 ? h.slice(i + 1) : ''));
  return { path, query };
}

export function go(path, { replace = false } = {}) {
  const target = `#${path}`;
  if (location.hash === target) return render();
  if (replace) {
    history.replaceState(null, '', target);
    render();
  } else location.hash = target;
}

export const reload = () => render({ keepScroll: true });

export function leaveRoute() {
  navId++;
  for (const fn of leaveFns) {
    try {
      fn();
    } catch {}
  }
  leaveFns = [];
}

export async function render({ keepScroll = false } = {}) {
  const page = document.getElementById('page_body');
  if (page && shownHash !== null && shownHash !== location.hash) {
    for (const fn of navHooks) {
      try {
        fn(page, shownHash);
      } catch {}
    }
  }
  shownHash = location.hash;
  leaveRoute();
  const { path, query } = parseHash();
  const id = navId;
  const el = document.getElementById('page_body');
  if (!el) return;
  // Змінюємо лише вміст сторінки під час першого показу нового розділу.
  // Фільтри, оновлення наживо та перехід між чатами не мають блимати.
  let entering = current.path !== '/' && current.path.split('/')[1] !== path.split('/')[1];
  current.path = path;
  current.query = query;
  emit('route', { path, query });
  if (!keepScroll) window.scrollTo(0, 0);

  for (const r of routes) {
    const m = path.match(r.re);
    if (!m) continue;
    const params = {};
    r.keys.forEach((k, i) => {
      params[k] = decodeURIComponent(m[i + 1]);
    });
    // Не показуємо індикатор на швидких переходах. Попередній запит не може
    // прибрати індикатор наступного, навіть якщо відповідь прийшла пізніше.
    el.setAttribute('aria-busy', 'true');
    const timer = setTimeout(() => document.getElementById('topbar')?.classList.add('route_loading'), 180);
    let pending = true;
    function ready() {
      if (!pending) return;
      pending = false;
      clearTimeout(timer);
      el.removeAttribute('aria-busy');
      document.getElementById('topbar')?.classList.remove('route_loading');
    }
    leaveFns.push(ready);
    const ctx = {
      el,
      params,
      query,
      path,
      alive: () => id === navId,
      onLeave(fn) {
        if (id === navId) leaveFns.push(fn);
        else fn();
      },
      /** Вставити HTML у сторінку; якщо користувач уже пішов на іншу — перервати. */
      render(h) {
        if (id !== navId) throw ABORT;
        ready();
        el.innerHTML = String(h);
        if (entering) {
          entering = false;
          if (el.animate && matchMedia('(prefers-reduced-motion: no-preference)').matches) {
            const fade = el.animate([{ opacity: .55 }, { opacity: 1 }], { duration: 160, easing: 'ease-out' });
            leaveFns.push(() => fade.cancel());
          }
        }
        requestAnimationFrame(() => {
          if (id !== navId) return;
          for (const tab of el.querySelectorAll('.tabs .tab.active, .hero_tabs .hero_tab.active')) {
            const bar = tab.parentElement;
            if (bar.scrollWidth <= bar.clientWidth) continue;
            const box = bar.getBoundingClientRect();
            const item = tab.getBoundingClientRect();
            if (item.left < box.left || item.right > box.right) bar.scrollLeft += item.left - box.left - (box.width - item.width) / 2;
          }
        });
        return el;
      },
    };
    try {
      await r.handler(ctx);
    } catch (e) {
      if (e === ABORT || id !== navId) return;
      console.error(e);
      if (errorHandler) errorHandler(e, ctx);
    } finally {
      ready();
    }
    return;
  }
  if (notFoundHandler) notFoundHandler({ el, path });
}

// скільки разів переходили всередині застосунку: «Закрити» на сторінці фото вертається назад, лише коли є куди
let moves = 0;
export const canGoBack = () => moves > 0;

window.addEventListener('hashchange', () => {
  moves++;
  render();
});
