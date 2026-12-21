/**
 * Мова відповідей сервера. Тексти в коді — українською, вони ж і ключі словника (locales/en.js); як ними
 * користуватися — у web/js/i18n.js. Мову запиту застосунок надсилає в Accept-Language (рівно «uk» чи «en»), і весь
 * обробник запиту бачить її через tr(). Поза запитом (журнал, фонова робота) — мова сервера: ZDYBANKA_LANG.
 */
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks';
import en from './locales/en.js';

const DICTS = { uk: null, en };
const known = (l) => (Object.hasOwn(DICTS, l || '') ? l : '');
export const defaultLang = known(process.env.ZDYBANKA_LANG) || 'uk';

const current = new AsyncLocalStorage();

/** Middleware: мова цього запиту. Після розбору тіла — бо той губить контекст. */
export const requestLang = (req, res, next) => {
  req.lang = known(req.get('accept-language')) || defaultLang;
  current.run(req.lang, next);
};
/** Виконати fn мовою запиту — там, де контекст губиться (потоки multer). */
export const inLangOf = (req, fn) => current.run(req.lang || defaultLang, fn);
/** next, який поверне обробник у мову запиту. */
export const keepLang = (next) => AsyncResource.bind(next);

/** Мова, якою зараз відповідаємо. */
export const langNow = () => current.getStore() || defaultLang;

const squeeze = (s) => s.replace(/\s+/g, ' ');
function find(text, dict) {
  const core = text.trim();
  const out = dict[squeeze(core)];
  if (out === undefined) return text;
  const from = text.indexOf(core);
  return text.slice(0, from) + out + text.slice(from + core.length);
}

export function tr(text, ...vals) {
  const dict = DICTS[langNow()];
  if (!Array.isArray(text)) return dict ? find(String(text ?? ''), dict) : text;
  if (!dict) return text.reduce((out, s, i) => out + String(vals[i - 1]) + s);
  return find(text.reduce((out, s, i) => `${out}{${i - 1}}${s}`), dict).replace(/\{(\d+)\}/g, (m, i) => (i < vals.length ? String(vals[i]) : m));
}

// назви, які сервер дав сам і зберіг у базі українською: показуємо їх мовою людини
const STORED = {
  'Без назви': () => tr('Без назви'),
  'Невідомий виконавець': () => tr('Невідомий виконавець'),
  'Фотографії з профілю': () => tr('Фотографії з профілю'),
  'Фотографії на стіні': () => tr('Фотографії на стіні'),
};
export const stored = (name) => (Object.hasOwn(STORED, name || '') ? STORED[name]() : name);
