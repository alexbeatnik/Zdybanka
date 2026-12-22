// Глобальний аудіоплеєр: грає, поки ви ходите сайтом (сторінки не перезавантажуються).
import { reload } from './router.js';
import { media, del, emit, post, put, api, getToken } from './api.js';
import { html, $$, action, fdur, fdate, showError, toast, popover } from './ui.js';
import { collectionActions } from './components/music-library.js';
import { icon } from './icons.js';
import { playUrl, trackButton, offlineOn } from './offline.js';
import * as sound from './sound.js';
import { openPlayer } from './components/full-player.js';
import { locale, tr } from './i18n.js';

let audio = new Audio();
let spare = document.createElement('audio');
const decks = [audio, spare];
for (const deck of decks) deck.crossOrigin = 'anonymous';

function onTrack(event, fn) {
  for (const deck of decks) deck.addEventListener(event, () => {
    if (deck === audio) fn();
  });
}

// Одне прослуховування на запуск треку. Паузи, перемотування й буферизація не змінюють історію.
let recorded = false;
onTrack('loadstart', () => { recorded = false; checkpoint = null; });
onTrack('playing', recordPlaying);
function recordPlaying() {
  const t = current();
  if (recorded || window.FT_OFFLINE || !Number.isSafeInteger(t?.id) || t.id <= 0 || t.offline_id) return;
  recorded = true;
  put('/audio/' + t.id + '/played', {}).then(() => emit('audio_played')).catch(() => {});
}
// Кожен запуск отримує власний номер. Вкладка, яку випередив інший
// пристрій, не затирає його позицію відкладеними подіями pause/seeked.
let checkpoint;
function beginPlayback() {
  const track = current();
  if (shared || window.FT_OFFLINE || !Number.isSafeInteger(track?.id) || track.id <= 0 ||
      (track.offline_id && !track.ver)) return;
  if (checkpoint?.track === track) return;
  checkpoint = {
    track, playback: Array.from(crypto.getRandomValues(new Uint32Array(4))).join('-'),
    seq: 0, last: 0, position: -1,
  };
  savePosition();
}
function queueSnapshot() {
  const { list, index, shuffle, repeat } = state;
  const eligible = (t) => Number.isSafeInteger(t.id) && t.id > 0 && (!t.offline_id || t.ver);
  const ids = list.filter(eligible).map((t) => t.id);
  if (ids.length > 20000) return;
  return { ids, index: list.slice(0, index).filter(eligible).length, shuffle, repeat };
}

export function savePosition(queueChanged = false) {
  const cp = checkpoint;
  if (!cp || cp.stale || shared || current() !== cp.track || !Number.isFinite(audio.duration) || !audio.duration) return;
  const position = audio.ended ? audio.duration : Math.min(audio.duration, audio.currentTime);
  if (!queueChanged && cp.position === position) return cp.pending;
  cp.position = position;
  cp.last = Date.now();
  const body = { id: cp.track.id, playback: cp.playback, seq: cp.seq++, position, duration: audio.duration };
  if (queueChanged || !body.seq || cp.retry) body.queue = queueSnapshot();
  cp.retry = false;
  cp.pending = api('/audio/resume', { method: 'PUT', body, keepalive: !body.queue || body.queue.ids.length < 3500 }).catch((e) => {
    if (e.status === 409) cp.stale = true;
    else if (cp.seq === body.seq + 1) {
      cp.retry = true;
      cp.position = -1;
      if (!body.seq) cp.seq = 0;
    }
  });
  return cp.pending;
}
// Випуск подкасту: де людина зупинилася, пам’ятає сервер (server/src/podcasts.js). heard — випуск, що зараз звучить, і коли
// його позицію записали востаннє; поки новий файл відкривається, він порожній — інакше записали б позицію не того випуску.
let heard = null;
function saveHeard(done = false) {
  if (!heard) return;
  const session = heard;
  const { track } = session;
  const position = audio.currentTime;
  if (session.position === position && session.done === done) return session.pending;
  Object.assign(session, { position, done, at: Date.now() });
  if (done) track.resume_at = 0; // повтор може початися раніше, ніж прийде відповідь
  const duration = Number.isFinite(audio.duration) ? audio.duration : track.duration || 0;
  const token = getToken();
  const pending = api(`/podcasts/episodes/${track.episode}/progress`, { method: 'PUT', body: { position, duration, ...(done && { done }) }, keepalive: true }).then((r) => {
    if (session.pending !== pending || token !== getToken()) return;
    Object.assign(track, { resume_at: r.position, done: r.done });
    emit('episode_progress', { id: track.episode, resume_at: r.position, done: r.done });
  }).catch(() => {
    if (session.pending === pending) session.position = undefined;
  });
  session.pending = pending;
  return pending;
}
function leaveEpisode() {
  saveHeard();
  heard = null;
}

