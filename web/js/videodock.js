// Відео не зупиняється, коли людина йде на іншу сторінку (з фільму на диску — в «Новини»): плеєр переїжджає
// в маленьке вікно в кутку, поза сторінкою, і грає далі. «Повернутися» відкриває сторінку відео,
// і воно продовжується там з того самого місця. Одночасно грає щось одне: запустили інше — вікно стає на паузу.
// Розпочате відео на сторінці відео теж не губиться, хоч і стоїть на паузі: воно чекає у вікні,
// а пункт меню його розділу («Відео») веде назад до нього.
import { html } from './ui.js';
import { icon } from './icons.js';
import { current, lastMedia } from './player.js';
import { tr } from './i18n.js';

let dock = null; // { box, video, back, key }

/** Те саме відео, хоч посилання й підписане заново: адреса без ?… */
function keyOf(v) {
  if (v.dataset.key) return v.dataset.key; // вбудований плеєр: адреса — blob:, щоразу нова
  try {
    const u = new URL(v.currentSrc || v.src, location.href);
    return u.origin + u.pathname;
  } catch {
    return '';
  }
}

/** Перенести вузол, не зупиняючи відео (moveBefore зберігає стан; без нього — перенос в одному кроці теж не зупиняє). */
function move(parent, node, before = null) {
  if (parent.moveBefore) {
    try {
      parent.moveBefore(node, before);
      return;
    } catch {}
  }
  parent.insertBefore(node, before);
}

export const isDocked = (v) => !!dock && dock.video === v;

/** Адреса сторінки відео, що чекає у вікні в кутку (або null). */
export const dockedPage = () => dock?.back || null;

/**
 * Відео, яке не можна загубити: те, що грає, або розпочате головне відео сторінки, хоч і на паузі.
 * Перейшли з відео на інше відео (наступне в папці) — попереднє на паузі не чекає в кутку.
 */
function keeper(page) {
  const playing = [...page.querySelectorAll('video')].find((x) => !x.paused && !x.ended);
  if (playing) return playing;
  if (/^#\/(video\/|disk\/video)/.test(location.hash)) return null;
  const main = page.querySelector('.vp_player video');
  return main && !main.ended && main.currentTime > 0 ? main : null;
}

/** Сторінку з адресою back от-от замінять іншою: відео, що грає чи стоїть на паузі посередині, — у вікно в кутку. */
export function keepPlaying(page, back) {
  const v = keeper(page);
  if (!v || v.dataset.watching) return;
  closeDock();
  const title = (window.PAGE_TITLE || document.title).replace(/ \| [^|]+$/, '');
  const box = document.createElement('div');
  box.className = 'video_dock';
  box.setAttribute('role', 'region');
  box.setAttribute('aria-label', tr('Відео у вікні в кутку'));
  box.innerHTML = String(html`
    <div class="vd_head">
      <span class="vd_title" title="${title}">${title}</span>
      <button type="button" class="icon_btn vd_back" title="Повернутися до відео" aria-label="Повернутися до відео">${icon('expand', 17)}</button>
      <button type="button" class="icon_btn vd_close" title="Закрити" aria-label="Закрити відео">${icon('x', 18)}</button>
    </div>
    <div class="vd_body"></div>`);
  document.body.append(box);
  move(box.querySelector('.vd_body'), v);
  dock = { box, video: v, back, key: keyOf(v) };
  document.body.classList.add('has_video_dock');
  box.querySelector('.vd_close').onclick = closeDock;
  box.querySelector('.vd_back').onclick = () => {
    if (location.hash === back) adopt();
    else location.hash = back;
  };
}

/** Закрити вікно (відео зупиняється). */
export function closeDock() {
  if (!dock) return;
  const { box, video } = dock;
  dock = null;
  video.pause();
  box.remove();
  document.body.classList.remove('has_video_dock');
}

/**
 * На сторінці з’явилося те саме відео (людина повернулася): продовжити там з того самого місця, вікно закрити.
 * Беремо стан, а не сам вузол: сторінка вже повісила на свій плеєр обробники.
 */
function adopt() {
  if (!dock) return;
  const page = document.getElementById('page_body');
  const v = page && [...page.querySelectorAll('video')].find((x) => keyOf(x) === dock.key);
  if (!v) return;
  const { video } = dock;
  const t = video.currentTime;
  const playing = !video.paused && !video.ended;
  v.muted = video.muted;
  v.volume = video.volume;
  v.playbackRate = video.playbackRate;
  closeDock();
  const go = () => {
    try {
      v.currentTime = t;
    } catch {}
    if (playing) v.play().catch(() => {});
  };
  if (v.readyState >= 1) go();
  else v.addEventListener('loadedmetadata', go, { once: true });
}

// повернулися на сторінку відео — хай воно там і грає
new MutationObserver(() => {
  if (dock) adopt();
}).observe(document.documentElement, { childList: true, subtree: true });

// запустили інше відео чи музику — вікно на паузу
document.addEventListener('play', (e) => {
  if (e.target instanceof HTMLVideoElement) {
    document.querySelector('video[data-last-played]')?.removeAttribute('data-last-played');
    e.target.dataset.lastPlayed = '';
  }
  if (dock && e.target !== dock.video && (e.target instanceof HTMLMediaElement)) dock.video.pause();
}, true);

document.addEventListener('keydown', (e) => {
  if (e.key !== ' ' || e.defaultPrevented || e.isComposing || e.ctrlKey || e.metaKey || e.altKey || e.shiftKey) return;
  const target = e.target;
  if (target.isContentEditable || target.closest('input, textarea, select, button, a, summary, audio, [role="button"], [role="tab"], [role="menuitem"]')) return;
  if (document.querySelector('#modal_root > *, .popover, .side_open')) return;
  if (current() && lastMedia() !== 'video') return; // останньою вмикали музику — пробіл їй (player.js)
  // Нативні елементи керування плеєром самі обробляють пробіл у фокусі.
  if (target instanceof HTMLVideoElement) return;
  const video = document.querySelector('video[data-last-played]') || document.querySelector('.vp_player video') || dock?.video;
  if (!video) return;
  e.preventDefault();
  if (e.repeat) return;
  if (video.paused) video.play().catch(() => {});
  else video.pause();
});
