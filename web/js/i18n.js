/**
 * Мови інтерфейсу. Тексти в коді — українською, вони ж і ключі словника (locales/en.js):
 *   tr('Зберегти')                       — рядок;
 *   tr`Видалити «${name}»?`              — рядок з підстановками, у словнику {0}, {1}…;
 *   html`<b>Друзі</b>`                   — шаблони html (ui.js) перекладаються самі: і текст, і title, aria-label тощо;
 *   pl(n, 'трек', 'треки', 'треків')     — відмінки, у словнику «трек|треки|треків» → «track|tracks».
 * Чи все обгорнуто й перекладено, перевіряє scripts/i18n.mjs (і тест server/test/i18n.test.js).
 */
export const LANGS = [['uk', 'Українська'], ['en', 'English']];
export const lang = globalThis.ZDYBANKA_LANG || 'uk';
/** Для дат: Intl, toLocaleString. */
export const locale = lang === 'uk' ? 'uk-UA' : 'en-GB';
const dict = globalThis.ZDYBANKA_LOCALE || null;

const CYR = /[А-Яа-яІіЇїЄєҐґ]/;
const squeeze = (s) => s.replace(/\s+/g, ' ');

/** Вибрати мову. Сторінка перезавантажується, бо тексти є і в константах модулів. */
export async function setLang(l) {
  localStorage.setItem('zd_lang', l);
  await globalThis.zdybankaDesktop?.setLang?.(l); // меню застосунку для комп’ютера
  location.reload();
}

/** Текст без пробілів по краях, а пробіли — назад: «Готово. » і «Готово.» — той самий запис словника. */
function find(text) {
  if (!dict || !CYR.test(text)) return text;
  const core = text.trim();
  const out = dict[squeeze(core)];
  return out === undefined ? text : text.slice(0, text.indexOf(core)) + out + text.slice(text.indexOf(core) + core.length);
}

const fill = (s, vals) => s.replace(/\{(\d+)\}/g, (m, i) => (i < vals.length ? String(vals[i]) : m));

export function tr(text, ...vals) {
  if (!Array.isArray(text)) return find(String(text ?? ''));
  if (!dict) return text.reduce((out, s, i) => out + String(vals[i - 1]) + s);
  return fill(find(text.reduce((out, s, i) => `${out}{${i - 1}}${s}`)), vals);
}

/** Форми слова для числа мовою інтерфейсу. */
export function forms(one, few, many) {
  const f = dict?.[`${one}|${few}|${many}`];
  return f ? f.split('|') : null;
}

/* ---------- Шаблони html ---------- */

// місце підстановки в шаблоні: такі знаки в текстах не трапляються
const MARK = /\u0001(\d+)\u0002/g;
const TAG = /<!--[\s\S]*?-->|<\/?[a-zA-Z](?:"[^"]*"|'[^']*'|[^'">])*>/g;

/** Перекласти шматок з підстановками; look(ключ) — переклад або undefined. */
function piece(text, look) {
  if (!CYR.test(text)) return text;
  const at = [];
  const core = text.trim();
  const key = squeeze(core.replace(MARK, (_m, i) => `{${at.push(i) - 1}}`));
  const out = look(key);
  if (out === undefined) return text;
  const from = text.indexOf(core);
  return text.slice(0, from) + out.replace(/\{(\d+)\}/g, (m, i) => (at[i] === undefined ? m : `\u0001${at[i]}\u0002`)) + text.slice(from + core.length);
}

/** Розібрати шаблон на текст між тегами й значення атрибутів і перекласти кожне. */
export function translateMarkup(strings, look) {
  const src = strings.reduce((out, s, i) => `${out}\u0001${i - 1}\u0002${s}`);
  let out = '';
  let from = 0;
  for (const m of src.matchAll(TAG)) {
    out += piece(src.slice(from, m.index), look);
    out += m[0].startsWith('<!--') ? m[0] : m[0].replace(/(=")([^"]*)(")/g, (_x, a, v, b) => a + piece(v, look) + b);
    from = m.index + m[0].length;
  }
  return out + piece(src.slice(from), look);
}

const cache = new WeakMap();
/** Частини шаблону й порядок підстановок: { parts, order } — англійською вони можуть стояти інакше. null — без змін. */
export function localize(strings) {
  if (!dict) return null;
  let c = cache.get(strings);
  if (c === undefined) {
    c = null;
    if (strings.some((s) => CYR.test(s))) {
      const bits = translateMarkup(strings, (k) => dict[k]).split(/\u0001(\d+)\u0002/);
      c = { parts: bits.filter((_b, i) => i % 2 === 0), order: bits.filter((_b, i) => i % 2).map(Number) };
    }
    cache.set(strings, c);
  }
  return c;
}