export function saveAll() {
  return heard ? saveHeard(audio.ended) : savePosition();
}
window.addEventListener('pagehide', saveAll);
document.addEventListener('visibilitychange', () => { if (document.hidden) saveAll(); });

const state = { list: [], index: -1, shuffle: false, repeat: false };
audio.volume = Number(localStorage.getItem('zd_volume') ?? 0.8);

const lists = new Map();
let seq = 0;

// Спільний сеанс тимчасово використовує цей самий Audio та всі панелі керування.
let shared = null;
let solo = null;
let entry = null;
const sharedHref = '#/audio?tab=together';
const sharedHint = () => toast(tr('Щоб слухати окремо, спочатку вийдіть із сеансу у вкладці «Разом».'));

export function attachSession(controller) {
  savePosition();
  leaveEpisode();
  checkpoint = null;
  cancelMix();
  if (!shared) {
    solo = { ...state, time: audio.currentTime };
    clearTimeout(sleepTimer);
    sleepAt = 0;
    audio.pause();
    audio.removeAttribute('src');
    Object.assign(state, { list: [], index: -1, shuffle: false, repeat: false });
  }
  shared = controller;
  entry = null;
  changed();
}

export function detachSession() {
  if (!shared) return;
  shared = null;
  entry = null;
  audio.pause();
  audio.removeAttribute('src');
  const { time, ...saved } = solo;
  solo = null;
  Object.assign(state, saved);
  if (current()) {
    audio.src = media(playUrl(current()));
    audio.currentTime = time;
    updateMediaSession(current());
  }
  changed();
}

export function syncSession(item, playing, position) {
  if (!shared) return;
  const key = item?.key || null;
  const switched = key !== entry;
  if (switched) {
    entry = key;
    audio.pause();
    state.list = item ? [item.audio] : [];
    state.index = item ? 0 : -1;
    if (item) {
      audio.src = media(item.audio.url);
      updateMediaSession(item.audio);
    } else audio.removeAttribute('src');
    changed();
  }
  if (!item) return;
  if (switched || Math.abs(audio.currentTime - position) > (playing ? 0.35 : 0.05)) audio.currentTime = position;
  if (playing && audio.paused) sound.connect(audio);
  if (!playing) audio.pause();
  else if (audio.paused && !audio.ended) audio.play().catch((e) => {
    if (e.name === 'NotAllowedError' && entry === key) shared?.blocked();
  });
}

/** Зареєструвати список треків для рядків на сторінці; повертає ключ для data-pl. */
export function registerList(tracks, ctx) {
  const key = `pl${++seq}`;
  lists.set(key, tracks);
  ctx?.onLeave(() => lists.delete(key));
  if (lists.size > 300) lists.delete(lists.keys().next().value);
  return key;
}
export const listOf = (key) => lists.get(key) || [];

// Довгий список з сервера приходить сторінками, коли людина гортає. Увімкнули пісню з нього — черга спершу з уже
// завантажених, а решту список довантажує у фоні (рядки при цьому не малюються) і вона стає в кінець черги.
const listRest = new WeakMap();
export function setListRest(tracks, load) {
  listRest.set(tracks, load);
}
function fillQueue(tracks) {
  const load = listRest.get(tracks);
  if (!load) return;
  const queue = state.list;
  load().then(() => {
    if (state.list !== queue || shared) return; // черга вже інша
    const have = new Set(queue);
    const before = queue.length;
    for (const t of tracks) if (!have.has(t) && t.status !== 'fetch') queue.push(t);
    if (queue.length !== before) changed();
  }).catch(() => {});
}

export const current = () => state.list[state.index] || null;
export const isPlaying = () => !audio.paused;

// Музика й відео разом не грають: увімкнули відео — музика на паузу, увімкнули музику — відео на паузу.
// Пробіл керує тим, що вмикали останнім (відео — у videodock.js).
let last = ''; // 'audio' | 'video'
export const lastMedia = () => last;
document.addEventListener('play', (e) => {
  if (!(e.target instanceof HTMLVideoElement)) return;
  last = 'video';
  if (shared) shared.quiet();
  if (!audio.paused) audio.pause();
}, true);
onTrack('play', () => {
  last = 'audio';
  for (const v of document.querySelectorAll('video')) if (!v.paused) v.pause();
});

export function playList(tracks, index = 0) {
  if (shared) return sharedHint();
  // треки з інших пристроїв (друзів чи своїх), яких ще немає на цьому, пропускаємо
  const pick = tracks[index];
  state.list = tracks.filter((t) => t.status !== 'fetch');
  play(Math.max(0, state.list.indexOf(pick)));
}

