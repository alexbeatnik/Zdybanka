import { inviteFriends } from './components/session-invite.js';
import { get, post, on, emit, getToken } from './api.js';
import { me } from './state.js';
import { html, $, action, modal, confirmBox, notifier, toast, showError, busy, pl, fdur, avatarUrl, debounce } from './ui.js';
import { icon } from './icons.js';
import * as player from './player.js';
import { tr } from './i18n.js';

const href = '#/audio?tab=together';
let room = null;
let heartbeat, seekTimer;
let anchor = 0;
let quiet = false;
let offline = false;
let lastRequest = 0;
let serial = 0;
const host = () => room?.host === me()?.id;
const render = () => emit('listening');
const path = (id) => '/listening/' + id;

export async function leaveListening() {
  if (!room) return;
  const id = room.id;
  reset();
  await post(path(id) + '/leave');
}

function reset() {
  clearInterval(heartbeat);
  clearTimeout(seekTimer);
  room = null;
  quiet = offline = false;
  player.detachSession();
  render();
}

function sync() {
  if (!room) return;
  const elapsed = room.playing ? Math.max(0, performance.now() - anchor) / 1000 : 0;
  player.syncSession(room.current, room.playing && !quiet, room.position + elapsed);
}

function receive(data, started, order) {
  if (!room || room.id !== data.id || data.rev < room.rev || (data.rev === room.rev && order < lastRequest)) return;
  const changed = room.rev !== data.rev || offline;
  lastRequest = order;
  offline = false;
  room = data;
  // Половина часу запиту наближено компенсує затримку відповіді, годинники пристроїв можуть різнитися.
  const now = performance.now();
  anchor = now - Math.min(500, (now - started) / 2);
  sync();
  if (changed) render();
}

async function refresh() {
  if (!room) return;
  const id = room.id;
  const started = performance.now();
  const order = ++serial;
  try {
    const data = await get(path(id), { rev: room.rev });
    if (data.unchanged && room?.id === id && data.rev === room.rev) {
      receive({ ...room, position: data.position }, started, order);
    } else if (!data.unchanged) receive(data, started, order);
  } catch (e) {
    if (room?.id !== id || order < lastRequest) return;
    if (e.status === 404) {
      reset();
      toast(tr('Сеанс завершено'));
    } else if (!offline) {
      offline = true;
      render();
    }
  }
}

async function send(op, body) {
  if (!room) return;
  const id = room.id;
  const started = performance.now();
  const order = ++serial;
  try {
    receive(await post(path(id) + '/' + op, body), started, order);
  } catch (e) {
    if (room?.id !== id) return;
    refresh();
    throw e;
  }
}

function control(action, position) {
  if (!room?.current || !host()) return;
  send('control', { key: room.current.key, action, position }).catch((e) => {
    if (e.status !== 409) showError(e);
  });
}

function silence() {
  quiet = true;
  sync();
  render();
}

const controller = {
  host, reset, quiet: silence,
  blocked() {
    silence();
    notifier({ text: tr('Натисніть «Увімкнути звук», щоб слухати разом.'), href });
  },
  toggle() {
    if (quiet || !host()) {
      if (!room.playing && !host() && !quiet) return toast(tr('Ведучий поставив музику на паузу'));
      quiet = !quiet;
      sync();
      render();
      if (host() && !room.playing && !quiet) control('play');
    } else control(room.playing ? 'pause' : 'play');
  },
  next(auto) {
    if (host() && room.current && (!auto || room.playing)) control('next');
  },
  seek(position) {
    if (!host()) return;
    const key = room.current?.key;
    clearTimeout(seekTimer);
    seekTimer = setTimeout(() => {
      if (room?.current?.key === key) control('seek', Math.min(position, room.current.audio.duration || position));
    }, 100);
  },
  async add(id) {
    await send('add', { audio_id: id });
    toast(tr('Трек додано до сеансу'));
  },
};

async function enter(id, audioId) {
  if (room) return;
  const token = getToken();
  const started = performance.now();
  const data = id ? await post(path(id) + '/join') : await post('/listening', { audio_id: audioId });
  if (getToken() !== token || room) return;
  room = data;
  player.attachSession(controller);
  receive(data, started, ++serial);
  heartbeat = setInterval(refresh, 12000);
  render();
}

