import { $, $$, html, toNode, fdur } from '../ui.js';
import { on, media } from '../api.js';
import { icon } from '../icons.js';
import { bindLyrics } from './lyrics-panel.js';
import * as sound from '../sound.js';
import { tr } from '../i18n.js';

export function openPlayer({ controls, updateUI, isPlaying, shared, effects, cancelMix, lyrics, queue, showQueue }) {
  const panel = toNode(html`<dialog class="full_player" aria-label="Музичний плеєр">
    <div class="fp_stage">
      <div class="fp_ambience" aria-hidden="true"><img alt="" hidden></div>
      <header>
        <div class="fp_status">${icon('disc', 21)}<span></span></div>
        <div class="fp_modes" role="group" aria-label="Панелі плеєра">
          <button data-panel="effects">${icon('volume', 18)}Звук</button>
          <button data-panel="lyrics" class="fp_words" title="Текст пісні">${icon('lyrics', 18)}Текст</button>
          ${shared ? html`<a href="#/audio?tab=together" aria-label="Спільна черга">${icon('playlist', 18)}Разом</a>`
            : html`<button data-panel="queue">${icon('playlist', 18)}Черга</button>`}
        </div>
        ${document.fullscreenEnabled ? html`<button class="fp_screen"></button>` : ''}
        <button class="fp_close" autofocus aria-label="Згорнути плеєр" title="Згорнути плеєр (Esc)">${icon('x', 24)}</button>
      </header>
      <div class="fp_layout">
        <section class="fp_music" aria-label="Зараз грає">${controls}</section>
        <section class="fp_lyrics" hidden></section>
        ${shared ? '' : html`<section class="fp_queue" hidden>
          <div class="fp_heading"><h2>Далі в черзі</h2><span class="fp_total"></span></div>
          <div class="fp_qmode" role="status"></div>
          <input type="search" aria-label="Пошук у черзі" placeholder="Назва або виконавець" hidden>
          <div class="fp_tracks"></div>
        </section>`}
        ${effects ? html`<section class="fp_sound fp_effects">
          <div class="fp_heading"><h2>Еквалайзер</h2>
            <button class="fp_spectrum" aria-label="Показувати спектр" title="Показувати спектр">${icon('volume', 18)} Спектр</button>
          </div>

          <div class="fp_presets">${Object.keys(sound.presets).map((name) => html`<button data-preset="${name}">${name}</button>`)}</div>
          <div class="fp_bands">${sound.bands.map((hz) => html`<label>
            <output></output>
            <span class="fp_slider"><i aria-hidden="true"></i>
              <input type="range" aria-label="${hz} Гц" min="-12" max="12" step="1">
            </span>
            <span>${hz < 1000 ? hz + tr(' Гц') : hz / 1000 + tr(' кГц')}</span>
          </label>`)}</div>
          <label class="fp_fade">Плавний перехід
            <select ${shared ? 'disabled' : ''}>${[0, 1, 2, 3, 5, 8].map((n) => html`<option value="${n}">${n ? n + tr(' с') : tr('Вимкнено')}</option>`)}</select>
          </label>
          ${shared ? html`<small>Доступно в особистій черзі</small>` : ''}
        </section>` : html`<p class="fp_effects">Цей браузер не підтримує звукові ефекти.</p>`}
      </div>
    </div>
  </dialog>`);
  document.body.append(panel);
  if (effects) $('.pl_bar', panel).before(toNode(html`<canvas class="fp_wave" width="940" height="116" aria-hidden="true"></canvas>`));
  updateUI();
  panel.showModal();
  const stage = $('.fp_stage', panel);
  const screen = $('.fp_screen', panel);
  const close = () => {
    if (document.fullscreenElement === stage) document.exitFullscreen().catch(() => {});
    panel.close();
  };
  if (screen) {
    stage.onfullscreenchange = () => {
      const active = document.fullscreenElement === stage;
      screen.title = active ? tr('Вийти з повного екрана') : tr('На весь екран');
      screen.setAttribute('aria-label', screen.title);
      screen.innerHTML = String(icon(active ? 'shrink' : 'fullscreen', 21));
    };
    stage.onfullscreenchange();
    screen.onclick = async () => {
      try {
        if (document.fullscreenElement === stage) await document.exitFullscreen();
        else await stage.requestFullscreen();
      } catch { screen.hidden = true; }
    };
  }
  $('.fp_close', panel).onclick = close;
  panel.addEventListener('click', (e) => { if (e.target.closest('a[href]')) close(); });
  let visual;
  const words = bindLyrics(panel, lyrics);
  const upcoming = shared ? null : bindQueue(panel, queue);
  const backdrop = $('.fp_ambience img', panel);
  backdrop.onerror = () => { backdrop.hidden = true; };
  let cover;
  function refresh(queueChanged = true) {
    const track = lyrics.current();
    if (!track) return;
    if (cover !== track.cover) {
      cover = track.cover;
      backdrop.hidden = !cover;
      if (cover) backdrop.src = media(cover);
      else backdrop.removeAttribute('src');
    }
    $('.fp_status span', panel).textContent = shared ? tr('Слухаємо разом') : isPlaying() ? tr('Зараз грає') : tr('На паузі');
    upcoming?.update(queueChanged);
    visual?.refresh();
  }
  let mode;
  const buttons = $$('[data-panel]', panel);
  function select(next) {
    mode = next;
    stage.dataset.mode = mode;
    for (const b of buttons) {
      const active = b.dataset.panel === mode;
      b.setAttribute('aria-pressed', String(active));
      $('.fp_' + b.dataset.panel, panel).hidden = !active;
    }
    if (mode === 'lyrics') words.show();
    if (mode === 'queue') upcoming.update(true);
    visual?.refresh();
    panel.scrollTop = stage.scrollTop = 0;
  }
  for (const b of buttons) b.onclick = () => select(mode === b.dataset.panel ? '' : b.dataset.panel);
  select(showQueue ? 'queue' : matchMedia('(max-width: 760px)').matches || !effects ? '' : 'effects');
  refresh();
  const offRoute = on('route', close);
  const offPlayer = on('player', ({ track, shared: inSession, queueChanged }) => {
    if (!track || inSession !== shared) close();
    else refresh(queueChanged);
  });
  panel.onclose = () => {
    offRoute();
    offPlayer();
    words.stop();
    visual?.stop();
    panel.remove();
  };
  if (!effects) return;
  const sliders = $$('.fp_bands input', panel);
  const presets = $$('[data-preset]', panel);
  function renderLevels() {
    sliders.forEach((input, i) => {
      const db = sound.levels[i];
      input.value = db;
      input.style.setProperty('--level', ((db + 12) / 24 * 100) + '%');
      const text = (db > 0 ? '+' : '') + db + tr(' дБ');
      input.closest('label').querySelector('output').value = text;
      input.setAttribute('aria-valuetext', text);
    });
    for (const b of presets) {
      const active = sound.presets[b.dataset.preset].every((v, i) => v === sound.levels[i]);
      b.setAttribute('aria-pressed', String(active));
    }
  }
  for (const b of presets) b.onclick = () => {
    sound.setLevels(sound.presets[b.dataset.preset]);
    renderLevels();
  };
  for (const input of sliders) input.oninput = () => {
    sound.setLevels(sliders.map((s) => Number(s.value)));
    renderLevels();
  };
  renderLevels();
  const fade = $('.fp_fade select', panel);
  fade.value = shared ? 0 : sound.fade;
  fade.onchange = () => {
    cancelMix();
    sound.setFade(Number(fade.value));
  };
  const canvas = $('.fp_wave', panel);
  const toggle = $('.fp_spectrum', panel);
  visual = sound.visualize(canvas, isPlaying, $$('.fp_slider i', panel));
  function renderSpectrum() {
    canvas.hidden = !sound.spectrum;
    toggle.setAttribute('aria-pressed', String(sound.spectrum));
    visual.refresh();
  }
  toggle.onclick = () => {
    sound.setSpectrum(!sound.spectrum);
    renderSpectrum();
  };
  renderSpectrum();
}

