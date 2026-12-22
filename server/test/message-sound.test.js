import { test } from 'node:test';
import assert from 'node:assert/strict';
import { playMessageSound, selectedTone, tones } from '../../web/js/message-sound.js';

test('звук повідомлень: сумісність перемикача, вибір мелодії та відновлення аудіо', async (t) => {
  const saved = new Map();
  const notes = [];
  const storage = Object.getOwnPropertyDescriptor(globalThis, 'localStorage');
  Object.defineProperty(globalThis, 'localStorage', { configurable: true, value: { getItem: (key) => saved.get(key) } });
  t.after(() => {
    if (storage) Object.defineProperty(globalThis, 'localStorage', storage);
    else delete globalThis.localStorage;
    delete globalThis.window;
  });

  assert.equal(selectedTone().id, 'classic');
  saved.set('zd_message_tone', 'missing');
  assert.equal(selectedTone().id, 'classic');
  assert.equal(await playMessageSound(), false); // немає Web Audio

  let resumes = 0;
  globalThis.window = {
    AudioContext: class {
      state = 'suspended';
      currentTime = 0;
      async resume() { this.state = 'running'; resumes++; }
      createOscillator() {
        return {
          frequency: {}, connect: (node) => node,
          start(time) { notes.push([time, this.frequency.value]); },
          stop(time) { assert.ok(time > notes.at(-1)[0]); },
        };
      }
      createGain() {
        return { connect() {}, gain: { setValueAtTime() {}, exponentialRampToValueAtTime() {} } };
      }
    },
  };
  saved.set('zd_message_tone', 'echo');
  saved.set('zd_sound', 'off');
  assert.equal(await playMessageSound(), false);
  assert.equal(resumes, 0);
  saved.set('zd_sound', 'on');
  assert.equal(await playMessageSound(), true);
  assert.deepEqual(notes, [[0, 659], [.18, 659]]);
  assert.equal(resumes, 1);
  assert.equal(await playMessageSound(), false); // серія сповіщень

  const patterns = new Set();
  for (const tone of tones) {
    notes.length = 0;
    saved.set('zd_message_tone', tone.id);
    assert.equal(await playMessageSound({ preview: true }), true);
    assert.ok(notes.length);
    patterns.add(JSON.stringify(notes));
  }
  assert.equal(patterns.size, tones.length);
});