on('listen_changed', ({ id, rev }) => {
  if (room?.id === id && rev > room.rev) refresh();
  else if (!room) emit('listen_lobby');
});
on('listen_invite', ({ host }) => {
  if (!$('.listen_root') || room) notifier({ title: host, text: tr('Запрошує слухати музику разом'), href });
  emit('listen_lobby');
});
on('listen_closed', ({ id }) => {
  if (room?.id === id) {
    const ended = !host();
    reset();
    if (ended) toast(tr('Ви більше не у спільному сеансі'));
  } else emit('listen_lobby');
});
on('hello', () => room ? refresh() : emit('listen_lobby'));
document.addEventListener('visibilitychange', () => { if (!document.hidden) refresh(); });

action('listen-create', (el) => busy(el, () => enter(null, Number(el.dataset.track) || undefined)));
action('listen-join', (el) => busy(el, () => enter(el.dataset.id)));
action('listen-leave', (el) => busy(el, async () => {
  const id = el.dataset.id;
  if (room?.id === id && host() && !await confirmBox(tr('Завершити спільне прослуховування для всіх?'), { ok: tr('Завершити') })) return;
  await post(path(id) + '/leave');
  if (room?.id === id) reset();
  else emit('listen_lobby');
}));
action('listen-sound', () => {
  quiet = !quiet;
  sync();
  render();
});
action('listen-vote', (el) => busy(el, () => send('vote', { key: el.dataset.key, voted: el.getAttribute('aria-pressed') !== 'true' })));
action('listen-remove', (el) => busy(el, () => send('remove', { key: el.dataset.key })));

action('listen-invite', async () => {
  const id = room.id;
  await inviteFriends([...room.members.map((u) => u.id), ...room.invited], () => room?.id === id,
    (members) => send('invite', { members }));
});

action('listen-pick', async () => {
  const id = room.id;
  const box = modal({
    title: tr('Додати трек'),
    body: html`<div class="listen_search">
      <input type="search" class="box_input" aria-label="Пошук на сервері" placeholder="Виконавець або назва">
      <div class="pick_list"></div></div>`,
  });
  const input = $('input', box.body);
  const list = $('.pick_list', box.body);
  let revision = 0;
  const search = async () => {
    const n = ++revision;
    try {
      const { items } = await get('/audio/search', { q: input.value.trim(), limit: 100 });
      if (!list.isConnected || n !== revision) return;
      if (room?.id !== id) return box.close();
      const taken = new Set([room.current?.audio.id, ...room.queue.map((e) => e.audio.id)]);
      const tracks = items.filter((a) => a.status === 'ready' && !taken.has(a.id));
      list.innerHTML = String(tracks.length ? html`${tracks.map((a) => html`
        <button class="listen_pick" data-track="${a.id}">${icon('plus', 18)}
          <span>${a.title}<small>${a.artist}</small></span>${a.duration ? fdur(a.duration) : ''}</button>`)}`
        : html`<p class="hint">Немає доступних треків за цим запитом. Спробуйте іншу назву або завантажте музику.</p>`);
    } catch (e) { showError(e); }
  };
  list.onclick = (ev) => {
    const button = ev.target.closest('button');
    if (!button || room?.id !== id) return box.close();
    busy(button, async () => {
      await send('add', { audio_id: Number(button.dataset.track) });
      box.close();
    }).catch(showError);
  };
  input.oninput = debounce(search, 220);
  await search();
});

const people = (n) => pl(n, 'учасник', 'учасники', 'учасників');

function lobby(items) {
  const joined = items.some((i) => i.joined);
  const current = player.current();
  const ready = Number.isSafeInteger(current?.id) && current.id > 0 && current.status === 'ready';
  return html`${items.map((i) => html`<div class="listen_invitation">
    <div><b>${i.host}</b><small>${i.joined ? tr('Ваш сеанс') : tr('Запрошує слухати разом')} · ${people(i.size)}</small></div>
    <button class="btn btn_small" data-act="listen-join" data-id="${i.id}">${i.joined ? tr('Повернутися') : tr('Приєднатися')}</button>
    ${!i.joined ? html`<button class="icon_btn" data-act="listen-leave" data-id="${i.id}" aria-label="Відхилити запрошення">${icon('x', 17)}</button>` : ''}
  </div>`)}
  ${!joined ? html`<div class="listen_welcome">
    <span class="listen_logo">${icon('music', 30)}${icon('users', 20)}</span>
    <h3>Слухайте разом</h3>
    <p>Запросіть друзів із цього сервера. Додавайте музику й голосуйте за трек, який пролунає наступним.</p>
    <button class="btn" data-act="listen-create" data-track="${ready ? current.id : ''}">${icon('plus', 17)}Створити сеанс</button>
    ${ready ? html`<small>Почнемо з треку «${current.title}»</small>` : ''}
  </div>` : ''}`;
}

