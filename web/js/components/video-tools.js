import { $, html, fdur, showError, toast } from '../ui.js';
import { icon } from '../icons.js';
import { tr } from '../i18n.js';

// Додатковий декодер потрібен лише під час вибору кадру. Він не змінює позицію основного відео.
export function videoTools(ctx, video) {
  const root = $('.video_tools', ctx.el);
  const remote = video.remote?.prompt || video.webkitShowPlaybackTargetPicker;
  root.innerHTML = String(html`<div class="vt_buttons">
    <button type="button" data-frames aria-expanded="false">${icon('image', 16)}Кадри</button>
    <label class="file_btn">Субтитри<input class="file_input" type="file" accept=".srt,.vtt,text/vtt" aria-label="Субтитри з файлу"></label>
    <button type="button" data-clear hidden>Прибрати субтитри</button>
    ${remote ? html`<button type="button" data-tv>${icon('monitor', 16)}На телевізор</button>` : ''}
  </div>
  <div class="vt_preview" hidden>
    <div class="vt_picture"></div>
    <div><output></output><input type="range" step="0.1" min="0" aria-label="Позиція кадру"></div>
    <button class="btn btn_small" type="button" data-jump-to>Перейти</button>
  </div>`);
  const tv = $('[data-tv]', root);
  if (tv) tv.onclick = async () => {
    try {
      if (video.webkitShowPlaybackTargetPicker) video.webkitShowPlaybackTargetPicker();
      else await video.remote.prompt();
    } catch (e) {
      if (e.name !== 'NotAllowedError' && e.name !== 'AbortError') toast(tr('Не вдалося підключити екран. Перевірте доступність телевізора в мережі.'));
    }
  };

  const open = $('[data-frames]', root);
  const preview = $('.vt_preview', root);
  const range = $('input[type=range]', root);
  const output = $('output', root);
  let sample, timer;
  const close = () => {
    clearTimeout(timer);
    if (sample) {
      sample.removeAttribute('src');
      sample.load();
      sample.remove();
      sample = null;
    }
    preview.hidden = true;
    open.setAttribute('aria-expanded', 'false');
  };
  open.onclick = () => {
    if (sample) return close();
    if (!Number.isFinite(video.duration)) return toast(tr('Зачекайте, поки відео завантажиться'));
    sample = document.createElement('video');
    sample.muted = sample.playsInline = true;
    sample.preload = 'metadata';
    sample.src = video.currentSrc || video.src;
    sample.onerror = () => { close(); toast(tr('Попередній перегляд недоступний')); };
    $('.vt_picture', root).appendChild(sample);
    range.max = String(video.duration);
    range.value = String(video.currentTime);
    output.textContent = fdur(range.value) + ' / ' + fdur(video.duration);
    sample.currentTime = Number(range.value);
    preview.hidden = false;
    open.setAttribute('aria-expanded', 'true');
  };
  range.oninput = () => {
    output.textContent = fdur(range.value) + ' / ' + fdur(video.duration);
    clearTimeout(timer);
    timer = setTimeout(() => { if (sample) sample.currentTime = Number(range.value); }, 90);
  };
  $('[data-jump-to]', root).onclick = () => { video.currentTime = Number(range.value); close(); };

  const input = $('input[type=file]', root);
  const clear = $('[data-clear]', root);
  let track;
  const remove = () => {
    if (track) {
      URL.revokeObjectURL(track.src);
      track.remove();
      track = null;
    }
    clear.hidden = true;
  };
  clear.onclick = remove;
  input.onchange = async () => {
    const [file] = input.files;
    if (!file) return;
    input.value = '';
    try {
      if (file.size > 5 * 1024 * 1024) throw Error(tr('Файл субтитрів має бути до 5 МБ'));
      let text = (await file.text()).trim().replace(/\r\n?/g, '\n');
      if (!ctx.alive()) return;
      if (!/^WEBVTT\b/.test(text)) {
        text = 'WEBVTT\n\n' + text.replace(/^(\d{2}:\d{2}:\d{2}),(\d{3})\s+-->\s+(\d{2}:\d{2}:\d{2}),(\d{3})/gm, '$1.$2 --> $3.$4');
      }
      if (!text.includes('-->')) throw Error(tr('Оберіть субтитри SRT або WebVTT у кодуванні UTF-8'));
      remove();
      const item = document.createElement('track');
      track = item;
      item.label = file.name;
      item.kind = 'subtitles';
      item.srclang = 'und';
      item.src = URL.createObjectURL(new Blob([text], { type: 'text/vtt' }));
      item.onload = item.onerror = () => {
        if (track !== item) return;
        if (!item.track.cues?.length) { remove(); toast(tr('Не вдалося прочитати субтитри')); }
        else clear.hidden = false;
      };
      video.appendChild(item);
      item.track.mode = 'showing';
    } catch (e) { showError(e); }
  };
  ctx.onLeave(() => { close(); remove(); });
}