export function play(index, position = 0) {
  const t = state.list[index];
  if (!t) return;
  leaveEpisode();
  cancelMix();
  sound.connect(audio);
  checkpoint = null;
  state.index = index;
  audio.src = media(playUrl(t)); // збережене на комп’ютері — з диска
  const from = position || t.resume_at || 0; // випуск подкасту — з місця, де зупинилися
  if (from > 0) audio.currentTime = from;
  audio.play().catch(() => {});
  updateMediaSession(t);
  changed();
}

export function atPosition(item) {
  if (item.queue) {
    const local = queueSnapshot();
    const q = item.queue;
    if (!local || local.index !== q.index || local.shuffle !== q.shuffle || local.repeat !== q.repeat ||
        local.ids.length !== q.items.length || q.items.some((t, i) => t.id !== local.ids[i])) return false;
  }
  return current()?.id === item.track.id && Math.abs(audio.currentTime - item.position) < 0.25;
}

export function resumeTrack(item) {
  if (shared) return sharedHint();
  if (item.queue?.index >= 0) {
    const { items, index, shuffle, repeat } = item.queue;
    Object.assign(state, { list: items, shuffle, repeat });
    return play(index, item.position);
  }
  const index = state.list.findIndex((t) => t.id === item.track.id && !t.offline_id);
  if (index >= 0) return play(index, item.position);
  state.list = [item.track];
  state.repeat = state.shuffle = false;
  play(0, item.position);
}

export function toggle() {
  if (shared) return shared.toggle();
  if (!current()) return;
  if (audio.paused) {
    sound.connect(audio);
    audio.play().catch(() => {});
  } else audio.pause();
}

function nextIndex(auto) {
  if (auto && state.repeat) return state.index;
  let i;
  if (state.shuffle && state.list.length > 1) {
    do i = Math.floor(Math.random() * state.list.length);
    while (i === state.index);
  } else i = (state.index + 1) % state.list.length;
  return auto && !state.shuffle && i === 0 ? -1 : i;
}

export function next(auto = false) {
  if (shared) return shared.next(auto);
  if (!state.list.length) return;
  const i = nextIndex(auto);
  if (i < 0) {
    leaveEpisode();
    cancelMix();
    // кінець списку — зупиняємось на початку
    state.index = 0;
    audio.src = media(playUrl(state.list[0]));
    changed();
    return;
  }
  play(i);
}

// Поки наступний трек буферизується, поточний звучить без змін.
// Після старту міняємо ролі. Події фонового елемента не рухають чергу.
let mix;
function cancelMix() {
  if (!mix) return;
  clearTimeout(mix.timer);
  mix = null;
  sound.gain(audio, 1);
  spare.pause();
  spare.removeAttribute('src');
  spare.load();
}

async function maybeMix() {
  if (!sound.fade || shared || mix || audio.paused || audio.seeking || !current() || current().episode) return;
  const left = audio.duration - audio.currentTime;
  if (!(left > 0 && left <= Math.min(sound.fade, audio.duration / 2))) return;
  const i = nextIndex(true);
  if (i < 0 || state.list[i].episode || !sound.connect(audio) || !sound.connect(spare)) return;
  const job = mix = {};
  spare.src = media(playUrl(state.list[i]));
  spare.volume = audio.volume;
  sound.gain(spare, 0);
  try {
    await spare.play();
  } catch {
    // Без повторних запитів на кожному timeupdate. Звичайний ended спробує ще раз.
    return;
  }
  if (job !== mix) return;
  const seconds = Math.min(audio.duration - audio.currentTime, spare.duration / 2);
  if (!(seconds > 0) || audio.paused || audio.seeking) return cancelMix();
  [audio, spare] = [spare, audio];
  state.index = i;
  sound.gain(audio, 0, 1, seconds);
  sound.gain(spare, 1, 0, seconds);
  job.timer = setTimeout(cancelMix, seconds * 1000);
  recorded = false;
  recordPlaying();
  checkpoint = null;
  beginPlayback();
  updateMediaSession(current());
  changed();
}

export function prev() {
  if (shared) return shared.seek(0);
  if (!state.list.length) return;
  if (audio.currentTime > 3) {
    audio.currentTime = 0;
    return;
  }
  play((state.index - 1 + state.list.length) % state.list.length);
}

export function seek(fraction) {
  if (!Number.isFinite(audio.duration)) return;
  const time = Math.max(0, Math.min(1, fraction)) * audio.duration;
  if (shared) return shared.seek(time);
  cancelMix();
  audio.currentTime = time;
}

export function setVolume(v) {
  audio.volume = Math.max(0, Math.min(1, v));
  if (mix) spare.volume = audio.volume;
  localStorage.setItem('zd_volume', audio.volume);
  updateUI();
}

let sleepTimer;
let sleepAt = 0;

