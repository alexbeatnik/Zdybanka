import { $, html, toNode, fdur, toast } from '../ui.js';
import { icon } from '../icons.js';
import { tr } from '../i18n.js';

const rates = [0.5, 0.75, 1, 1.25, 1.5, 1.75, 2];

function describe(button, name, glyph) {
  if (button.title === name) return;
  button.title = name;
  button.setAttribute('aria-label', name);
  button.innerHTML = String(icon(glyph, 21));
}

// Залишаємо сам video на місці, щоб не перезапускати MediaSource і завантаження.
// next: { label, title, go } — кнопка переходу до наступного відео; немає наступного — немає й кнопки.
export function bindVideoPlayer(ctx, video, { cinema = false, next = null } = {}) {
  const box = video.closest('.vp_player');
  const overlay = toNode(html`<button class="vp_center" type="button" aria-label="Відтворити відео">${icon('play', 30)}</button>`);
  const controls = toNode(html`<div class="vp_controls" role="group" aria-label="Керування відео">
    <input class="vp_seek" type="range" min="0" max="0" step="0.1" value="0" aria-label="Позиція відео">
    <div class="vp_actions">
      <button type="button" class="vp_play"></button>
      ${next ? html`<button type="button" class="vp_skip" title="${next.label} (N) — ${next.title}" aria-label="${next.label}">${icon('next', 21)}</button>` : ''}
      <button type="button" data-jump="-10" title="Назад на 10 секунд (←)" aria-label="Назад на 10 секунд">−10</button>
      <button type="button" data-jump="10" title="Вперед на 10 секунд (→)" aria-label="Вперед на 10 секунд">+10</button>
      <button type="button" class="vp_mute"></button>
      <input class="vp_volume" type="range" min="0" max="100" value="100" aria-label="Гучність відео">
      <span class="vp_clock"></span>
      <select aria-label="Швидкість відео" title="Швидкість відео">${rates.map((n) => html`<option value="${n}">${n}×</option>`)}</select>
      <button type="button" class="vp_pip" title="Картинка в картинці" aria-label="Картинка в картинці">${icon('pip', 21)}</button>
      <button type="button" class="vp_cinema" aria-label="Кінорежим" title="Кінорежим (T)">${icon('cinema', 21)}</button>
      <button type="button" class="vp_full"></button>
    </div>
  </div>`);
  const play = $('.vp_play', controls);
  const mute = $('.vp_mute', controls);
  const volume = $('.vp_volume', controls);
  const seek = $('.vp_seek', controls);
  const clock = $('.vp_clock', controls);
  const speed = $('select', controls);
  const pip = $('.vp_pip', controls);
  const full = $('.vp_full', controls);
  const wide = $('.vp_cinema', controls);
  const listeners = new AbortController();
  const listen = (target, events, fn) => {
    for (const type of events.split(' ')) target.addEventListener(type, fn, { signal: listeners.signal });
  };

  let timer;
  function reveal() {
    clearTimeout(timer);
    box.classList.remove('vp_idle');
    if (document.fullscreenElement === box && !video.paused) {
      timer = setTimeout(() => {
        if (!controls.matches(':hover') && !controls.querySelector(':focus-visible')) box.classList.add('vp_idle');
      }, 2600);
    }
  }
  function setCinema(active) {
    box.classList.toggle('vp_wide', active);
    wide.setAttribute('aria-pressed', String(active));
    wide.title = active ? tr('Вийти з кінорежиму (Esc)') : tr('Кінорежим (T)');
    wide.setAttribute('aria-label', active ? tr('Вийти з кінорежиму') : tr('Кінорежим'));
    box.scrollIntoView({ block: 'start' });
  }
  wide.onclick = () => setCinema(!box.classList.contains('vp_wide'));
  listen(document, 'keydown', (event) => {
    if (event.key !== 'Escape' || !box.classList.contains('vp_wide') || document.fullscreenElement ||
        event.defaultPrevented || document.querySelector('dialog[open], .box_layer, .popover, .side_open')) return;
    setCinema(false);
  });

  function progress() {
    const end = Number.isFinite(video.duration) ? video.duration : 0;
    const time = video.currentTime;
    let loaded = 0;
    for (let i = 0; i < video.buffered.length; i++) {
      if (video.buffered.start(i) <= time) loaded = video.buffered.end(i);
    }
    seek.max = end;
    seek.value = time;
    seek.style.setProperty('--loaded', (end ? 100 * loaded / end : 0) + '%');
    seek.style.setProperty('--played', (end ? 100 * time / end : 0) + '%');
    const text = fdur(time) + ' / ' + (end ? fdur(end) : '–:––');
    if (clock.textContent !== text) {
      clock.textContent = text;
      seek.setAttribute('aria-valuetext', text);
    }
  }
  function update() {
    const silent = video.muted || !video.volume;
    describe(play, video.paused ? tr('Відтворити (K)') : tr('Пауза (K)'), video.paused ? 'play' : 'pause');
    describe(mute, silent ? tr('Увімкнути звук (M)') : tr('Вимкнути звук (M)'), silent ? 'muted' : 'volume');
    const fullscreen = document.fullscreenElement === box;
    wide.hidden = fullscreen;
    describe(full, fullscreen ? tr('Вийти з повного екрана (F)') : tr('На весь екран (F)'), fullscreen ? 'shrink' : 'fullscreen');
    pip.setAttribute('aria-pressed', String(document.pictureInPictureElement === video));
    overlay.hidden = !video.paused || !!video.error;
    speed.value = String(video.playbackRate);
    volume.value = silent ? 0 : Math.round(video.volume * 100);
    reveal();
  }
  function toggle() {
    if (!video.paused) return video.pause();
    video.play().catch((err) => {
      if (err.name !== 'AbortError') toast(tr('Не вдалося відтворити відео'));
    });
  }
  function jump(seconds) {
    if (speed.disabled || !Number.isFinite(video.duration)) return;
    video.currentTime = Math.max(0, Math.min(video.duration, video.currentTime + seconds));
  }
  function toggleMute() {
    if (video.volume) video.muted = !video.muted;
    else {
      video.volume = 0.8;
      video.muted = false;
    }
  }
  async function fullscreen() {
    try {
      if (document.fullscreenElement === box) await document.exitFullscreen();
      else if (document.fullscreenEnabled) await box.requestFullscreen();
      else video.webkitEnterFullscreen();
    } catch { toast(tr('Повний екран недоступний')); }
  }
  full.hidden = !document.fullscreenEnabled && !video.webkitEnterFullscreen;
  pip.hidden = !document.pictureInPictureEnabled || !video.requestPictureInPicture || video.disablePictureInPicture;
  pip.onclick = async () => {
    try {
      if (document.pictureInPictureElement === video) await document.exitPictureInPicture();
      else await video.requestPictureInPicture();
    } catch { toast(tr('Режим «Картинка в картинці» недоступний')); }
  };
  play.onclick = toggle;
  // у спільному перегляді відео обирає ведучий, тож кнопки там немає (.vp_skip у style.css)
  const skip = () => { if (next && !video.dataset.watching) next.go(); };
  if (next) $('.vp_skip', controls).onclick = skip;
  overlay.onclick = () => {
    box.focus({ preventScroll: true });
    toggle();
  };
  mute.onclick = toggleMute;
  full.onclick = () => {
    box.focus({ preventScroll: true });
    fullscreen();
  };
  volume.oninput = () => {
    video.muted = false;
    video.volume = Number(volume.value) / 100;
  };
  seek.oninput = () => { video.currentTime = Number(seek.value); };
  speed.onchange = () => { video.playbackRate = Number(speed.value); };
  for (const button of controls.querySelectorAll('[data-jump]')) button.onclick = () => jump(Number(button.dataset.jump));
  listen(video, 'timeupdate durationchange progress loadedmetadata emptied', progress);
  listen(video, 'play pause ended volumechange ratechange error enterpictureinpicture leavepictureinpicture', update);
  listen(video, 'waiting', () => box.classList.add('vp_waiting'));
  listen(video, 'playing pause canplay error', () => box.classList.remove('vp_waiting'));
  listen(document, 'fullscreenchange', update);
  listen(box, 'pointermove pointerdown focusin focusout', reveal);
  listen(box, 'keydown', (e) => {
    if (e.ctrlKey || e.altKey || e.metaKey || e.target.closest('input,select')) return;
    const key = e.code;
    if (key === 'Space' && e.target.closest('button')) return;
    if (key === 'ArrowLeft' || key === 'ArrowRight') jump(key === 'ArrowLeft' ? -10 : 10);
    else if (key === 'Space' || key === 'KeyK') { if (!e.repeat) toggle(); }
    else if (key === 'KeyN' && next) { if (!e.repeat) skip(); }
    else if (key === 'KeyM') { if (!e.repeat) toggleMute(); }
    else if (key === 'KeyT' && !wide.hidden) { if (!e.repeat) wide.click(); }
    else if (key === 'KeyF' && !full.hidden) { if (!e.repeat) fullscreen(); }
    else return;
    e.preventDefault();
    reveal();
  });
  // Один дотик збоку показує панель, два — перемотують. У центрі — пауза.
  let tap;
  listen(video, 'click', (e) => {
    box.focus({ preventScroll: true });
    if (e.pointerType === 'touch' || e.sourceCapabilities?.firesTouchEvents) {
      const rect = video.getBoundingClientRect();
      const x = (e.clientX - rect.left) / rect.width;
      const step = x < 0.35 ? -10 : x > 0.65 ? 10 : 0;
      if (step) {
        if (tap?.step === step && e.timeStamp - tap.time < 330) {
          jump(step);
          tap = null;
        } else tap = { step, time: e.timeStamp };
        return;
      }
    }
    toggle();
  });

  box.classList.add('vp_enhanced');
  box.tabIndex = 0;
  box.setAttribute('role', 'group');
  box.setAttribute('aria-label', tr('Відеоплеєр'));
  box.append(overlay, controls);
  wide.setAttribute('aria-pressed', 'false');
  if (cinema) setCinema(true);
  update();
  progress();
  video.controls = false;
  ctx.onLeave(() => {
    listeners.abort();
    box.classList.remove('vp_wide');
    clearTimeout(timer);
    // Під час навігації мініплеєр забирає лише сам video.
    video.controls = true;
  });
}
