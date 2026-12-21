/**
 * Мова застосунку для комп’ютера: меню, діалоги, сервер на цьому ж комп’ютері — і вікно, якому вона передається в
 * config.js. Тексти в коді — українською, вони ж ключі словника (locales/en.mjs), як і у веб-клієнті (web/js/i18n.js).
 * Вибір людини зберігається в desktop.json; доки його немає — мова системи.
 */
import fs from 'node:fs';
import en from './locales/en.mjs';

const DICTS = { uk: null, en };
const known = (l) => (Object.hasOwn(DICTS, String(l || '')) ? l : '');

export let lang = 'uk';

const read = (file) => {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
};

/** Мова під час запуску. ZDYBANKA_LANG — для тестів; хто вже користувався застосунком, коли була лише українська, — з нею й лишається. */
export function initLang(configFile, system) {
  const saved = read(configFile);
  lang = known(process.env.ZDYBANKA_LANG) || known(saved?.lang) || (saved?.server || /^uk\b/i.test(system || '') ? 'uk' : 'en');
  return lang;
}

/** Людина вибрала мову в налаштуваннях. */
export function setLang(configFile, l) {
  if (!known(l) || l === lang) return false;
  lang = l;
  fs.writeFileSync(configFile, JSON.stringify({ ...read(configFile), lang }, null, 2));
  return true;
}

export function tr(text, ...vals) {
  const tpl = Array.isArray(text);
  const key = tpl ? text.reduce((out, s, i) => `${out}{${i - 1}}${s}`) : String(text);
  const out = DICTS[lang]?.[key] ?? key;
  return tpl ? out.replace(/\{(\d+)\}/g, (m, i) => (i < vals.length ? String(vals[i]) : m)) : out;
}