function sleepAfter(minutes) {
  clearTimeout(sleepTimer);
  sleepAt = minutes ? Date.now() + minutes * 60000 : 0;
  if (minutes) sleepTimer = setTimeout(() => {
    sleepAt = 0;
    audio.pause();
    changed();
  }, minutes * 60000);
  changed();
}

action('player-sleep', (el) => popover(el, [15, 30, 45, 60, 0].map((minutes) => ({
  text: minutes ? tr('Зупинити через ') + minutes + tr(' хв') : tr('Вимкнути таймер'), onClick: () => sleepAfter(minutes),
}))));

export function stop() {
  leaveEpisode();
  checkpoint = null;
  cancelMix();
  shared?.reset();
  clearTimeout(sleepTimer);
  sleepAt = 0;
  audio.pause();
  audio.removeAttribute('src');
  state.list = [];
  state.index = -1;
  changed();
}

/* ---------- Відображення ---------- */

/** Блок керування плеєром (бокова картка, мобільна панель, сторінка музики). */
export function controls(extra = '') {
  return html`
    <div class="pl ${extra}">
      <div class="pl_info">
        ${extra === 'pl_full'
          ? html`<div class="pl_cover">${icon('music', 20)}</div>`
          : html`<a class="pl_cover" href="#/media" aria-label="Черга відтворення">${icon('music', 20)}</a>`}
        <div class="pl_text"><a class="pl_title" href="#/audio"></a><span class="pl_artist"></span></div>
        ${extra === 'pl_full' ? '' : html`<button type="button" class="pl_btn pl_expand" data-act="player-expand" title="Розгорнути плеєр" aria-label="Розгорнути плеєр">${icon('expand', 17)}</button>`}
      </div>
      <div class="pl_bar" data-seek="track" role="slider" tabindex="0" aria-label="Позиція треку" aria-valuenow="0"><div class="pl_load"></div><div class="pl_fill"></div></div>
      <div class="pl_row">
        <span class="pl_time"></span>
        ${extra === 'pl_page' || extra === 'pl_mobile' ? html`<button type="button" class="pl_btn pl_upcoming" data-act="player-expand" data-queue title="Відкрити чергу" aria-label="Відкрити чергу">${icon('playlist', 18)}</button>` : ''}
        <a role="button" tabindex="0" class="pl_btn pl_opt pl_shuffle" data-act="player-shuffle" title="Перемішати" aria-label="Перемішати">${icon('shuffle', 16)}</a>
        <a role="button" tabindex="0" class="pl_btn pl_prev" data-act="player-prev" title="Попередній" aria-label="Попередній трек">${icon('prev', 16)}</a>
        <a role="button" tabindex="0" class="pl_btn pl_play" data-act="player-toggle" title="Відтворити / пауза" aria-label="Відтворити або пауза">${icon('play', 18, 'i_play')}${icon('pause', 18, 'i_pause')}</a>
        <a role="button" tabindex="0" class="pl_btn pl_next" data-act="player-next" title="Наступний" aria-label="Наступний трек">${icon('next', 16)}</a>
        <a role="button" tabindex="0" class="pl_btn pl_opt pl_repeat" data-act="player-repeat" title="Повторювати трек" aria-label="Повторювати трек">${icon('repeat', 16)}</a>
        <div class="pl_vol" data-seek="volume" role="slider" tabindex="0" aria-label="Гучність" aria-valuenow="0" title="Гучність">${extra === 'pl_full' ? icon('volume', 17) : ''}<div class="pl_vol_fill"></div></div>
      </div>
    </div>`;
}

function changed(queueChanged = true) {
  if (queueChanged) markRows(document, false);
  else for (const row of document.getElementsByClassName('audio_row playing')) row.classList.toggle('paused', audio.paused);
  updateUI();
  emit('player', { track: current(), playing: !audio.paused, shared: !!shared, queueChanged });
}

export function markRows(root = document, refresh = true) {
  const t = current();
  for (const row of $$('.audio_row', root)) {
    const on = !!t && row.dataset.aid === String(t.id); // id треків з диска — рядки «l<папка>:<шлях>»
    if (on !== row.classList.contains('playing')) {
      const duration = row.querySelector('.ar_dur');
      if (on) duration.dataset.total = duration.textContent;
      else duration.textContent = duration.dataset.total;
    }
    row.classList.toggle('playing', on);
    row.classList.toggle('paused', on && audio.paused);
  }
  if (refresh) updateProgress();
}

