import test from 'node:test';
import assert from 'node:assert/strict';
import { activeLine, maxSize, parseLyrics, stamp, unmarked } from '../../web/js/lyrics.js';

test('LRC — повтори, різна точність міток, метадані й зсув', () => {
  const cues = parseLyrics('\uFEFF[ar:Гурт]\r\n[00:02.5][01:03.45]Приспів\r\n[00:01.125]Початок\n[offset:+125]');
  assert.deepEqual(cues, [
    { time: 1000, text: 'Початок' },
    { time: 2375, text: 'Приспів' },
    { time: 63325, text: 'Приспів' },
  ]);
  assert.equal(parseLyrics('[00:01:25]А\n[offset:-250]')[0].time, 1500);
});

test('Підсвічування до першого рядка, на межі, у програші та після перемотування', () => {
  const cues = parseLyrics('[00:01]А\n[00:02]\n[00:03]Б');
  assert.equal(activeLine(cues, 0.5), -1);
  assert.equal(activeLine(cues, 2), 1);
  assert.equal(activeLine(cues, 15), 2);
  assert.equal(activeLine(cues, 0.999999), 0);
  assert.equal(activeLine([], 1), -1);
});

test('Послідовна розмітка пропускає порожні рядки і готові мітки', () => {
  const rows = '[ti:Назва]\n\n[00:00.00]Перший\n';
  const source = rows + 'Другий';
  const next = unmarked(source);
  assert.deepEqual(next, { start: rows.length, text: 'Другий' });
  const marked = rows + stamp(59.9998) + ' ' + next.text;
  assert.equal(unmarked(marked), null);
  assert.deepEqual(parseLyrics(marked)[1], { time: 60000, text: 'Другий' });
});

test('Некоректні або надмірні дані не можна зберегти', () => {
  for (const value of ['[00:60]Збій', '[ar:Автор]', '[00:01]', 'Без часу', '[00:02]А\nБ',
    '[00:00]'.repeat(33) + 'А', '[00:00]' + 'Я'.repeat(maxSize)]) {
    assert.throws(() => parseLyrics(value));
  }
});
