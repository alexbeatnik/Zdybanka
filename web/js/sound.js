// Один тракт для обох треків. У звичайному режимі плеєру не потрібен AudioContext.
export const bands = [60, 250, 1000, 4000, 12000];
export const presets = {
  'Рівно': [0, 0, 0, 0, 0],
  'Бас': [5, 3, 0, 0, 1],
  'Голос': [-3, -1, 3, 4, 0],
  'Рок': [4, 2, -2, 3, 4],
  'Акустика': [1, 2, 1, 2, 3],
};
const key = 'zd_sound_v1';
let saved;
try { saved = JSON.parse(localStorage.getItem(key)); } catch {}
export const levels = bands.map((_, i) => Math.max(-12, Math.min(12, Number(saved?.levels?.[i]) || 0)));
export let fade = [1, 2, 3, 5, 8].includes(saved?.fade) ? saved.fade : 0;
export let spectrum = saved?.spectrum !== false;
let context, filters, preamp;
let analyser;
const channels = new Map();

function save() {
  localStorage.setItem(key, JSON.stringify({ levels, fade, spectrum }));
}

function apply() {
  if (!context) return;
  // Запас для підсилених смуг, щоб на виході не обрізати піки.
  preamp.gain.setTargetAtTime(10 ** (-Math.max(0, ...levels) / 20), context.currentTime, 0.018);
  filters.forEach((f, i) => f.gain.setTargetAtTime(levels[i], context.currentTime, 0.018));
}

export function setLevels(values) {
  levels.splice(0, levels.length, ...values);
  apply();
  save();
}

export function setFade(value) {
  fade = value;
  save();
}

export function setSpectrum(value) {
  spectrum = value;
  save();
}

export function connect(element, force = false) {
  if (!context && !force && !fade && !levels.some(Boolean)) return false;
  try {
    if (!context) {
      const Audio = window.AudioContext || window.webkitAudioContext;
      if (!Audio) return false;
      const ctx = new Audio();
      preamp = ctx.createGain();
      filters = bands.map((hz, i) => {
        const f = ctx.createBiquadFilter();
        f.type = i === 0 ? 'lowshelf' : i === bands.length - 1 ? 'highshelf' : 'peaking';
        f.frequency.value = hz;
        f.Q.value = 0.9;
        return f;
      });
      analyser = ctx.createAnalyser();
      analyser.fftSize = 2048;
      analyser.smoothingTimeConstant = 0.72;
      filters.reduce((last, f) => last.connect(f), preamp).connect(analyser).connect(ctx.destination);
      context = ctx;
      apply();
    }
    if (context.state !== 'running') context.resume().catch(() => {});
    if (!channels.has(element)) {
      const gain = context.createGain();
      gain.connect(preamp);
      context.createMediaElementSource(element).connect(gain);
      channels.set(element, gain);
    }
    return true;
  } catch {
    return false;
  }
}

export function gain(element, from, to = from, duration = 0) {
  const param = channels.get(element)?.gain;
  if (!param) return;
  const now = context.currentTime;
  param.cancelScheduledValues(now);
  param.setValueAtTime(from, now);
  if (duration > 0) param.linearRampToValueAtTime(to, now + duration);
}

// Читаємо реальні частоти лише доки панель видима. Шкала логарифмічна.
export function visualize(canvas, playing, meters = []) {
  const ctx = canvas.getContext('2d');
  const bins = new Uint8Array(analyser.frequencyBinCount);
  const reduce = matchMedia('(prefers-reduced-motion: reduce)');
  let frame, last = 0;
  const step = context.sampleRate / analyser.fftSize;
  // Межі між сусідніми смугами посередині логарифмічної шкали.
  const edges = bands.map((hz, i) => Math.max(1, Math.round((i ? Math.sqrt(hz * bands[i - 1]) : 25) / step)));
  edges.push(bins.length);
  const color = ctx.createLinearGradient(0, 0, canvas.width, 0);
  color.addColorStop(0, '#81dbcc');
  color.addColorStop(0.6, '#fbda91');
  color.addColorStop(1, '#ff9061');
  function draw(time) {
    if (!spectrum) {
      for (const meter of meters) meter.style.transform = 'scaleY(0)';
      return;
    }
    if (document.hidden || !canvas.isConnected || !canvas.offsetWidth) return;
    if (playing() && !reduce.matches) frame = requestAnimationFrame(draw);
    if (time - last < 34 && playing()) return;
    last = time;
    analyser.getByteFrequencyData(bins);
    if (meters[0]?.offsetWidth) {
      meters.forEach((meter, i) => {
        let peak = 0;
        for (let j = edges[i]; j < edges[i + 1]; j++) peak = Math.max(peak, bins[j] || 0);
        meter.style.transform = `scaleY(${playing() ? peak / 255 : 0})`;
      });
    }
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.fillStyle = color;
    const count = 56;
    const w = canvas.width / count;
    const bin = (i) => Math.floor(40 * 400 ** (i / count) / step);
    for (let i = 0; i < count; i++) {
      let peak = 0;
      for (let j = bin(i); j < Math.max(bin(i) + 1, bin(i + 1)); j++) peak = Math.max(peak, bins[j] || 0);
      const h = 5 + (playing() ? peak / 255 : 0) * (canvas.height - 5);
      const y = (canvas.height - h) / 2;
      if (ctx.roundRect) {
        ctx.beginPath();
        ctx.roundRect(i * w, y, w * 0.58, h, 4);
        ctx.fill();
      } else ctx.fillRect(i * w, y, w * 0.58, h);
    }
  }
  function refresh() {
    cancelAnimationFrame(frame);
    last = -100;
    draw(performance.now());
  }
  document.addEventListener('visibilitychange', refresh);
  reduce.addEventListener('change', refresh);
  return { refresh, stop() {
    cancelAnimationFrame(frame);
    document.removeEventListener('visibilitychange', refresh);
    reduce.removeEventListener('change', refresh);
  } };
}