export function updateUI() {
  const t = current();
  document.body.classList.toggle('in_session', !!shared);
  document.body.classList.toggle('session_guest', !!shared && !shared.host());
  for (const bar of $$('.pl_bar')) {
    const guest = !!shared && !shared.host();
    bar.tabIndex = guest ? -1 : 0;
    bar.setAttribute('aria-disabled', String(guest));
  }
  for (const link of $$('.pl_title')) link.href = shared ? sharedHref : t?.href || '#/audio';
  for (const link of $$('a.pl_cover')) link.href = shared ? sharedHref : '#/media';
  document.body.classList.toggle('has_player', !!t);
  document.body.classList.toggle('player_playing', !!t && !audio.paused);
  for (const el of $$('.pl_cover')) {
    if (el.dataset.cover === (t?.cover || '')) continue;
    el.dataset.cover = t?.cover || '';
    el.innerHTML = String(t?.cover ? html`<img src="${media(t.cover)}" alt="">` : icon('music', 20));
  }
  for (const el of $$('.pl_title')) el.textContent = t ? t.title : '';
  for (const el of $$('.pl_artist')) el.textContent = t ? (shared ? tr('Разом · ') : '') + t.artist : '';
  for (const key of ['shuffle', 'repeat']) {
    for (const el of $$('.pl_' + key)) {
      el.classList.toggle('on', state[key]);
      el.setAttribute('aria-pressed', String(state[key]));
    }
  }
  for (const el of $$('.pl_vol_fill')) {
    el.style.width = `${audio.volume * 100}%`;
    el.parentElement.setAttribute('aria-valuenow', Math.round(audio.volume * 100));
  }
  updateProgress();
}

export function updateProgress() {
  emit('player-time');
  const d = audio.duration || current()?.duration || 0;
  const p = d ? Math.min(100, (audio.currentTime / d) * 100) : 0;
  let loaded = 0;
  if (audio.buffered.length && d) loaded = (audio.buffered.end(audio.buffered.length - 1) / d) * 100;
  const elapsed = fdur(audio.currentTime);
  const time = current() ? `${elapsed} / ${fdur(d)}` : '';
  for (const el of document.getElementsByClassName('pl_fill')) {
    el.style.width = `${p}%`;
    const bar = el.parentElement;
    const percent = String(Math.round(p));
    if (bar.getAttribute('aria-valuenow') !== percent) bar.setAttribute('aria-valuenow', percent);
    if (bar.getAttribute('aria-valuetext') !== time) bar.setAttribute('aria-valuetext', time);
  }
  for (const el of document.getElementsByClassName('pl_load')) el.style.width = `${loaded}%`;
  for (const el of document.getElementsByClassName('pl_time')) if (el.textContent !== time) el.textContent = time;
  for (const row of document.getElementsByClassName('audio_row playing')) {
    row.querySelector('.ar_fill').style.width = `${p}%`;
    const el = row.querySelector('.ar_dur');
    if (el.textContent !== elapsed) el.textContent = elapsed;
  }
}

function updateMediaSession(t) {
  if (!('mediaSession' in navigator)) return;
  try {
    navigator.mediaSession.metadata = new MediaMetadata({ title: t.title, artist: t.artist, album: t.album || window.SITE_NAME || tr('Здибанка') });
  } catch {}
}
if ('mediaSession' in navigator) {
  const ms = navigator.mediaSession;
  try {
    ms.setActionHandler('play', () => { if (audio.paused) toggle(); });
    ms.setActionHandler('pause', () => { if (!audio.paused) toggle(); });
    ms.setActionHandler('previoustrack', prev);
    ms.setActionHandler('nexttrack', () => next());
    ms.setActionHandler('seekto', (e) => {
      if (shared) shared.seek(e.seekTime);
      else audio.currentTime = e.seekTime;
    });
  } catch {}
}

onTrack('play', () => {
  // Після паузи відтворення могло продовжитися на іншому пристрої.
  checkpoint = null;
  changed(false);
});
onTrack('playing', beginPlayback);
onTrack('playing', () => {
  const t = current();
  if (t?.episode && !shared && heard?.track !== t) heard = { track: t, at: Date.now() };
});
onTrack('timeupdate', () => {
  if (checkpoint && !audio.paused && Date.now() - checkpoint.last >= 15000) savePosition();
  if (heard && !audio.paused && Date.now() - heard.at >= 15000) saveHeard();
});
let seekTimer;
onTrack('seeked', () => {
  clearTimeout(seekTimer);
  const cp = checkpoint;
  const episode = heard;
  if (cp || episode) seekTimer = setTimeout(() => {
    if (cp === checkpoint && episode === heard) saveAll();
  }, 250);
});
onTrack('pause', () => {
  if (audio.ended) savePosition(); // випуск, дослуханий до кінця, запише подія ended
  else saveAll();
  cancelMix();
  changed(false);
});
onTrack('seeking', cancelMix);
onTrack('timeupdate', maybeMix);
onTrack('timeupdate', updateProgress);
onTrack('progress', updateProgress);
onTrack('loadedmetadata', updateProgress);
onTrack('ended', () => {
  savePosition();
  saveHeard(true);
  heard = null;
  checkpoint = null;
  next(true);
});
onTrack('error', () => {
  if (!current()) return;
  showError(new Error(tr`Не вдалося відтворити «${current().artist} – ${current().title}»`));
});