function sessionView() {
  const owner = room.members.find((u) => u.id === room.host);
  const nameOf = (id) => room.members.find((u) => u.id === id)?.name;
  return html`<div class="listen_panel">
    <div class="listen_top"><div class="listen_live">${icon('users', 20)}${people(room.members.length)}</div>
      ${host() ? html`<button class="btn btn_small" data-act="listen-invite">${icon('plus', 16)}Запросити</button>` : ''}
      <button class="btn btn_small btn_gray" data-act="listen-leave" data-id="${room.id}">${host() ? tr('Завершити') : tr('Вийти')}</button>
    </div>
    <div class="listen_people">${room.members.map((u) => html`<span title="${u.name}"><img src="${avatarUrl(u)}" alt="">${u.id === me().id ? tr('Ви') : u.first_name}${u.id === room.host ? tr(' · ведучий') : ''}</span>`)}
      ${room.invited?.length ? html`<small>Запрошено ${room.invited.length}</small>` : ''}
    </div>
    <div class="listen_state" role="status">
      <span>${offline ? tr('Немає зв’язку. Відновлюємо сеанс…') : !room.current ? tr('Додайте перший трек, щоб почати.') : !room.playing ? tr('Сеанс на паузі') : quiet ? tr('Звук вимкнено тільки у вас') : host() ? tr('Ви керуєте відтворенням') : tr('Відтворенням керує ') + owner?.name}</span>
      ${room.current && (quiet || !host()) ? html`<button class="btn btn_small btn_gray" data-act="listen-sound">${quiet ? tr('Увімкнути звук') : tr('Вимкнути звук')}</button>` : ''}
    </div>
  </div>
  <div class="listen_top"><h3>Спільна черга${room.queue.length ? ' · ' + room.queue.length : ''}</h3>
    <button class="btn btn_small btn_gray" data-act="listen-pick">${icon('plus', 16)}Додати трек</button></div>
  <p class="hint">Наступним гратиме трек із найбільшою кількістю голосів.</p>
  ${room.queue.length ? room.queue.map((e, i) => html`<div class="listen_line">
    <small>${i + 1}</small><span>${e.audio.title}<small>${e.audio.artist}${nameOf(e.by) ? html` · ${icon('users', 12)} ${e.by === me().id ? tr('Ви') : nameOf(e.by)}` : ''}</small></span>
    <button class="listen_vote" data-act="listen-vote" data-key="${e.key}" aria-label="Голос за ${e.audio.title}" aria-pressed="${String(e.voted)}">${icon(e.voted ? 'heart-fill' : 'heart', 17)}${e.votes}</button>
    ${host() || e.by === me().id ? html`<button class="icon_btn" data-act="listen-remove" data-key="${e.key}" aria-label="Прибрати ${e.audio.title}">${icon('x', 17)}</button>` : ''}
  </div>`) : html`<div class="listen_empty">${icon('playlist', 24)}Черга порожня</div>`}`;
}

export function bindListening(ctx) {
  const root = $('.listen_root', ctx.el);
  let request = 0;
  const draw = async () => {
    if (!ctx.alive()) return;
    const n = ++request;
    if (room) {
      root.innerHTML = String(sessionView());
      return;
    }
    try {
      const { items } = await get('/listening');
      if (ctx.alive() && n === request && !room) root.innerHTML = String(lobby(items));
    } catch (e) { if (ctx.alive()) showError(e); }
  };
  ctx.onLeave(on('listening', draw));
  ctx.onLeave(on('listen_lobby', () => { if (!room) draw(); }));
  draw();
}
