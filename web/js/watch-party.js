import { get, post, on, emit, media } from './api.js';
import { me } from './state.js';
import { go } from './router.js';
import { $, html, action, busy, notifier, toNode, fdur, setTitle, pageHead, confirmBox, showError, toast } from './ui.js';
import { bindVideoPlayer } from './components/video-player.js';
import { icon } from './icons.js';
import { inviteFriends } from './components/session-invite.js';
import { tr } from './i18n.js';

const lobby = '#/videos?tab=together';
const endpoint = (id) => '/watching/' + id;
const page = (v, id) => '/video/' + v.id + '?watch=' + id;

on('watch_invite', ({ host, video }) => {
  if (!$('.watch_lobby')) notifier({ title: host, text: tr`Запрошує дивитися «${video.title}»`, href: lobby });
  emit('watch_lobby');
});

// Лічильник залишається у шапці після зникнення сповіщення і після повторного входу.
let badgeRequest = 0;
async function refreshBadge() {
  const n = ++badgeRequest;
  const badge = $('.watch_shortcut .cnt');
  if (!badge || !me()) return;
  const { items } = await get('/watching');
  if (n !== badgeRequest) return;
  const pending = items.filter((i) => !i.joined).length;
  badge.textContent = pending || '';
  badge.parentElement.setAttribute('aria-label', tr('Спільний перегляд') + (pending ? tr`, запрошень ${pending}` : ''));
}
for (const event of ['watch_lobby', 'watch_closed', 'hello']) on(event, () => refreshBadge().catch(() => {}));

action('watch-join', (el) => busy(el, async () => {
  const room = await post(endpoint(el.dataset.id) + '/join');
  if (el.isConnected) go(room.video.remote ? '/watch?watch=' + room.id : page(room.video, room.id));
  emit('watch_lobby');
}));
action('watch-decline', (el) => busy(el, async () => {
  await post(endpoint(el.dataset.id) + '/leave');
  emit('watch_lobby');
}));

export function watchLobby(ctx) {
  const root = $('.watch_lobby', ctx.el);
  root.innerHTML = String(html`
    <div class="watch_sessions" aria-live="polite"></div>
    <section class="watch_start">
      <div class="watch_intro"><div><h3>Дивіться разом</h3>
        <p>Оберіть відео й запросіть друзів. Коли ви натиснете паузу або перемотаєте відео, це побачать усі.</p></div>
        <span class="watch_screen">${icon('play', 31)}${icon('users', 33)}</span>
      </div>
      <div class="watch_search"><h3>Що подивимось?</h3><input type="search" placeholder="Пошук відео" aria-label="Пошук відео"></div>
      <div class="watch_choices"></div>
      <button type="button" class="btn btn_gray watch_more" hidden>Показати ще</button>
    </section>`);
  const pick = $('.watch_start', root);
  const search = $('input', pick);
  const choices = $('.watch_choices', root);
  const more = $('.watch_more', pick);
  let request = 0, videoRequest = 0, timer;
  async function loadVideos(offset = 0) {
    const n = ++videoRequest;
    const { items, count } = await get('/videos', { filter: 'ready', limit: 8, offset, q: search.value.trim() });
    if (!ctx.alive() || n !== videoRequest) return;
    if (!offset) choices.replaceChildren();
    if (!count) choices.innerHTML = String(html`<div class="empty">${search.value.trim() ? tr('Відео не знайдено') : tr('Завантажте відео до відеотеки, щоб запросити друзів.')}</div>`);
    for (const v of items) {
      const button = toNode(html`<button type="button" class="watch_choice" aria-label="Запросити друзів на «${v.title}»">
        <span class="watch_cover">${v.thumb ? html`<img src="${media(v.thumb)}" alt="">` : icon('video', 25)}
          ${v.duration ? html`<small>${fdur(v.duration)}</small>` : ''}</span>
        <span><b>${v.title}</b><small>${icon('user-plus', 16)}Запросити друзів</small></span>
      </button>`);
      button.onclick = () => busy(button, () => inviteFriends([me().id], ctx.alive, async (members) => {
        const room = await post('/watching', { video_id: v.id, members });
        if (ctx.alive()) go(page(room.video, room.id));
      }, { video: v })).catch(showError);
      choices.append(button);
    }
    more.hidden = offset + items.length >= count;
  }
  search.oninput = () => {
    clearTimeout(timer);
    videoRequest++;
    timer = setTimeout(() => loadVideos().catch(showError), 220);
  };
  more.onclick = () => busy(more, () => loadVideos(choices.childElementCount)).catch(showError);
  ctx.onLeave(() => clearTimeout(timer));
  async function draw() {
    const n = ++request;
    const { items } = await get('/watching');
    if (!ctx.alive() || n !== request) return;
    pick.hidden = items.some((i) => i.joined);
    $('.watch_sessions', root).innerHTML = String(html`${items.map((i) => html`<div class="listen_invitation">
        ${icon('users', 22)}<div><b>${i.video.title}</b><small>${i.host} · Учасників ${i.size}</small></div>
        <button class="btn btn_small" data-act="watch-join" data-id="${i.id}">${i.joined ? tr('Повернутися') : tr('Приєднатися')}</button>
        ${i.joined ? '' : html`<button class="icon_btn" data-act="watch-decline" data-id="${i.id}" aria-label="Відхилити запрошення">${icon('x', 18)}</button>`}
      </div>`)}`);
  }
  for (const event of ['watch_lobby', 'watch_closed', 'hello']) ctx.onLeave(on(event, () => draw().catch(showError)));
  return Promise.all([draw(), loadVideos()]);
}