/* ---------- Дії ---------- */

action('play', (el) => {
  const tracks = lists.get(el.dataset.pl);
  if (!tracks) return;
  const idx = Number(el.dataset.idx) || 0;
  const t = current();
  if (t && tracks[idx] && t.id === tracks[idx].id) toggle();
  else {
    playList(tracks, idx);
    fillQueue(tracks);
  }
});
action('audio-more', (el) => {
  const track = listOf(el.dataset.pl)[Number(el.dataset.idx)];
  const row = el.closest('.audio_row');
  const edit = row.querySelector('.ar_edit');
  const remove = row.querySelector('.ar_del');
  popover(el, [
    shared && track?.status !== 'fetch' && Number.isSafeInteger(track?.id) && track.id > 0 && { text: tr('У спільну чергу'), icon: 'plus', onClick: () => shared.add(track.id) },
    ...queueActions(track),
    ...collectionActions(track, row),
    edit && { text: tr('Змінити обкладинку'), icon: 'image', upload: 'track-cover', accept: 'image/*', data: { id: edit.dataset.id } },
    edit && track?.cover && { text: tr('Прибрати обкладинку'), icon: 'x', onClick: async () => {
      await del(`/audio/${track.id}/cover`);
      changeMetadata(track.id, { cover: null });
      reload();
    } },
    edit && { text: tr('Редагувати'), icon: 'edit', onClick: () => edit.click() },
    remove && { text: tr('Прибрати з моєї музики'), icon: 'x', danger: true, onClick: () => remove.click() },
  ]);
});

/** Пункти меню треку про чергу. */
export function queueActions(track) {
  const can = !shared && track && track.status !== 'fetch';
  return [
    can && { text: tr('Грати наступним'), icon: 'next', onClick: () => enqueue(track, true) },
    can && { text: tr('У кінець черги'), icon: 'plus', onClick: () => enqueue(track, false) },
    { text: tr('Відкрити чергу'), icon: 'playlist', href: shared ? sharedHref : '#/media' },
  ];
}

function enqueue(track, first) {
  if (!current()) return playList([track]);
  cancelMix();
  if (first) state.shuffle = state.repeat = false;
  state.list.splice(first ? state.index + 1 : state.list.length, 0, track);
  savePosition(true);
  changed();
  toast(first ? tr('Трек гратиме наступним') : tr('Додано в чергу'));
}

// Копії треку в черзі, результатах пошуку та історії можуть бути різними об’єктами.
export function changeMetadata(id, fields) {
  for (const tracks of [state.list, ...lists.values()]) {
    for (const track of tracks) if (track.id === id) Object.assign(track, fields);
  }
  if (current()?.id === id) updateMediaSession(current());
  changed();
  emit('audio_edited');
}

export function queueView(limit) {
  if (shared) return html`<section class="card queue"><a href="${sharedHref}" class="sync_head"><h3>Слухаємо разом</h3>Спільна черга →</a>
    ${current() ? controls('pl_queue') : ''}</section>`;
  if (!current()) return '';
  const remaining = state.list.length - state.index - 1;
  const upcoming = state.list.slice(state.index + 1, state.index + 1 + limit);
  return html`<section class="card queue">
    <div class="sync_head"><h3>Зараз грає</h3>
      <button data-act="player-sleep" class="btn btn_gray btn_small">${icon('moon', 15)}${sleepAt ? tr('До ') + new Date(sleepAt).toLocaleTimeString(locale, { timeStyle: 'short' }) : tr('Таймер')}</button>
    </div>${controls('pl_queue')}
    ${upcoming.length ? html`<h3>Далі · ${remaining}</h3>` : ''}
    ${upcoming.map((t, i) => html`<div class="queue_row" data-index="${state.index + i + 1}">
      <button class="queue_track" data-act="queue-play">${icon('play', 15)}<span>${t.title}<small>${t.artist}</small></span></button>
      ${i ? html`<button class="icon_btn" data-act="queue-up" aria-label="Перемістити вище">${icon('chevron-down', 18, 'flip')}</button>` : ''}
      ${i + 1 < remaining ? html`<button class="icon_btn" data-act="queue-down" aria-label="Перемістити нижче">${icon('chevron-down', 18)}</button>` : ''}
      <button class="icon_btn" data-act="queue-remove" aria-label="Прибрати з черги">${icon('x', 17)}</button>
    </div>`)}
    ${remaining > limit ? html`<button type="button" class="show_more queue_more">Показати ще · ${remaining - limit}</button>` : ''}
  </section>`;
}

