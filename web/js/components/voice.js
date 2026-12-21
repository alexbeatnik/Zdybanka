import { $, html, fdur, modal, showError } from '../ui.js';
import { on } from '../api.js';
import { desktop } from '../desktop.js';
import { icon } from '../icons.js';
import { tr } from '../i18n.js';

const formats = { 'audio/webm': 'weba', 'audio/mp4': 'm4a', 'audio/ogg': 'ogg' };
const limit = 300;

// Індикатор не є умовою запису. Деякі WebView дозволяють MediaRecorder без AudioContext.
function meter(stream, bars) {
  let context;
  try {
    context = new AudioContext();
    const analyser = context.createAnalyser();
    analyser.fftSize = 1024;
    context.createMediaStreamSource(stream).connect(analyser);
    const samples = new Float32Array(analyser.fftSize);
    const history = new Float32Array(bars.children.length);
    return {
      tick() {
        analyser.getFloatTimeDomainData(samples);
        let sum = 0;
        for (const v of samples) sum += v * v;
        history.copyWithin(0, 1);
        history[history.length - 1] = Math.min(1, Math.sqrt(sum / samples.length) * 6);
        history.forEach((v, i) => { bars.children[i].style.height = (5 + v * 95) + '%'; });
      },
      close: () => context.close().catch(() => {}),
    };
  } catch {
    context?.close().catch(() => {});
    bars.hidden = true;
  }
}

// Мікрофон відкривається лише за явною дією. Закриття вікна та вихід із чату скасовують запис.
export async function recordVoice(form, attach, onClose) {
  if (desktop?.voice) {
    const cancel = () => desktop.voice.cancel();
    const off = on('route', cancel);
    window.addEventListener('pagehide', cancel);
    try {
      const result = await desktop.voice.start(document.documentElement.dataset.theme === 'dark');
      if (!result || !form.isConnected || form.closest('[inert]')) return;
      if (result.error) throw Error(result.error);
      const { bytes, type, duration } = result;
      const file = new File([bytes], 'voice.' + formats[type], { type });
      return attach({ kind: 'audio', file, name: tr('Голосове повідомлення'), duration });
    } finally {
      off();
      window.removeEventListener('pagehide', cancel);
    }
  }
  if (!navigator.mediaDevices?.getUserMedia || !window.MediaRecorder) {
    throw Error(tr('Запис недоступний. Відкрийте сайт через HTTPS або localhost чи прикріпіть готовий аудіофайл.'));
  }
  const type = Object.keys(formats).find((t) => MediaRecorder.isTypeSupported(t));
  if (!type) throw Error(tr('Цей браузер не підтримує запис у потрібному форматі'));
  let stream, recorder, timer, preview, file, duration, level;
  let notifyClose = true;
  const dialog = modal({
    title: tr('Голосове повідомлення'),
    body: html`<div class="voice_record">
      <div class="voice_status" role="status">Очікуємо доступу до мікрофона…</div>
      <div class="voice_clock"><strong>0:00</strong> / 5:00</div>
      <div class="voice_levels" aria-hidden="true">${Array.from({ length: 48 }, () => html`<i></i>`)}</div>
      <div class="voice_actions" hidden>
        <button class="btn btn_gray voice_pause" type="button">${icon('pause', 16)}Пауза</button>
        <button class="btn voice_stop" type="button"><i></i>Зупинити запис</button>
      </div>
    </div>`,
    buttons: [
      { text: tr('Скасувати') },
      { text: tr('Прикріпити'), disabled: true, primary: true, onClick: () => {
        if (form.isConnected) return attach({ kind: 'audio', file, name: tr('Голосове повідомлення'), duration });
      } },
    ],
    onClose() {
      offRoute();
      if (recorder && recorder.state !== 'inactive') recorder.stop();
      release();
      if (preview) {
        $('audio', box)?.pause();
        URL.revokeObjectURL(preview);
      }
      window.removeEventListener('pagehide', dialog.close);
      if (notifyClose) onClose?.();
    },
  });
  const offRoute = on('route', dialog.close);
  window.addEventListener('pagehide', dialog.close);
  const box = $('.voice_record', dialog.body);
  const status = $('.voice_status', box);
  const time = $('strong', box);
  const controls = $('.voice_actions', box);
  const pause = $('.voice_pause', box);
  let elapsed = 0, start;
  const seconds = () => (elapsed + (start == null ? 0 : performance.now() - start)) / 1000;
  function release() {
    clearInterval(timer);
    level?.close();
    level = null;
    stream?.getTracks().forEach((track) => track.stop());
  }
  function stop() {
    duration = Math.max(1, Math.min(limit, Math.round(seconds())));
    controls.hidden = true;
    if (recorder.state !== 'inactive') recorder.stop();
    release();
  }
  try {
    stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    if (!box.isConnected || !form.isConnected) return release();
    recorder = new MediaRecorder(stream, { mimeType: type });
    const chunks = [];
    recorder.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    recorder.onerror = () => {
      if (!box.isConnected) return;
      if (onClose) onClose(tr('Запис перервано'));
      else showError(Error(tr('Запис перервано')));
      notifyClose = false;
      dialog.close();
    };
    recorder.onstop = () => {
      release();
      if (!box.isConnected) return;
      if (!chunks.length) {
        box.textContent = tr('Запис порожній. Спробуйте ще раз.');
        return;
      }
      duration ??= Math.max(1, Math.min(limit, Math.round(seconds())));
      file = new File(chunks, 'voice.' + formats[type], { type });
      preview = URL.createObjectURL(file);
      box.dataset.state = 'review';
      box.innerHTML = String(html`<div class="voice_status">Запис готовий · ${fdur(duration)}</div>
        <audio controls src="${preview}" aria-label="Прослухати запис"></audio>
        <button type="button" class="btn btn_gray">${icon('refresh', 16)}Записати ще раз</button>`);
      $('button', box).onclick = () => {
        notifyClose = false;
        dialog.close();
        recordVoice(form, attach, onClose).catch((e) => onClose ? onClose(e.message) : showError(e));
      };
      dialog.buttons[1].disabled = false;
    };
    recorder.start();
    start = performance.now();
    level = meter(stream, $('.voice_levels', box));
    controls.hidden = false;
    box.dataset.state = 'recording';
    status.textContent = tr('Триває запис');
    $('.voice_stop', box).onclick = stop;
    pause.onclick = () => {
      const recording = recorder.state === 'recording';
      if (recording) {
        recorder.pause();
        elapsed += performance.now() - start;
        start = null;
      } else {
        recorder.resume();
        start = performance.now();
      }
      for (const track of stream.getAudioTracks()) track.enabled = !recording;
      status.textContent = recording ? tr('Запис призупинено') : tr('Триває запис');
      box.dataset.state = recording ? 'paused' : 'recording';
      pause.innerHTML = String(recording ? html`${icon('mic', 16)}Продовжити` : html`${icon('pause', 16)}Пауза`);
    };
    timer = setInterval(() => {
      if (recorder.state !== 'recording') return;
      const s = seconds();
      if (s >= limit) return stop();
      time.textContent = fdur(Math.floor(s));
      level?.tick();
    }, 100);
  } catch (e) {
    if (!box.isConnected) return;
    notifyClose = false;
    dialog.close();
    if (!stream) throw Error(tr('Немає доступу до мікрофона. Перевірте дозвіл на запис звуку.'));
    throw e;
  }
}
