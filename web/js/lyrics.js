import { tr } from './i18n.js';

// LRC — текст із часом на початку кожного рядка. Усередині працюємо в мілісекундах.
export const maxSize = 128 * 1024;
const timestamp = /^\[(\d{1,3}):([0-5]\d)(?:[.:](\d{1,3}))?\]\s*/;
const tag = /^\[[a-z]+:.*\]$/i;

export function stamp(seconds) {
  const ms = Math.round(seconds * 1000);
  const pad = (n) => String(n).padStart(2, '0');
  return `[${pad(Math.floor(ms / 60000))}:${pad(Math.floor(ms / 1000) % 60)}.${String(ms % 1000).padStart(3, '0')}]`;
}

// Перший рядок без часу для послідовної розмітки під час прослуховування.
export function unmarked(source) {
  let start = 0;
  for (const line of source.split('\n')) {
    const text = line.trim();
    if (text && !tag.test(text) && !timestamp.test(text)) return { start, text };
    start += line.length + 1;
  }
  return null;
}

export function parseLyrics(source) {
  if (new TextEncoder().encode(source).length > maxSize) throw new Error(tr('Максимальний розмір тексту — 128 КБ.'));
  const cues = [];
  let offset = 0;
  for (const line of source.split(/\r?\n/)) {
    let text = line.trim();
    if (!text) continue;
    const shift = text.match(/^\[offset:\s*([+-]?\d{1,7})\]$/i);
    if (shift) offset = Number(shift[1]);
    if (tag.test(text)) continue;
    const times = [];
    let m;
    while ((m = timestamp.exec(text))) {
      const millis = Number((m[3] || '').padEnd(3, '0'));
      times.push((Number(m[1]) * 60 + Number(m[2])) * 1000 + millis);
      text = text.slice(m[0].length);
    }
    if (!times.length) throw new Error(tr('Додайте час до кожного рядка, наприклад [00:12.50].'));
    if (times.length > 32 || cues.length + times.length > 2500) throw new Error(tr('Забагато часових міток.'));
    for (const time of times) cues.push({ time, text });
  }
  if (!cues.some((cue) => cue.text)) throw new Error(tr('Додайте текст пісні з часовими мітками.'));
  for (const cue of cues) cue.time = Math.max(0, cue.time - offset);
  return cues.sort((a, b) => a.time - b.time);
}

export function activeLine(cues, seconds) {
  let start = 0, end = cues.length;
  const ms = Math.round(seconds * 1000);
  while (start < end) {
    const mid = Math.floor((start + end) / 2);
    if (cues[mid].time <= ms) start = mid + 1;
    else end = mid;
  }
  return start - 1;
}