for (const cmd of ['play', 'up', 'down', 'first', 'remove']) action('queue-' + cmd, (el) => {
  const i = Number(el.closest('.queue_row').dataset.index);
  if (shared || !Number.isInteger(i) || i <= state.index || i >= state.list.length) return;
  if (cmd === 'up' && i === state.index + 1) return;
  if (cmd === 'play') return play(i);
  cancelMix();
  const [track] = state.list.splice(i, 1);
  if (cmd !== 'remove') {
    state.shuffle = false;
    if (cmd === 'first') state.repeat = false;
    const to = cmd === 'first' ? state.index + 1 : cmd === 'up' ? i - 1 : i + 1;
    state.list.splice(to, 0, track);
  }
  savePosition(true);
  changed();
});

action('audio-fetch', async (el) => {
  try {
    const r = await post('/p2p/fetch', { audio: Number(el.dataset.id) });
    toast(r.near ? tr('Трек завантажується') : tr`Трек ${WANT_TEXT.toLowerCase()}`);
    el.classList.remove('ar_held');
    el.setAttribute('aria-label', WANT_TEXT);
    el.closest('.audio_row')?.setAttribute('title', WANT_TEXT);
  } catch (e) {
    showError(e);
  }
});

action('player-expand', (el) => {
  if (!current()) return;
  openPlayer({
    queue: () => state, showQueue: el.hasAttribute('data-queue') && !shared,
    controls: controls('pl_full'), updateUI, isPlaying, shared: !!shared, effects: sound.connect(audio, true), cancelMix,
    lyrics: {
      current, position: () => audio.currentTime, canSeek: () => !shared || shared.host(),
      seekTo: (time) => { if (audio.duration) seek(time / audio.duration); },
    },
  });
});
action('player-toggle', () => toggle());
action('player-next', () => next());
action('player-prev', () => prev());
action('player-shuffle', () => {
  cancelMix();
  state.shuffle = !state.shuffle;
  savePosition(true);
  changed(false);
});
action('player-repeat', () => {
  cancelMix();
  state.repeat = !state.repeat;
  savePosition(true);
  changed(false);
});

document.addEventListener('keydown', (e) => {
  const bar = e.target.closest('[data-seek][role="slider"]');
  if (!bar || bar.getAttribute('aria-disabled') === 'true') return;
  const volume = bar.dataset.seek === 'volume';
  const total = volume ? 1 : audio.duration;
  if (!Number.isFinite(total) || !total) return;
  const value = volume ? audio.volume : audio.currentTime;
  const step = volume ? 0.05 : 5;
  const values = { ArrowRight: value + step, ArrowUp: value + step, ArrowLeft: value - step, ArrowDown: value - step, Home: 0, End: total };
  if (!Object.hasOwn(values, e.key)) return;
  e.preventDefault();
  if (volume) setVolume(values[e.key]);
  else seek(Math.min(1, Math.max(0, values[e.key] / total)));
});

// Перемотування / гучність: клік або перетягування по смузі
document.addEventListener('pointerdown', (e) => {
  const bar = e.target.closest('[data-seek]');
  if (!bar || bar.getAttribute('aria-disabled') === 'true') return;
  e.preventDefault();
  const apply = (ev) => {
    const r = bar.getBoundingClientRect();
    const f = Math.max(0, Math.min(1, (ev.clientX - r.left) / r.width));
    if (bar.dataset.seek === 'volume') setVolume(f);
    else if (bar.dataset.seek === 'row') {
      const row = bar.closest('.audio_row');
      if (row && current() && row.dataset.aid === String(current().id)) seek(f);
    } else seek(f);
  };
  apply(e);
  const move = (ev) => apply(ev);
  const up = () => {
    document.removeEventListener('pointermove', move);
    document.removeEventListener('pointerup', up);
    document.removeEventListener('pointercancel', up);
  };
  document.addEventListener('pointermove', move);
  document.addEventListener('pointerup', up);
  document.addEventListener('pointercancel', up);
});

// Пробіл — пауза, якщо фокус не в полі вводу
document.addEventListener('keydown', (e) => {
  if (e.code !== 'Space' || !current() || e.defaultPrevented) return;
  if (last === 'video' && document.querySelector('video')) return; // останнім вмикали відео — пробіл йому
  if (e.target.closest('input, textarea, select, button, [role="button"], a[href], [contenteditable], video')) return;
  e.preventDefault();
  toggle();
});

/**
 * Рядок аудіозапису. opts: { pl, idx, own, editable, disk, diskAdd } — disk: трек з мережевого диска, без «додати» й «редагувати»;
 * diskAdd — замість них «Додати до моєї музики» (сервер робить свою копію пісні).
 * У застосунку для комп’ютера в кожному рядку ще й кнопка «Зберегти на комп’ютер».
 */
