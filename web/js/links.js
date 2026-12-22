// Посилання в тексті людини: де вони починаються й закінчуються. Без сторінки — щоб перевіряти тестами
// (server/test/web-links.test.js); саму розмітку робить fmt (ui.js).
// Шукаємо в тексті, як його написали, а екрануємо вже готові шматки: у заекранованому лапка після адреси —
// це «&quot;», і частина її ставала б адресою.
const LINK = /\bhttps?:\/\/[^\s<>"]+/gi;
const AFTER = '.,;:!?…\'’»”*';
const PAIR = { ')': '(', ']': '[' };
const MAX_LABEL = 60;

/** Де закінчується сама адреса: без розділових знаків після неї й без дужки, яку відкрили ще до неї. */
function linkEnd(url) {
  const count = (ch) => url.split(ch).length - 1;
  const extra = { ')': count(')') - count('('), ']': count(']') - count('[') };
  let end = url.length;
  for (; end; end--) {
    const ch = url[end - 1];
    if (AFTER.includes(ch)) continue;
    if (!PAIR[ch] || extra[ch] <= 0) break; // дужка з самої адреси: …/wiki/Львів_(значення)
    extra[ch]--;
  }
  return end;
}

/** Текст → шматки по порядку: { text } — звичайний, { url, label } — посилання (довге в підписі скорочене). */
export function linkParts(text) {
  const src = String(text ?? '');
  const parts = [];
  let from = 0;
  for (const m of src.matchAll(LINK)) {
    const url = m[0].slice(0, linkEnd(m[0]));
    if (!/^https?:\/\/[^/]/i.test(url)) continue;
    if (m.index > from) parts.push({ text: src.slice(from, m.index) });
    const chars = [...url];
    parts.push({ url, label: chars.length > MAX_LABEL ? `${chars.slice(0, MAX_LABEL - 3).join('')}…` : url });
    from = m.index + url.length;
  }
  if (from < src.length) parts.push({ text: src.slice(from) });
  return parts;
}
