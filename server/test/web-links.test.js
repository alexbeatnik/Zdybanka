// Посилання в тексті дописів, коментарів і повідомлень (web/js/links.js): де вони закінчуються й що лишається текстом.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { linkParts } from '../../web/js/links.js';

const urls = (text) => linkParts(text).filter((p) => p.url).map((p) => p.url);
/** Шматки разом — той самий текст: нічого не загубилося й не додалося. */
const whole = (text) => linkParts(text).map((p) => p.url ?? p.text).join('');

test('розділові знаки й лапки після адреси — не її частина', () => {
  for (const [text, url] of [
    ['Дивись https://example.com.', 'https://example.com'],
    ['«https://example.com/a»', 'https://example.com/a'],
    ['"https://example.com/a?b=1&c=2"', 'https://example.com/a?b=1&c=2'],
    ["'https://example.com/a'", 'https://example.com/a'],
    ['<https://example.com/a>', 'https://example.com/a'],
    ['(див. https://example.com/a)', 'https://example.com/a'],
    ['HTTPS://EXAMPLE.COM/A!', 'HTTPS://EXAMPLE.COM/A'],
    ['https://example.com/a?!..', 'https://example.com/a'],
  ]) {
    assert.deepEqual(urls(text), [url], text);
    assert.equal(whole(text), text);
  }
});

test('дужка, що належить адресі, лишається в ній', () => {
  const wiki = 'https://uk.wikipedia.org/wiki/Львів_(значення)';
  assert.deepEqual(urls(wiki), [wiki]);
  assert.deepEqual(urls(`(${wiki}).`), [wiki]);
});

test('кілька посилань і звичайний текст', () => {
  const text = 'перше https://a.example/1, друге http://b.example\nі все';
  assert.deepEqual(urls(text), ['https://a.example/1', 'http://b.example']);
  assert.equal(whole(text), text);
  for (const plain of ['', 'просто текст', 'https://', 'http:// a', 'mailhttps://x.example']) {
    assert.deepEqual(urls(plain), [], plain);
    assert.equal(whole(plain), plain);
  }
  assert.deepEqual(linkParts(null), []);
});

test('довгу адресу скорочено лише в підписі', () => {
  const url = `https://example.com/${'довга-адреса/'.repeat(10)}кінець`;
  const [part] = linkParts(url);
  assert.equal(part.url, url);
  assert.equal([...part.label].length, 58);
  assert.ok(part.label.endsWith('…'));
});

test('довгий хвіст зі знаків не гальмує', () => {
  const t0 = performance.now();
  linkParts(`https://example.com/${')'.repeat(200000)}`);
  linkParts('https://example.com/a'.repeat(5000));
  assert.ok(performance.now() - t0 < 1000);
});