/** Трек з іншого пристрою (друга чи свого), файл якого ще не забрали. */
const fetchText = (a) => (a.remote
  ? tr('Ще завантажується з пристрою друга — можна буде слухати, коли ви будете поруч')
  : tr('Ще завантажується з іншого вашого пристрою — можна буде слухати, коли пристрої будуть поруч'));
const WANT_TEXT = tr('Завантажиться першим, щойно пристрій, де він є, буде поруч');
/** …а цей не вмістився на цьому пристрої: завантажиться, якщо попросити. */
const HELD_TEXT = tr('Не вмістився на цьому пристрої — натисніть, щоб завантажити, коли пристрій, де він є, буде поруч');
/** …а цей — трек друга, а відео й музику друзів пристрій сам не завантажує (так у налаштуваннях). */
const ASK_TEXT = tr('Трек ще на пристрої друга — натисніть, щоб завантажити, коли ви будете поруч');
const heldText = (a) => (a.ask ? ASK_TEXT : HELD_TEXT);

/** Пісня з диска: «+» — додати до своєї музики, а вже додана — позначка. */
export function diskAddButton(a) {
  if (a.mine) return html`<span class="ar_act ar_mine" title="У моїй музиці" aria-label="У моїй музиці">${icon('check', 16)}</span>`;
  const fid = a.folder ?? Number(String(a.id).slice(1).split(':')[0]);
  return html`<a role="button" tabindex="0" class="ar_act ar_add" data-act="disk-to-music" data-f="${fid}" data-path="${a.path}" title="Додати до моєї музики" aria-label="Додати до моєї музики: ${a.title}">${icon('plus', 16)}</a>`;
}

export function audioRow(a, { pl, idx, own = false, editable = false, disk = false, diskAdd = false, library = false } = {}) {
  const fetching = a.status === 'fetch';
  return html`
    <div class="audio_row${fetching ? ' ar_fetch' : ''}" data-aid="${a.id}"${fetching ? html` title="${a.held ? heldText(a) : fetchText(a)}"` : ''}>
      ${fetching && a.held
        ? html`<a role="button" tabindex="0" class="ar_play ar_wait ar_held" data-act="audio-fetch" data-id="${a.id}" aria-label="${heldText(a)}">${icon('download', 16)}</a>`
        : fetching
        ? html`<span class="ar_play ar_wait" aria-label="${fetchText(a)}">${icon('download', 16)}</span>`
        : html`<a role="button" tabindex="0" class="ar_play${a.cover ? ' with_cover' : ''}" data-act="play" data-pl="${pl}" data-idx="${idx}" aria-label="Слухати: ${a.artist} – ${a.title}">${a.cover ? html`<img src="${media(a.cover)}" alt="" loading="lazy">` : ''}${icon('play', 16, 'i_play')}${icon('pause', 16, 'i_pause')}</a>`}
      <div class="ar_info">
        <div class="ar_name"><span class="ar_title">${a.title}</span><span class="ar_artist">${a.artist}</span></div>
        ${library && a.played_at ? html`<small class="music_time">${fdate(a.played_at)}</small>` : ''}
        <div class="ar_bar" data-seek="row"><div class="ar_fill"></div></div>
      </div>
      <div class="ar_dur">${a.duration ? fdur(a.duration) : ''}</div>
      <div class="ar_acts${offlineOn ? ' with_off' : ''}">
        ${library ? html`<button type="button" class="icon_btn music_favorite" data-act="audio-favorite" data-id="${a.id}"
          aria-pressed="${String(!!a.favorite)}" aria-label="${a.favorite ? tr('Прибрати з улюблених') : tr('До улюблених')}">${icon(a.favorite ? 'heart-fill' : 'heart', 18)}</button>` : ''}
        ${fetching && !library ? '' : html`<a role="button" tabindex="0" class="ar_act ar_more" data-act="audio-more" data-pl="${pl}" data-idx="${idx}" aria-label="Дії з треком">${icon('more', 17)}</a>${fetching ? '' : trackButton(a)}`}${diskAdd ? diskAddButton(a) : disk ? '' : html`
        ${editable ? html`<a role="button" tabindex="0" class="ar_act ar_edit" data-act="audio-edit" data-id="${a.id}" title="Редагувати" aria-label="Редагувати">${icon('edit', 16)}</a>` : ''}
        ${a.added && own
          ? html`<a role="button" tabindex="0" class="ar_act ar_del" data-act="audio-remove" data-id="${a.id}" title="Прибрати з моєї музики" aria-label="Прибрати з моєї музики">${icon('x', 16)}</a>`
          : !a.added ? html`<a role="button" tabindex="0" class="ar_act ar_add" data-act="audio-add" data-id="${a.id}" title="Додати до моєї музики" aria-label="Додати до моєї музики">${icon('plus', 16)}</a>` : ''}`}
      </div>
    </div>`;
}