// Індекси з основної черги зберігаємо і в результатах пошуку, зокрема для повторів.
function bindQueue(panel, queue) {
  const root = $('.fp_queue', panel);
  const tracks = $('.fp_tracks', root);
  const search = $('input', root);
  let limit = 30;
  let previous, playMode;
  function render() {
    const { list, index, shuffle, repeat } = queue();
    const filter = search.value.trim().toLowerCase();
    const remaining = list.length - index - 1;
    search.hidden = !filter && remaining < 7 && document.activeElement !== search;
    const rows = [];
    let count = 0;
    for (let i = index + 1; i < list.length; i++) {
      const t = list[i];
      if (filter && !`${t.title} ${t.artist}`.toLowerCase().includes(filter)) continue;
      if (++count > limit) continue;
      rows.push(html`<div class="queue_row" data-index="${i}">
        <button class="queue_track" data-act="queue-play" title="Відтворити · ${t.title}">
          <span class="fp_thumb">${t.cover ? html`<img src="${media(t.cover)}" loading="lazy" alt="">` : icon('music', 18)}${icon('play', 17, 'fp_start')}</span>
          <span class="fp_qname">${t.title}<small>${t.artist}</small></span>
          <time>${t.duration ? fdur(t.duration) : ''}</time>
        </button>
        ${i > index + 1 || shuffle || repeat
          ? html`<button data-act="queue-first" aria-label="Грати наступним · ${t.title}" title="Грати наступним">${icon('next', 17)}</button>`
          : html`<span class="fp_first" title="Наступний трек">${icon('check', 16)}</span>`}
        <button data-act="queue-remove" aria-label="Прибрати з черги · ${t.title}" title="Прибрати з черги">${icon('x', 17)}</button>
      </div>`);
    }
    $('.fp_total', root).textContent = filter ? tr`${count} з ${remaining}` : remaining;
    const focused = document.activeElement;
    const id = tracks.contains(focused) && focused.closest('.queue_row')?.dataset.index;
    const scroll = previous !== list[index] ? 0 : tracks.scrollTop;
    previous = list[index];
    tracks.innerHTML = String(html`${rows.length ? rows : html`<div class="fp_empty">${icon('playlist', 34)}
      <strong>${filter ? tr('Збігів немає') : tr('Це останній трек')}</strong>
      ${filter ? '' : html`<a href="#/audio">Вибрати музику</a>`}</div>`}
      ${count > limit ? html`<button class="fp_more">Показати ще · ${count - limit}</button>` : ''}`);
    tracks.scrollTop = scroll;
    if (id && !focused.isConnected) {
      const next = $(`[data-index="${id}"] [data-act="${focused.dataset.act}"]`, tracks);
      (next || $('.queue_track, a', tracks) || search).focus({ preventScroll: true });
    }
  }
  search.oninput = () => { limit = 30; tracks.scrollTop = 0; render(); };
  tracks.onclick = (e) => {
    if (!e.target.closest('.fp_more')) return;
    limit += 30;
    render();
    $$('.queue_track', tracks)[limit - 30]?.focus();
  };
  return { update(changed) {
    if (root.hidden) return;
    const { shuffle, repeat } = queue();
    $('.fp_qmode', root).textContent = repeat ? tr('Увімкнено повтор треку') : shuffle ? tr('Увімкнено перемішування') : '';
    const mode = shuffle || repeat;
    if (changed || playMode !== mode) render();
    playMode = mode;
  } };
}
