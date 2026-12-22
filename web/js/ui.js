import { media } from './api.js';
import { icon } from './icons.js';
import { forms as wordForms, lang, localize, tr } from './i18n.js';
import { linkParts } from './links.js';

/* ---------- Безпечні HTML-шаблони ---------- */

export class Html {
  constructor(s) {
    this.s = s;
  }
  toString() {
    return this.s;
  }
}
export const raw = (s) => new Html(String(s ?? ''));

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
export const esc = (s) => String(s ?? '').replace(/[&<>"']/g, (c) => ESC[c]);

function val(v) {
  if (v === null || v === undefined || v === false || v === true) return '';
  if (v instanceof Html) return v.s;
  if (Array.isArray(v)) return v.map(val).join('');
  return esc(v);
}

/** Тегований шаблон: усі підстановки екрануються, крім Html/raw(). Тексти в ньому перекладаються самі (i18n.js). */
export function html(strings, ...vals) {
  const l = localize(strings);
  if (l) return new Html(l.order.reduce((s, v, i) => s + val(vals[v]) + l.parts[i + 1], l.parts[0]));
  let out = strings[0];
  for (let i = 0; i < vals.length; i++) out += val(vals[i]) + strings[i + 1];
  return new Html(out);
}

export const $ = (sel, root = document) => root.querySelector(sel);
export const $$ = (sel, root = document) => [...root.querySelectorAll(sel)];

export function toNode(h) {
  const t = document.createElement('template');
  t.innerHTML = String(h).trim();
  return t.content.firstElementChild;
}

/** Текст користувача: екранування, посилання, переноси рядків. */
export function fmt(text) {
  const out = linkParts(text).map((p) => (p.url
    ? `<a href="${esc(p.url)}" target="_blank" rel="noopener noreferrer">${esc(p.label)}</a>`
    : esc(p.text)));
  return raw(out.join('').replace(/\n/g, '<br>'));
}

/* ---------- Дати, числа, відмінки ---------- */

const MONTHS = [tr('січ'), tr('лют'), tr('бер'), tr('кві'), tr('тра'), tr('чер'), tr('лип'), tr('сер'), tr('вер'), tr('жов'), tr('лис'), tr('гру')];
export const MONTHS_GEN = [tr('січня'), tr('лютого'), tr('березня'), tr('квітня'), tr('травня'), tr('червня'), tr('липня'), tr('серпня'), tr('вересня'), tr('жовтня'), tr('листопада'), tr('грудня')];
const pad = (n) => String(n).padStart(2, '0');
const sameDay = (a, b) => a.getFullYear() === b.getFullYear() && a.getMonth() === b.getMonth() && a.getDate() === b.getDate();

export function fdate(ts) {
  if (!ts) return '';
  const d = new Date(ts * 1000);
  const n = new Date();
  const time = `${d.getHours()}:${pad(d.getMinutes())}`;
  if (sameDay(d, n)) return tr`сьогодні о ${time}`;
  const y = new Date(n);
  y.setDate(n.getDate() - 1);
  if (sameDay(d, y)) return tr`вчора о ${time}`;
  if (d.getFullYear() === n.getFullYear()) return tr`${d.getDate()} ${MONTHS[d.getMonth()]} о ${time}`;
  return `${d.getDate()} ${MONTHS[d.getMonth()]} ${d.getFullYear()}`;
}

/** Коротка дата для списків повідомлень. */
export function fdateShort(ts) {
  const d = new Date(ts * 1000);
  const n = new Date();
  if (sameDay(d, n)) return `${d.getHours()}:${pad(d.getMinutes())}`;
  if (d.getFullYear() === n.getFullYear()) return `${d.getDate()} ${MONTHS[d.getMonth()]}`;
  return `${pad(d.getDate())}.${pad(d.getMonth() + 1)}.${String(d.getFullYear()).slice(2)}`;
}

export const ftime = (ts) => {
  const d = new Date(ts * 1000);
  return `${d.getHours()}:${pad(d.getMinutes())}`;
};

export function fbirthday(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || '');
  if (!m) return s || '';
  return tr`${Number(m[3])} ${MONTHS_GEN[Number(m[2]) - 1]} ${m[1]} р.`;
}

export function plural(n, one, few, many) {
  if (lang !== 'uk') {
    const f = wordForms(one, few, many);
    if (f) return Math.abs(n) === 1 ? f[0] : f[1];
  }
  const a = Math.abs(n) % 100;
  const b = a % 10;
  if (a > 10 && a < 20) return many;
  if (b > 1 && b < 5) return few;
  if (b === 1) return one;
  return many;
}
export const pl = (n, one, few, many) => `${n} ${plural(n, one, few, many)}`;

export function fdur(sec) {
  sec = Math.max(0, Math.round(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  return h ? `${h}:${pad(m)}:${pad(s)}` : `${m}:${pad(s)}`;
}

export function fsize(bytes) {
  if (bytes < 1024) return tr`${bytes} Б`;
  if (bytes < 1024 ** 2) return tr`${(bytes / 1024).toFixed(1)} КБ`;
  if (bytes < 1024 ** 3) return tr`${(bytes / 1024 ** 2).toFixed(1)} МБ`;
  return tr`${(bytes / 1024 ** 3).toFixed(2)} ГБ`;
}

/** Слово з урахуванням статі: g(user, 'заходив', 'заходила'). */
export const g = (u, male, female) => (u && u.sex === 1 ? female : male);

export function lastSeenText(u) {
  if (u.online) return tr('онлайн');
  if (!u.last_seen) return '';
  return `${g(u, tr('був'), tr('була'))} ${fdate(u.last_seen)}`;
}

/* ---------- Аватарки та посилання ---------- */

export const NO_AVATAR = 'img/noavatar.svg';
export const NO_GROUP = 'img/nogroup.svg';

export const avatarUrl = (u) => (u && u.avatar ? media(u.avatar) : NO_AVATAR);
export const groupAvatarUrl = (c) => (c && c.avatar ? media(c.avatar) : NO_GROUP);

export function ownerHref(o) {
  if (!o) return '#/';
  return o.type === 'community' ? `#/news?channel=${o.id}` : `#/u/${o.id}`;
}

export function avatar(u, size = 'm', { href, online = false } = {}) {
  const isGroup = u && u.type === 'community';
  const src = isGroup ? groupAvatarUrl(u) : avatarUrl(u);
  return html`<a href="${href || ownerHref(u)}" class="ava ava_${size}${isGroup ? ' is_group' : ''}${online && u && u.online ? ' is_online' : ''}"><img src="${src}" alt="" loading="lazy"></a>`;
}

export const userLink = (u, cls = '') => html`<a href="#/u/${u.id}" class="user_link ${cls}">${u.name}</a>`;
export const ownerLink = (o, cls = '') => html`<a href="${ownerHref(o)}" class="user_link ${cls}">${o.name}</a>`;
export const onlineMark = (u) => (u && u.online ? html`<span class="online_mark">онлайн</span>` : '');

/** Порожній розділ з підказкою й доступними діями. */
export function emptyState(symbol, title, { text, actions } = {}) {
  return html`<div class="empty empty_state">
    <span class="empty_art" aria-hidden="true">
      ${icon(symbol, 32)}${icon('spark', 21)}${icon('spark', 13)}
    </span>
    <h2>${title}</h2>
    ${text ? html`<p>${text}</p>` : ''}
    ${actions ? html`<div class="empty_actions">${actions}</div>` : ''}
  </div>`;
}

export const loader = () => html`<div class="loading"><span></span><span></span><span></span></div>`;
/** Компактна підказка для вставок у картки. */
export const empty = (text) => html`<div class="empty">${text}</div>`;

/* ---------- Делеговані дії ---------- */

const actions = {};
const forms = {};
/** Зареєструвати дію для елементів з data-act="name". */
export const action = (name, fn) => {
  actions[name] = fn;
};
/** Зареєструвати обробник для <form data-form="name">. */
export const formHandler = (name, fn) => {
  forms[name] = fn;
};

document.addEventListener('click', (e) => {
  const t = e.target.closest('[data-act]');
  if (!t || t.classList.contains('disabled')) return;
  const fn = actions[t.dataset.act];
  if (!fn) return;
  e.preventDefault();
  if (t.classList.contains('busy')) return; // друге натискання, поки перше ще виконується (див. busy)
  Promise.resolve(fn(t, e)).catch(showError);
});

document.addEventListener('submit', (e) => {
  const f = e.target;
  const fn = f.dataset && forms[f.dataset.form];
  if (!fn) return;
  e.preventDefault();
  Promise.resolve(fn(f, e)).catch(showError);
});

// Елементи-дії з role="button" натискаються з клавіатури (Enter / пробіл)
document.addEventListener('keydown', (e) => {
  if ((e.key === 'Enter' || e.key === ' ') && e.target.matches('[data-act][role="button"]')) {
    e.preventDefault();
    e.target.click();
  }
});

// Ctrl/Cmd+Enter відправляє форму з будь-якого textarea
document.addEventListener('keydown', (e) => {
  if (e.key === 'Enter' && (e.ctrlKey || e.metaKey) && e.target.matches('textarea')) {
    e.preventDefault();
    e.target.form?.requestSubmit();
  }
});

/* ---------- Кнопки вибору файлів ---------- */

const uploads = {};
/** Обробник для <input type=file data-upload="name"> — отримує масив файлів і сам input. */
export const uploadHandler = (name, fn) => {
  uploads[name] = fn;
};

/**
 * Кнопка вибору файлів: <label> з вкладеним input, тож її знаходять за підписом
 * і браузери, і засоби автоматизації, а на телефонах вона відкриває галерею/камеру.
 */
export function fileButton(text, name, { accept = '', multiple = false, cls = 'btn', data = {} } = {}) {
  const attrs = Object.entries(data).map(([k, v]) => ` data-${k}="${esc(v)}"`).join('');
  return html`<label class="file_btn ${cls}">${text}<input type="file" class="file_input" data-upload="${name}" accept="${accept}"${multiple ? raw(' multiple') : ''}${raw(attrs)}></label>`;
}

document.addEventListener('change', (e) => {
  const input = e.target;
  if (!input.matches || !input.matches('input[type=file][data-upload]')) return;
  const fn = uploads[input.dataset.upload];
  const files = [...input.files];
  if (!fn || !files.length) return;
  const label = input.closest('label');
  if (label) label.classList.add('busy');
  Promise.resolve(fn(files, input)).catch(showError).finally(() => {
    input.value = '';
    if (label) label.classList.remove('busy');
  });
});

/* ---------- Перетягування файлів мишею ---------- */

/**
 * Атрибути місця, куди можна перетягнути файли з комп’ютера (альбом, нове повідомлення, розмова).
 * targets — [{ upload, accept, multiple }]: той самий обробник, що й у кнопки вибору (uploadHandler),
 * отримує файли й сам цей елемент — тож data-атрибути, які обробник читає з input, ставте й сюди.
 * text — підказка, поки файли тримають над цим місцем.
 */
export const dropZone = (text, ...targets) => raw(` data-drop="${esc(JSON.stringify(targets))}" data-drop-text="${esc(text)}"`);

/** Чи підходить файл під accept, як у <input type=file>: image/*, video/mp4, .flac… */
function fits(file, accept) {
  if (!accept) return true;
  const type = (file.type || '').toLowerCase();
  const name = (file.name || '').toLowerCase();
  return accept.toLowerCase().split(',').map((a) => a.trim()).filter(Boolean)
    .some((a) => (a.endsWith('/*') ? type.startsWith(a.slice(0, -1)) : a.startsWith('.') ? name.endsWith(a) : type === a));
}

const draggingFiles = (e) => [...(e.dataTransfer?.types || [])].includes('Files');
let dropOn = null;
function markDrop(zone) {
  if (zone === dropOn) return;
  dropOn?.classList.remove('drop_on');
  dropOn = zone;
  zone?.classList.add('drop_on');
}

// поза такими місцями файл не відкривається замість застосунку — його просто не приймають
document.addEventListener('dragover', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  const zone = e.target.closest?.('[data-drop]') || null;
  e.dataTransfer.dropEffect = zone ? 'copy' : 'none';
  markDrop(zone);
});
document.addEventListener('dragleave', (e) => {
  if (!e.relatedTarget) markDrop(null); // файл винесли за вікно
});
document.addEventListener('dragend', () => markDrop(null));
document.addEventListener('drop', (e) => {
  if (!draggingFiles(e)) return;
  e.preventDefault();
  const zone = e.target.closest?.('[data-drop]');
  markDrop(null);
  if (!zone) return;
  const files = [...e.dataTransfer.files];
  let targets = [];
  try {
    targets = JSON.parse(zone.dataset.drop);
  } catch {}
  for (const t of targets) {
    const fn = uploads[t.upload];
    const mine = files.filter((f) => fits(f, t.accept));
    if (!fn || !mine.length) continue;
    zone.classList.add('drop_busy');
    Promise.resolve(fn(t.multiple ? mine : mine.slice(0, 1), zone)).catch(showError).finally(() => zone.classList.remove('drop_busy'));
    return;
  }
  toast(files.length ? tr('Такі файли сюди не додаються') : tr('Перетягніть файл з комп’ютера'));
});

/** Заблокувати кнопку на час асинхронної дії. */
export async function busy(btn, fn) {
  if (!btn) return fn();
  if (btn.disabled || btn.classList.contains('busy')) return undefined;
  btn.classList.add('busy');
  btn.disabled = true;
  try {
    return await fn();
  } finally {
    btn.classList.remove('busy');
    btn.disabled = false;
  }
}

/** Автоматична висота textarea. */
export function autosize(ta, max = 300) {
  const fit = () => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.min(max, ta.scrollHeight + 2)}px`;
  };
  ta.addEventListener('input', fit);
  fit();
}

/* ---------- Модальні вікна ---------- */

const modalClosers = new Set();

export function closeOverlays() {
  openPopover?.close();
  for (const close of [...modalClosers].reverse()) close();
}

/**
 * Вікно. autofocus: false — фокус на саме вікно, а не на поле чи першу кнопку: для питань, де випадковий Enter
 * (людина саме писала повідомлення, коли вікно з’явилося) не має нічого підтвердити.
 * У кнопок може бути disabled: true — тоді її вмикають самі (api.buttons[i]).
 */
export function modal({ title, body, buttons = [], width = 450, onClose, autofocus = true } = {}) {
  const root = document.getElementById('modal_root');
  const wrap = toNode(html`
    <div class="box_layer">
      <div class="box" style="max-width:${width}px" role="dialog" aria-modal="true" aria-label="${title || ''}" tabindex="-1">
        <div class="box_title"><span>${title || ''}</span><button type="button" class="box_x" title="Закрити" aria-label="Закрити">${icon('x', 18)}</button></div>
        <div class="box_body"></div>
        ${buttons.length ? html`<div class="box_controls"></div>` : ''}
      </div>
    </div>`);
  const bodyEl = $('.box_body', wrap);
  if (body instanceof Node) bodyEl.appendChild(body);
  else bodyEl.innerHTML = String(body ?? '');

  const opener = document.activeElement;
  const app = document.getElementById('app');
  const close = () => {
    if (!modalClosers.delete(close)) return;
    wrap.remove();
    document.removeEventListener('keydown', onKey);
    if (!root.children.length) {
      document.body.classList.remove('box_open');
      if (app) app.inert = false;
      // фокус — назад на кнопку, що відкрила вікно (для клавіатури й читачів екрана)
      if (opener && opener.isConnected && typeof opener.focus === 'function') opener.focus();
    }
    if (onClose) onClose();
  };
  const onKey = (e) => {
    if (e.key === 'Escape' && root.lastElementChild === wrap) close();
  };
  document.addEventListener('keydown', onKey);
  $('.box_x', wrap).onclick = close;
  wrap.addEventListener('mousedown', (e) => {
    if (e.target === wrap) close();
  });

  const ctrl = $('.box_controls', wrap);
  const btns = [];
  for (const b of buttons) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = b.primary ? 'btn' : 'btn btn_gray';
    btn.textContent = b.text;
    btn.disabled = !!b.disabled;
    btns.push(btn);
    btn.onclick = () => busy(btn, async () => {
      try {
        const res = b.onClick ? await b.onClick(api) : undefined;
        if (res !== false) close();
      } catch (e) {
        showError(e);
      }
    });
    ctrl.appendChild(btn);
  }
  modalClosers.add(close);
  root.appendChild(wrap);
  document.body.classList.add('box_open');
  // сторінка під вікном недоступна ні мишею, ні клавіатурою, ні читачам екрана
  if (app) app.inert = true;
  const firstInput = $('input:not([type=hidden]):not([type=file]), textarea', bodyEl);
  const firstButton = $('.box_controls .btn', wrap);
  const focusTarget = autofocus ? firstInput || firstButton : $('.box', wrap);
  if (focusTarget) setTimeout(() => focusTarget.focus(), 30);
  const api = { el: wrap, body: bodyEl, close, buttons: btns };
  return api;
}

export function confirmBox(text, { title = tr('Підтвердження'), ok = tr('Так'), cancel = tr('Скасувати') } = {}) {
  return new Promise((resolve) => {
    let answered = false;
    modal({
      title,
      body: html`<div class="box_text">${text}</div>`,
      buttons: [
        { text: ok, primary: true, onClick: () => { answered = true; resolve(true); } },
        { text: cancel },
      ],
      onClose: () => {
        if (!answered) resolve(false);
      },
    });
  });
}

export function alertBox(text, title = tr('Повідомлення')) {
  modal({ title, body: html`<div class="box_text">${text}</div>`, buttons: [{ text: tr('Закрити'), primary: true }] });
}

/* ---------- Спливаючі сповіщення (як у старі добрі часи — внизу зліва) ---------- */

export function notifier({ title, text, image, href, timeout = 7000, error = false }) {
  const root = document.getElementById('notifiers');
  if (!root) return;
  const n = toNode(html`
    <div class="notifier${error ? ' notifier_error' : ''}">
      <a class="notifier_x" aria-label="Закрити">✕</a>
      ${image ? html`<img class="notifier_img" src="${image}" alt="">` : ''}
      <div class="notifier_body">
        ${title ? html`<div class="notifier_title">${title}</div>` : ''}
        <div class="notifier_text">${text || ''}</div>
      </div>
    </div>`);
  const close = () => {
    n.classList.add('hide');
    setTimeout(() => n.remove(), 300);
  };
  n.onclick = (e) => {
    if (!e.target.classList.contains('notifier_x') && href) location.hash = href;
    close();
  };
  root.appendChild(n);
  while (root.children.length > 4) root.firstElementChild.remove();
  if (timeout) setTimeout(close, timeout);
}

export function showError(e) {
  if (!e) return;
  console.error(e);
  notifier({ title: tr('Помилка'), text: e.message || String(e), error: true, timeout: 6000 });
}

export const toast = (text) => notifier({ text, timeout: 3000 });

/* ---------- Спливаюче меню ---------- */

let openPopover = null;
/**
 * Меню біля кнопки. items: [{ text, icon, href | onClick, danger }] або 'sep';
 * head — необов'язкова шапка (html).
 */
export function popover(anchor, items, { head = '', align = 'right' } = {}) {
  if (openPopover) {
    const same = openPopover.anchor === anchor;
    openPopover.close();
    if (same) return;
  }
  const el = toNode(html`
    <div class="popover" role="menu">
      ${head ? html`<div class="popover_head">${head}</div>` : ''}
      ${items.filter(Boolean).map((it, i) => (it === 'sep' ? html`<div class="popover_sep"></div>`
        // пункт-завантаження: сам відкриває вибір файлу, далі працює uploadHandler(it.upload)
        : it.upload ? html`<label role="menuitem" tabindex="0" data-i="${i}" class="pop_upload">${it.icon ? icon(it.icon, 18) : ''}<span>${it.text}</span><input type="file" class="file_input" data-upload="${it.upload}" accept="${it.accept || ''}"${raw(Object.entries(it.data || {}).map(([k, v]) => ` data-${k}="${esc(v)}"`).join(''))}></label>`
        : html`<a role="menuitem" tabindex="0" ${it.href ? html`href="${it.href}"` : ''}${/^https?:/.test(it.href || '') ? raw(' target="_blank" rel="noopener"') : ''} data-i="${i}" class="${it.danger ? 'danger' : ''}">${it.icon ? icon(it.icon, 18) : ''}<span>${it.text}</span></a>`))}
    </div>`);
  document.body.appendChild(el);
  const r = anchor.getBoundingClientRect();
  const w = el.offsetWidth;
  const left = align === 'right' ? Math.max(8, r.right - w) : Math.min(r.left, innerWidth - w - 8);
  el.style.left = `${left}px`;
  const below = r.bottom + 6;
  el.style.top = below + el.offsetHeight > innerHeight - 8 ? `${Math.max(8, r.top - el.offsetHeight - 6)}px` : `${below}px`;
  const list = items.filter(Boolean);
  const onScroll = (e) => { if (!el.contains(e.target)) close(); };
  const close = () => {
    if (!el.isConnected) return;
    el.remove();
    document.removeEventListener('mousedown', outside, true);
    document.removeEventListener('keydown', onKey);
    window.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', close);
    openPopover = null;
  };
  const outside = (e) => {
    if (!el.contains(e.target) && !anchor.contains(e.target)) close();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  // вибраний файл: подія вже має свій шлях до document, тож меню можна закривати
  el.addEventListener('change', () => setTimeout(close));
  el.addEventListener('keydown', (e) => {
    const item = e.target.closest('[role="menuitem"]');
    if (!item || !['Enter', ' '].includes(e.key) || e.target.matches('input')) return;
    e.preventDefault();
    (item.querySelector('input') || item).click();
  });
  el.addEventListener('click', (e) => {
    const a = e.target.closest('[data-i]');
    if (!a || a.classList.contains('pop_upload')) return;
    const it = list[Number(a.dataset.i)];
    close();
    if (it && it.onClick) {
      e.preventDefault();
      Promise.resolve(it.onClick()).catch(showError);
    }
  });
  document.addEventListener('mousedown', outside, true);
  document.addEventListener('keydown', onKey);
  window.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', close);
  openPopover = { anchor, close };
  el.querySelector('button, a')?.focus({ preventScroll: true });
  return { el, close };
}

/* ---------- Інше ---------- */

export function setTitle(t) {
  document.title = t ? `${t} | ${window.SITE_NAME || tr('Здибанка')}` : window.SITE_NAME || tr('Здибанка');
  window.PAGE_TITLE = document.title;
}

export function tabs(items, active) {
  return html`<div class="tabs">${items.map((t) => html`<a href="${t.href}" class="tab${t.key === active ? ' active' : ''}"${t.key === active ? html` aria-current="page"` : ''}>${t.text}${t.count ? html` <span class="tab_cnt">${t.count}</span>` : ''}</a>`)}</div>`;
}

/** Хлібні крихти для заголовка: crumbs([['#/u/1', 'Олена'], 'Фото']). */
export function crumbs(parts) {
  return html`${parts.map((p, i) => html`${i ? html`<span class="crumb_sep">/</span>` : ''}${Array.isArray(p) ? html`<a href="${p[0]}">${p[1]}</a>` : p}`)}`;
}

export function pageHead(title, right = '') {
  return html`<div class="page_head"><h2>${title}</h2><div class="page_head_r">${right}</div></div>`;
}

export function blockHead(title, { href, count, right } = {}) {
  const t = href ? html`<a href="${href}">${title}</a>` : title;
  return html`<div class="block_head">${t}${count ? html` <span class="block_cnt">${count}</span>` : ''}${right ? html`<span class="block_head_r">${right}</span>` : ''}</div>`;
}

export function debounce(fn, ms = 300) {
  let t;
  return (...a) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...a), ms);
  };
}

/** Кнопка «Показати ще» для пагінації. */
export function moreButton(text = tr('Показати ще')) {
  return html`<a class="show_more" role="button" tabindex="0" data-more>${text}</a>`;
}
