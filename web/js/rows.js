// Довгі списки частинами: папка на диску з 1500 піснями чи тисячею фото не малюється вся одразу (на телефоні
// сторінка від цього підвисає). Спершу — перші рядки, а наступні з’являються, коли людина догортає до кінця
// показаного: перед кінцем списку стоїть невидима позначка, і щойно вона наближається до екрана, домальовується ще.
// Так само кнопка «Показати ще» з data-auto-more натискається сама, коли до неї догорнули — але лише тоді,
// коли все вже завантажене над нею показано (інакше нові рядки стали б перед недомальованими).
import { html } from './ui.js';

const FIRST = 60;
const STEP = 80;
const lists = new Map(); // ключ позначки → { items, row, shown, after }
let seq = 0;

const io = 'IntersectionObserver' in window ? new IntersectionObserver(seen, { rootMargin: '900px 0px' }) : null;

/**
 * Рядки списку: перші first одразу, решта — під час гортання. row(item, i) → HTML рядка;
 * after(container) — після кожної домальованої частини (наприклад, позначити, що грає зараз).
 */
export function lazyRows(items, row, { first = FIRST, after = null } = {}) {
  if (!io || items.length <= first) return html`${items.map(row)}`;
  const key = `r${++seq}`;
  lists.set(key, { items, row, shown: first, after });
  // позначки сторінок, з яких уже пішли, забуваються
  if (lists.size > 30) lists.delete(lists.keys().next().value);
  return html`${items.slice(0, first).map(row)}<i class="rows_more" data-rows="${key}" aria-hidden="true"></i>`;
}

function grow(mark, all = false) {
  const list = lists.get(mark.dataset.rows);
  if (!list || !mark.isConnected) {
    io.unobserve(mark);
    if (!list) mark.remove();
    return;
  }
  const end = all ? list.items.length : Math.min(list.items.length, list.shown + STEP);
  mark.insertAdjacentHTML('beforebegin', String(html`${list.items.slice(list.shown, end).map((item, j) => list.row(item, list.shown + j))}`));
  list.shown = end;
  list.after?.(mark.parentElement);
  io.unobserve(mark);
  if (end >= list.items.length) {
    lists.delete(mark.dataset.rows);
    const around = mark.parentElement?.parentElement;
    mark.remove();
    // список домальовано — кнопка «Показати ще» під ним, якщо вона вже біля екрана, тепер може спрацювати
    for (const b of around?.querySelectorAll('[data-auto-more]') || []) {
      io.unobserve(b);
      io.observe(b);
    }
  } else {
    io.observe(mark); // позначка й далі біля екрана — спостерігач скаже про це знову
  }
}

/** Домалювати все, що ще чекає, у container — наприклад, щоб перегляд фото гортав усю папку, а не показане. */
export function flushRows(container) {
  for (const mark of container.querySelectorAll('.rows_more')) grow(mark, true);
}

function seen(entries) {
  for (const e of entries) {
    if (!e.isIntersecting) continue;
    const el = e.target;
    if (el.classList.contains('rows_more')) grow(el);
    else if (!el.disabled && !el.closest('[aria-busy="true"]') && el.isConnected && !el.parentElement?.querySelector('.rows_more')) {
      io.unobserve(el);
      el.click();
    }
  }
}

function watch(node) {
  if (node.nodeType !== 1) return;
  const found = node.matches('.rows_more, [data-auto-more]') ? [node] : node.querySelectorAll('.rows_more, [data-auto-more]');
  for (const el of found) io.observe(el);
}

if (io) new MutationObserver((records) => {
  for (const r of records) for (const n of r.addedNodes) watch(n);
}).observe(document.documentElement, { childList: true, subtree: true });
