import { tr } from './i18n.js';

// Початок у секундах, частота у Гц, тривалість згасання, гучність.
export const tones = [
  { id: 'classic', name: tr('Класичний'), notes: [[0, 784, .22, .13], [.10, 1047, .22, .13]] },
  { id: 'drop', name: tr('Крапля'), notes: [[0, 523, .14, .16], [.045, 880, .25, .10]] },
  { id: 'bell', name: tr('Дзвіночок'), notes: [[0, 988, .65, .10], [0, 1976, .32, .025], [0, 2963, .16, .01]] },
  { id: 'echo', name: tr('Луна'), notes: [[0, 659, .24, .14], [.18, 659, .30, .055]] },
  { id: 'cascade', name: tr('Перелив'), notes: [[0, 880, .28, .09], [.09, 659, .28, .11], [.18, 440, .38, .14]] },
];

export const soundEnabled = () => localStorage.getItem('zd_sound') !== 'off';
export function selectedTone() {
  const id = localStorage.getItem('zd_message_tone');
  return tones.find((tone) => tone.id === id) || tones[0];
}

let context;
async function audioContext() {
  if (!context || context.state === 'closed') {
    const Audio = window.AudioContext || window.webkitAudioContext;
    context = new Audio();
  }
  if (context.state !== 'running') await context.resume();
  return context;
}

// Браузер може дозволити запуск звуку лише під час взаємодії зі сторінкою.
export function enableMessageAudio() {
  if (context?.state !== 'running' && soundEnabled()) audioContext().catch(() => {});
}

let lastPlay = -Infinity;
export async function playMessageSound({ preview = false } = {}) {
  try {
    if (!soundEnabled()) return false;
    const start = performance.now();
    const ctx = await audioContext();
    // Не відтворювати накопичені сигнали після розблокування звуку або відновлення зв’язку.
    if (!soundEnabled() || (!preview && (performance.now() - start > 1000 || start - lastPlay < 400))) return false;
    lastPlay = start;
    const t = ctx.currentTime;
    for (const [offset, hz, duration, volume] of selectedTone().notes) {
      const at = t + offset;
      const oscillator = ctx.createOscillator();
      const gain = ctx.createGain();
      oscillator.frequency.value = hz;
      gain.gain.setValueAtTime(.0001, at);
      gain.gain.exponentialRampToValueAtTime(volume, at + .02);
      gain.gain.exponentialRampToValueAtTime(.0001, at + duration);
      oscillator.connect(gain).connect(ctx.destination);
      oscillator.start(at);
      oscillator.stop(at + duration + .04);
    }
    return true;
  } catch {
    return false;
  }
}
