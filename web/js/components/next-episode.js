import { getServer, media, on } from '../api.js';
import { $, fdur, html, toNode, toast } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { go } from '../router.js';
import { tr } from '../i18n.js';

// Передаємо стан лише наступній сторінці, без параметрів автозапуску у посиланні.
let continuation;
export function takeContinuation() {
  const saved = continuation;
  continuation = null;
  if (saved && '#' + saved.path === location.hash && saved.profile === profile()) return saved;
}

const profile = () => JSON.stringify([getServer(), me()?.id]);

/** Перейти до наступного відео: воно заграє саме, з тими ж звуком, швидкістю й кінорежимом. */
export function continueTo(path, video) {
  const box = video.closest('.vp_player');
  continuation = {
    path, profile: profile(), cinema: box.classList.contains('vp_wide') || document.fullscreenElement === box,
    rate: video.playbackRate, volume: video.volume, muted: video.muted,
  };
  video.pause(); // інакше попереднє відео поїде грати у вікно в кутку
  go(path);
}

// Посилання з data-play («Продовжити дивитися») вмикають відео одразу, без зайвого натискання ▶
document.addEventListener('click', (e) => {
  const link = e.target.closest('a[data-play]');
  if (link && !e.ctrlKey && !e.metaKey && !e.shiftKey) continuation = { path: link.hash.slice(1), profile: profile() };
});

/**
 * «Продовжити дивитися»: серія, на якій зупинилися, і кнопка, що вмикає її з того самого місця.
 * position — де зупинилися (0 — серія ще не почата), after — назва досмотреної перед нею, place — де вона лежить.
 */
export function continueBar({ href, thumb, title, position, duration, after, place }) {
  const note = position ? tr`зупинилися на ${fdur(position)} · залишилося ${fdur(duration - position)}` : after ? tr`після «${after}»` : '';
  return html`<a class="watch_on" href="${href}" data-play>
    <span class="watch_on_pic">${icon('video', 22)}${thumb ? html`<img src="${media(thumb)}" alt="" loading="lazy">` : ''}
      ${position ? html`<span class="vc_progress"><i style="width:${Math.min(100, Math.round((position / duration) * 100))}%"></i></span>` : ''}</span>
    <span class="watch_on_text"><b>${title}</b><small>${[place, note].filter(Boolean).join(' · ')}</small></span>
    <span class="btn">${icon('play', 16)}Продовжити дивитися</span>
  </a>`;
}

/** Запустити відео зі станом, який лишило попереднє (takeContinuation). */
export function playContinued(ctx, video, saved) {
  if (document.body.classList.contains('player_playing')) return;
  if (saved.rate) { // з «Продовжити дивитися» попереднього відео немає
    video.volume = saved.volume;
    video.muted = saved.muted;
    video.defaultPlaybackRate = saved.rate; // playbackRate скидається, коли плеєр ставить нову адресу відео
    video.playbackRate = saved.rate;
  }
  video.play().catch((error) => {
    if (ctx.alive() && error.name === 'NotAllowedError') toast(tr('Натисніть ▶, щоб продовжити перегляд'));
  });
}

export function bindNextEpisode(ctx, video, next) {
  const key = 'zd_autonext/' + profile();
  const box = video.closest('.vp_player');
  const toggle = toNode(html`<label class="vp_auto"><input type="checkbox"> Автоматично вмикати наступну серію</label>`);
  $('.vp_next', ctx.el).after(toggle);
  const enabled = $('input', toggle);
  enabled.checked = localStorage.getItem(key) === 'on';
  const card = toNode(html`<div class="vp_countdown" hidden>
    <div>
      <span>Наступна серія через <b>5</b> с</span>
      <strong>${next.title}</strong>
      <div><button type="button" class="vp_continue">${icon('play', 18)} Дивитися</button>
        <button type="button" class="vp_cancel">Скасувати</button></div>
    </div>
  </div>`);
  box.append(card);
  let timer;
  function cancel() {
    clearInterval(timer);
    card.hidden = true;
  }
  function eligible() {
    return ctx.alive() && enabled.checked && video.ended && !video.dataset.watching &&
      !document.body.classList.contains('player_playing');
  }
  function advance() {
    cancel();
    if (eligible()) continueTo('/video/' + next.id, video);
  }
  function countdown() {
    if (!eligible()) return;
    cancel();
    card.hidden = false;
    const end = Date.now() + 5000;
    const count = $('b', card);
    count.textContent = '5';
    timer = setInterval(() => {
      if (!eligible()) return cancel();
      const left = Math.ceil((end - Date.now()) / 1000);
      if (left <= 0) return advance();
      count.textContent = left;
    }, 250);
  }
  enabled.onchange = () => {
    if (!enabled.checked) cancel();
    localStorage.setItem(key, enabled.checked ? 'on' : 'off');
  };
  $('.vp_continue', card).onclick = advance;
  $('.vp_cancel', card).onclick = cancel;
  video.addEventListener('ended', countdown);
  video.addEventListener('play', cancel);
  video.addEventListener('seeking', cancel);
  ctx.onLeave(on('player', ({ playing }) => { if (playing) cancel(); }));
  ctx.onLeave(() => {
    cancel();
    video.removeEventListener('ended', countdown);
    video.removeEventListener('play', cancel);
    video.removeEventListener('seeking', cancel);
  });
}