export async function guestPage(ctx) {
  const id = ctx.query.watch;
  if (!/^[a-f0-9-]{36}$/.test(id)) return go('/videos?tab=together', { replace: true });
  const room = await get(endpoint(id)).catch(() => null);
  if (!ctx.alive()) return;
  if (!room?.video.remote) {
    toast(tr('Сеанс недоступний'));
    return go('/videos?tab=together', { replace: true });
  }
  setTitle(room.video.title);
  ctx.render(html`<div class="page_block video_page">
    ${pageHead(html`<a href="${lobby}">Разом</a> / ${room.video.title}`)}
    <div class="vp_player"><video src="${media(room.video.url)}" controls preload="metadata" playsinline aria-label="${room.video.title}"></video></div>
    <div class="watch_panel"></div></div>`);
  const video = $('video', ctx.el);
  bindVideoPlayer(ctx, video);
  bindWatchParty(ctx, room.video, video, room);
  ctx.onLeave(() => { video.pause(); video.removeAttribute('src'); video.load(); });
}

export function bindWatchParty(ctx, v, video, initial) {
  const panel = $('.watch_panel', ctx.el);
  let room = null;
  let tick, scheduled, updating = false, pending = false, waiting = false;
  let anchor = 0, lastRead = 0;
  let blocked = false;
  const host = () => room?.host === me()?.id;
  const synchronized = ctx.el.querySelectorAll('.vp_controls :is(select, .vp_seek, [data-jump]), .video_tools [data-jump-to]');
  function lockPlayback(locked) {
    for (const control of synchronized) control.disabled = locked;
  }

  function draw() {
    if (!room) {
      panel.innerHTML = String(html`<button class="btn btn_small" data-watch="invite">${icon('users', 17)}Дивитися разом</button>
        <a href="${lobby}">Мої сеанси</a>`);
      return;
    }
    const leader = room.members.find((m) => m.id === room.host);
    panel.innerHTML = String(html`<div class="watch_info">
      <b>${icon('users', 18)}${host() ? tr('Ви ведете перегляд') : tr('Веде ') + leader?.name}</b>
      <small>${room.members.map((m) => m.id === me().id ? tr('Ви') : m.name).join(' · ')}
        ${room.invited?.length ? tr(' · Запрошено ') + room.invited.length : ''}</small>
      ${host() ? html`<small>Коли ви йдете зі сторінки, відео стає на паузу.</small>` : ''}
    </div>
    <button class="btn btn_small" data-watch="${host() ? 'invite' : 'sync'}">${host() ? tr('Запросити друзів') : blocked ? tr('Увімкнути відео') : tr('Синхронізувати')}</button>
    <button class="btn btn_gray btn_small" data-watch="leave">${host() ? tr('Завершити') : tr('Вийти')}</button>`);
  }

  function reset() {
    clearInterval(tick);
    clearTimeout(scheduled);
    room = null;
    blocked = waiting = false;
    if (initial && ctx.alive()) return go('/videos?tab=together', { replace: true });
    delete video.dataset.watching;
    if (ctx.alive() && location.hash.includes('?watch=')) history.replaceState(null, '', '#/video/' + v.id);
    lockPlayback(false);
    video.pause();
    draw();
  }

  function align(force = false) {
    if (!room || !video.readyState || (host() && !force)) return;
    const elapsed = room.playing ? (performance.now() - anchor) * room.rate / 1000 : 0;
    const at = Math.min(video.duration || Infinity, room.position + elapsed);
    if (video.playbackRate !== room.rate) video.playbackRate = room.rate;
    if (Math.abs(video.currentTime - at) > (room.playing ? 0.35 : 0.06)) video.currentTime = at;
    if (!room.playing) video.pause();
    else if (video.paused && (!blocked || force)) video.play().then(() => {
      if (blocked) { blocked = false; draw(); }
    }).catch((err) => {
      if (err.name === 'NotAllowedError' && room) { blocked = true; draw(); }
    });
  }

  function apply(data, start) {
    if (!ctx.alive() || room?.id !== data.id || room.rev > data.rev || start < lastRead) return;
    lastRead = start;
    const redraw = room.rev !== data.rev;
    room = data;
    anchor = performance.now() - Math.min(500, (performance.now() - start) / 2);
    align();
    if (redraw) draw();
  }

  async function refresh() {
    if (!room) return;
    const id = room.id;
    const start = performance.now();
    try {
      const data = await get(endpoint(id));
      apply(data, start);
    } catch (e) {
      if (e.status === 404 && room?.id === id) reset();
    }
  }

  const state = () => ({
    playing: !video.paused && !video.ended && !waiting,
    position: video.currentTime, rate: video.playbackRate,
  });

  // Об'єднуємо часті seeked/ratechange та надсилаємо команди в порядку дій ведучого.
  async function publish() {
    if (!room || !host()) return;
    if (updating) { pending = true; return; }
    const id = room.id;
    updating = true;
    const start = performance.now();
    try {
      apply(await post(endpoint(id) + '/control', state()), start);
    } catch (e) {
      if (room?.id === id && e.status === 404) reset();
      else if (e.status) showError(e);
    } finally {
      updating = false;
      if (pending) { pending = false; publish(); }
    }
  }

  function changed(e) {
    if (!room) return;
    if (e.type === 'play' && blocked) { blocked = false; draw(); }
    if (!host()) {
      if (e.type === 'play' && !room.playing) {
        video.pause();
        toast(tr('Відтворенням керує ведучий'));
      }
      return;
    }
    if (e.type === 'waiting') waiting = true;
    if (['playing', 'pause', 'seeked'].includes(e.type)) waiting = false;
    clearTimeout(scheduled);
    scheduled = setTimeout(publish, 60);
  }

  function attach(data, creator = false) {
    if (!ctx.alive() || data.video.id !== v.id) return;
    room = data;
    lastRead = 0;
    video.dataset.watching = data.id;
    if (creator) history.replaceState(null, '', '#' + page(v, data.id));
    lockPlayback(!host());
    anchor = performance.now();
    draw();
    if (creator) publish();
    else if (video.readyState) align(true);
    else video.addEventListener('loadedmetadata', () => align(true), { once: true });
    clearInterval(tick);
    tick = setInterval(() => host() ? publish() : refresh(), 8000);
  }

  panel.onclick = (e) => {
    const button = e.target.closest('[data-watch]');
    if (!button) return;
    busy(button, async () => {
      const id = room?.id;
      if (button.dataset.watch === 'sync') return align(true);
      if (button.dataset.watch === 'leave') {
        if (host() && !await confirmBox(tr('Завершити спільний перегляд для всіх?'), { ok: tr('Завершити') })) return;
        await post(endpoint(id) + '/leave');
        if (room?.id === id) reset();
        return;
      }
      const occupied = room ? [...room.members.map((u) => u.id), ...room.invited] : [me().id];
      await inviteFriends(occupied, () => ctx.alive() && room?.id === id, async (members) => {
        if (id) {
          const start = performance.now();
          apply(await post(endpoint(id) + '/invite', { members }), start);
        } else attach(await post('/watching', { video_id: v.id, members }), true);
      }, { video: v });
    }).catch(showError);
  };
  const events = ['play', 'playing', 'pause', 'ended', 'seeked', 'ratechange', 'waiting'];
  for (const event of events) video.addEventListener(event, changed);
  ctx.onLeave(on('watch_changed', ({ id, rev }) => { if (room?.id === id && room.rev < rev) refresh(); }));
  ctx.onLeave(on('watch_closed', ({ id }) => {
    if (room?.id === id) { reset(); toast(tr('Спільний перегляд завершено')); }
  }));
  ctx.onLeave(on('hello', () => host() ? publish() : refresh()));
  ctx.onLeave(() => {
    clearTimeout(scheduled);
    clearInterval(tick);
    for (const event of events) video.removeEventListener(event, changed);
    if (room && host()) post(endpoint(room.id) + '/control', { ...state(), playing: false }).catch(() => {});
    room = null;
  });

  if (initial) return attach(initial);
  draw();
  // Вкладка «Разом» підтверджує вступ до переходу на сторінку відео.
  if (ctx.query.watch && /^[a-f0-9-]{36}$/.test(ctx.query.watch)) {
    get(endpoint(ctx.query.watch)).then((data) => attach(data)).catch(() => { if (ctx.alive()) toast(tr('Сеанс недоступний')); });
  }
}
