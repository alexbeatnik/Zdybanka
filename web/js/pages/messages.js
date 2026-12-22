import { api, get, post, put, del, upload, on, emit, wsSend, media, getServer } from '../api.js';
import {
  html, $, $$, action, formHandler, setTitle, modal, confirmBox, fmt, ftime, avatarUrl,
  onlineMark, lastSeenText, busy, autosize, MONTHS_GEN, debounce, uploadHandler, popover, fdur, fsize, showError, dropZone, g,
} from '../ui.js';
import { renewedActs } from './friends.js';
import { REACTIONS } from '../reactions.js';
import { bindTheme, themeButton, openGallery, chatModal } from '../components/chat-tools.js';
import { bindDialogList, listPane } from '../components/dialog-list.js';
import { pickerButton, bindPicker } from '../components/chat-picker.js';
import { editPhoto } from '../components/chat-photo.js';
import { recordVoice } from '../components/voice.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { prepareImage, videoThumb, audioMeta } from '../media.js';
import { registerList, audioRow, markRows } from '../player.js';
import { videoAttach } from '../components/wall.js';
import { pickMyVideo, pickMyAudio } from '../components/pickers.js';
import { go } from '../router.js';
import { parseChannelText, channelCard } from '../components/channel.js';
import { locale, tr } from '../i18n.js';

export const draftKey = (peer) => 'zd_draft/' + JSON.stringify([getServer(), me()?.id, peer]);
export function draft(peer) {
  try { return sessionStorage.getItem(draftKey(peer)) || ''; } catch { return ''; }
}
on('me', (u) => {
  if (!u) {
    try {
      for (const key of Object.keys(sessionStorage)) if (key.startsWith('zd_draft/')) sessionStorage.removeItem(key);
    } catch {}
  }
});

const touch = matchMedia('(pointer: coarse)').matches;

/** Короткий підпис повідомлення — для списку розмов і сповіщень. */
export function msgSnippet(m) {
  if (m.text) return m.text.slice(0, 120);
  if (m.photo) return tr('📷 Фото');
  if (m.media?.kind === 'file') return '📎 ' + m.media.name;
  if (m.media) return m.media.kind === 'video' ? tr('🎬 Відео') : `🎵 ${m.media.name || tr('Аудіо')}`;
  if (m.video) return `🎬 ${m.video.title}`;
  if (m.audio) return `🎵 ${m.audio.artist ? `${m.audio.artist} – ` : ''}${m.audio.title}`;
  return '';
}

/* ---------- Список розмов (ліва панель) ---------- */

/** Повідомлення другові з іншого вузла, яке ще не дійшло: чекає зустрічі, його везе спільний друг чи не вдалося. */
const PENDING = {
  wait: { icon: 'clock', text: tr('Дійде, коли ви з другом будете поруч') },
  carry: { icon: 'users', text: tr('Передає спільний друг') },
  failed: { icon: 'info', text: tr('Не вдалося надіслати: такий файл другові з іншого пристрою не передати') },
};
/** Підказка в розмові з другом з іншого пристрою: поруч він зараз чи ні. */
function p2pNote(peer) {
  const first = peer.name.split(' ')[0];
  if (peer.renewed_by) {
    return html`Схоже, ${first} ${g(peer.renewed_by, tr('зареєструвався'), tr('зареєструвалася'))} заново: цей профіль не з’являється відтоді, як з’явився новий, тож повідомлення сюди вже не дійдуть.
      <span class="im_p2p_acts"><a href="#/chat/${peer.renewed_by.id}" class="btn btn_small">${icon('chat', 16)}Написати в новий</a>${renewedActs(peer, peer.renewed_by)}</span>`;
  }
  if (peer.friend === false) return tr`${first} більше не у ваших друзях. Другові з іншого пристрою можна писати, лише коли ви друзі.`;
  return peer.online
    ? tr`${first} поруч — повідомлення дійде за кілька секунд. Відео й аудіо — трохи довше: файл забирається окремо.`
    : tr`${first} — на іншому пристрої. Повідомлення дійде, коли ви будете поруч, або його передасть спільний друг. Відео й аудіо йдуть довше: файл забирається окремо.`;
}

const pendingOf = (m) => (m.out && !m.is_read && PENDING[m.delivery]) || null;

function dialogPreview(d) {
  if (!d.last_message) {
    const saved = draft('group/' + d.id);
    return d.state === 'invited' ? tr`Запрошує ${d.host}` : d.state === 'joining' ? tr('Чекаємо на зв’язок із засновником')
      : saved ? html`<b class="draft_mark">Чернетка</b> ${saved}`
      : d.last ? html`<b>${d.last.name}</b> ${d.last.text}` : tr('Групова розмова');
  }
  const saved = draft(d.peer.id);
  const m = d.last_message;
  return saved ? html`<b class="draft_mark">Чернетка</b> ${saved}` : html`${m.out ? html`<b>Ви</b> ` : ''}${msgSnippet(m)}`;
}

export function bindList(ctx, data, activeId, activeGroup) {
  bindDialogList(ctx, data, activeId, activeGroup, dialogPreview, pendingOf);
}

// Спільне для приватних і групових чатів. Кнопка лежить поза областю
// прокручування і не змінює висоти журналу під час підвантаження історії.
export function messageLog(content, group = false) {
  return html`<div class="im_thread">
    <div class="im_log"${group ? html` role="log" aria-label="Повідомлення групи"` : ''}>${content}</div>
    <button class="im_latest" type="button" hidden aria-label="До останніх повідомлень" title="До останніх повідомлень">
      ${icon('chevron-down', 21)}
    </button>
  </div>`;
}

export function bindLog(ctx) {
  const log = $('.im_log', ctx.el);
  // Поки завантажується нова розмова, попередня ще на екрані.
  // Залишаємо список доступним, але писати старому адресату вже не можна.
  const pane = log.closest('.chat_pane');
  ctx.onLeave(() => { pane.inert = true; });
  const latest = $('.im_latest', ctx.el);
  let atEnd = false;
  let width = log.clientWidth;
  let height = log.clientHeight;
  const update = () => {
    const gap = log.scrollHeight - log.clientHeight - log.scrollTop;
    latest.hidden = gap < 120;
    if (width === log.clientWidth && height === log.clientHeight) atEnd = gap <= 2;
  };
  const jump = () => { log.scrollTop = log.scrollHeight; };
  latest.onclick = jump;
  log.addEventListener('scroll', update);
  if (window.ResizeObserver) {
    const observer = new ResizeObserver(() => {
      // Якщо читаємо кінець розмови, лишаємо його видимим і після зміни розміру вікна.
      if (atEnd && (width !== log.clientWidth || height !== log.clientHeight)) jump();
      width = log.clientWidth;
      height = log.clientHeight;
      update();
    });
    observer.observe(log);
    observer.observe($('.im_rows', log));
    ctx.onLeave(() => observer.disconnect());
  }
  return log;
}

export async function dialogsPage(ctx) {
  setTitle(tr('Повідомлення'));
  const data = await get('/dialogs');
  ctx.render(html`
    <div class="chat_layout">
      ${listPane()}
      <section class="chat_pane">
        <div class="chat_empty">
          <div class="chat_art" aria-hidden="true">${icon('chat', 66)}${icon('heart-fill', 29)}</div>
          <h3>Оберіть розмову</h3>
          <button type="button" class="btn" data-act="im-new">${icon('edit', 18)}Нове повідомлення</button>
        </div>
      </section>
    </div>`);
  bindList(ctx, data, 0);
}

action('im-new', async () => {
  const data = await get(`/users/${me().id}/friends`, { limit: 500 });
  const box = modal({
    title: tr('Нове повідомлення'),
    width: 440,
    body: html`
      <input type="search" class="box_input pick_filter" placeholder="Кому? Почніть вводити ім’я" aria-label="Пошук друга">
      <div class="pick_people">${data.items.length
        ? data.items.map((u) => html`<a class="pick_person" href="#/chat/${u.id}" data-name="${u.name.toLowerCase()}"><img src="${avatarUrl(u)}" alt=""><span>${u.name}</span>${onlineMark(u)}</a>`)
        : html`<div class="empty">Спершу додайте когось у друзі — або відкрийте профіль людини й натисніть «Написати».</div>`}</div>`,
  });
  const filter = $('.pick_filter', box.body);
  filter.oninput = () => {
    const q = filter.value.trim().toLowerCase();
    for (const a of $$('.pick_person', box.body)) a.style.display = !q || a.dataset.name.includes(q) ? '' : 'none';
  };
  box.body.addEventListener('click', (e) => {
    if (e.target.closest('.pick_person')) box.close();
  });
});

/* ---------- Розмова ---------- */

const dayKey = (ts) => new Date(ts * 1000).toDateString();
function dayLabel(ts) {
  const d = new Date(ts * 1000);
  const n = new Date();
  if (d.toDateString() === n.toDateString()) return tr('Сьогодні');
  const y = new Date(n);
  y.setDate(n.getDate() - 1);
  if (d.toDateString() === y.toDateString()) return tr('Вчора');
  return `${d.getDate()} ${MONTHS_GEN[d.getMonth()]}${d.getFullYear() !== n.getFullYear() ? ` ${d.getFullYear()}` : ''}`;
}

const sameGroup = (a, b) => a && b && a.from_id === b.from_id && Math.abs(b.created_at - a.created_at) < 300 && dayKey(a.created_at) === dayKey(b.created_at);

/** Чи відтворить браузер відео як є (AVI, 3GP… спершу перетворює сервер). */
const playableVideo = (url) => /\.(mp4|m4v|mov|webm)$/i.test(url || '');

/** Відео чи аудіо від друга з іншого вузла ще йде окремим файлом. */
const fetchNote = (what) => html`<span class="im_fetch">${icon('download', 16)} ${what} ще завантажується з пристрою друга — з’явиться, коли ви будете поруч</span>`;

function msgVideo(v) {
  if (v.status === 'fetch') {
    return html`<div class="im_video im_video_wait">${v.thumb ? html`<img src="${media(v.thumb)}" alt="">` : ''}${fetchNote(tr('Відео'))}</div>`;
  }
  if (v.status === 'failed' && !playableVideo(v.url)) {
    return html`<div class="im_video im_video_wait">${v.thumb ? html`<img src="${media(v.thumb)}" alt="">` : ''}<span>${icon('info', 16)} Файл пошкоджено — попросіть надіслати ще раз</span></div>`;
  }
  if (v.status === 'queued' && !playableVideo(v.url)) {
    return html`<div class="im_video im_video_wait">${v.thumb ? html`<img src="${media(v.thumb)}" alt="">` : ''}<span>${icon('sparkle', 16)} Відео обробляється…</span></div>`;
  }
  return html`<div class="im_video"><video src="${media(v.url)}" ${v.thumb ? html`poster="${media(v.thumb)}"` : ''} controls preload="metadata" playsinline></video></div>`;
}

/** Аудіофайл з розмови грає в загальному плеєрі (id від’ємний, щоб не плутати з «Музикою»). */
function msgAudio(m) {
  const a = m.media;
  if (a.status === 'fetch') return html`<div class="im_audio im_audio_wait">${icon('music', 18)}<span><b>${a.name || tr('Аудіо')}</b>${fetchNote(tr('Аудіо'))}</span></div>`;
  const track = { id: -m.id, url: a.url, title: a.name || tr('Аудіо'), artist: '', duration: a.duration };
  return html`
    <div class="audio_row im_audio" data-aid="${track.id}">
      <a role="button" tabindex="0" class="ar_play" data-act="play" data-pl="${registerList([track])}" data-idx="0" aria-label="Слухати: ${track.title}">${icon('play', 16, 'i_play')}${icon('pause', 16, 'i_pause')}</a>
      <div class="ar_info"><div class="ar_name"><span class="ar_title">${track.title}</span></div><div class="ar_bar" data-seek="row"><div class="ar_fill"></div></div></div>
      <div class="ar_dur">${a.duration ? fdur(a.duration) : ''}</div>
    </div>`;
}

function quote(reply, peer) {
  return html`<div class="im_quote" data-quote="${reply.id}">${reply.unavailable ? tr('Повідомлення недоступне')
    : html`<b>${reply.out ? tr('Ви') : peer.name}</b> ${reply.text}`}</div>`;
}

function msgFile(m) {
  const a = m.media;
  const offered = !m.out && a.decision === 'offered';
  const save = a.status === 'ready' && (m.out || a.decision === 'accepted');
  const state = a.decision === 'declined' ? tr('Відхилено') : a.status === 'failed' ? tr('Не вдалося отримати')
    : a.status === 'fetch' ? tr('Завантажується, коли є зв’язок') : a.decision === 'offered'
      ? m.out ? tr('Очікує згоди') : tr('Прийняти файл?') : m.out ? tr('Прийнято') : tr('Готово');
  return html`<div class="im_file" data-file="${m.id}">
    <div class="file_desc">${icon('clip', 21)}<span><b dir="auto">${a.name}</b><small>${fsize(a.size)} · ${state}</small></span></div>
    ${offered ? html`<div class="file_buttons">
      <button type="button" class="btn btn_small" data-act="file-accept">Прийняти</button>
      <button type="button" class="btn btn_gray btn_small" data-act="file-decline">Відхилити</button></div>` : ''}
    ${save ? html`<button type="button" class="btn btn_gray btn_small" data-act="file-save" data-name="${a.name}">${icon('download', 15)}Зберегти файл</button>` : ''}
  </div>`;
}

for (const actionName of ['file-accept', 'file-decline']) action(actionName, async (el) => {
  const card = el.closest('.im_file');
  const buttons = $$('button', card);
  buttons.forEach((b) => { b.disabled = true; });
  try {
    const message = await post('/messages/' + card.dataset.file + '/file', { accept: actionName === 'file-accept' });
    if (card.isConnected) emit('message_update', { message });
  } finally {
    buttons.forEach((b) => { b.disabled = false; });
  }
});

action('file-save', (el) => busy(el, async () => {
  const id = el.closest('.im_file').dataset.file;
  const response = await api('/messages/' + id + '/file', { raw: true });
  if (!response.ok) throw Error(tr('Не вдалося отримати файл. Перевірте з’єднання або відкрийте чат знову.'));
  const link = document.createElement('a');
  link.href = URL.createObjectURL(await response.blob());
  link.download = el.dataset.name;
  document.body.append(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(link.href), 60000);
}));

function attachments(m, kind) {
  const parts = [];
  if (!kind && m.photo) parts.push(html`<a href="${media(m.photo)}" target="_blank" rel="noopener" class="im_photo" data-act="photo-zoom" aria-label="Відкрити фото"><img src="${media(m.photo)}" alt="" loading="lazy"></a>`);
  if (m.media && (!kind || kind === m.media.kind)) {
    parts.push(m.media.kind === 'file' ? msgFile(m) : m.media.kind === 'video' ? msgVideo(m.media) : msgAudio(m));
  }
  if (m.video && (!kind || kind === 'video')) parts.push(html`<div class="im_att">${videoAttach(m.video)}</div>`);
  if (m.audio && (!kind || kind === 'audio')) parts.push(html`<div class="im_att">${audioRow(m.audio, { pl: registerList([m.audio]), idx: 0 })}</div>`);
  return parts;
}

function msgBody(m, peer) {
  const parts = attachments(m);
  const channel = parseChannelText(m.text);
  if (channel) parts.push(channelCard(channel));
  else if (m.text) parts.push(html`<span class="im_text">${fmt(m.text)}</span>`);
  if (!parts.length) parts.push(html`<span class="im_text im_gone">Вкладення видалено</span>`);
  if (m.reply) parts.unshift(quote(m.reply, peer));
  return parts;
}

const myReaction = (m) => m.reactions?.find((r) => r.user_id === me().id)?.reaction;
function reactionChips(m, peer) {
  const mine = myReaction(m);
  return REACTIONS.map((emoji) => {
    const people = m.reactions?.filter((r) => r.reaction === emoji);
    if (!people?.length) return '';
    const names = people.map((r) => r.user_id === me().id ? tr('Ви') : peer.name).join(', ');
    return html`<button type="button" class="im_chip" data-emoji="${emoji}" title="${names}"
      aria-pressed="${String(mine === emoji)}" aria-label="${emoji} · ${names}">${emoji}${people.length > 1 ? html`<b>${people.length}</b>` : ''}</button>`;
  });
}

function msgRow(m, peer, prev, next) {
  const author = m.out ? me() : peer;
  const cont = sameGroup(prev, m);
  const contNext = sameGroup(m, next);
  return html`
    ${!prev || dayKey(prev.created_at) !== dayKey(m.created_at) ? html`<div class="im_day"><span>${dayLabel(m.created_at)}</span></div>` : ''}
    <div class="im_msg ${m.out ? 'out' : 'in'}${cont ? ' cont' : ''}${contNext ? ' cont_next' : ''}${!m.is_read ? ' unread' : ''}" data-mid="${m.id}" data-from="${m.from_id}" data-ts="${m.created_at}">
      <a href="#/u/${author.id}" class="im_ava"><img src="${avatarUrl(author)}" alt=""></a>
      <div class="bubble${m.media || m.video || m.audio ? ' has_media' : ''}">
        ${msgBody(m, peer)}
        <span class="im_meta" title="${new Date(m.created_at * 1000).toLocaleString(locale)}">${ftime(m.created_at)}${pendingOf(m)
          ? html`<span class="im_pending" title="${pendingOf(m).text}" aria-label="${pendingOf(m).text}">${icon(pendingOf(m).icon, 13)}</span>`
          : m.out ? html`${icon('check', 14, 'i_one')}${icon('checks', 14, 'i_two')}` : ''}</span>
        <div class="im_chips">${reactionChips(m, peer)}</div>
      </div>
      <button class="im_options" type="button" aria-label="Дії з повідомленням" title="Дії з повідомленням" aria-haspopup="menu">${icon(peer.p2p ? 'more' : 'smile', 18)}</button>
      <a role="button" tabindex="0" class="im_del im_reply_btn" data-act="msg-reply" data-id="${m.id}" title="Відповісти" aria-label="Відповісти">${icon('reply', 16)}</a>
      <a role="button" tabindex="0" class="im_del" data-act="msg-delete" data-id="${m.id}" title="Видалити" aria-label="Видалити повідомлення">${icon('trash', 15)}</a>
    </div>`;
}

const renderAll = (msgs, peer) => html`${msgs.map((m, i) => msgRow(m, peer, msgs[i - 1], msgs[i + 1]))}`;

export async function chatPage(ctx) {
  const peerId = Number(ctx.params.id);
  // За час завантаження історії або пошуку цитати можуть надійти нові повідомлення.
  const arriving = [];
  const stopBuffering = on('message_new', ({ message }) => {
    if (message.peer_id === peerId) arriving.push(message);
  });
  ctx.onLeave(stopBuffering);
  const target = Number(ctx.query.message);
  let data, dialogs, result;
  try {
    [data, dialogs] = await Promise.all([get(`/messages/${peerId}`, { limit: 50, mark_read: 0 }), get('/dialogs')]);
    if (ctx.alive() && target && !data.items.some((m) => m.id === target)) {
      result = await get(`/messages/${peerId}`, { before_id: target + 1, limit: 1, mark_read: 0 });
    }
  } finally {
    stopBuffering();
  }
  if (!ctx.alive()) return;
  const peer = data.peer;
  let msgs = data.items;
  let initialUnread = dialogs.items.find((d) => d.peer.id === peer.id)?.unread;
  setTitle(peer.name);
  let hasMore = data.has_more;

  ctx.render(html`
    <div class="chat_layout has_peer">
      ${listPane()}
      <section class="chat_pane"${dropZone(tr('Відпустіть, щоб прикріпити до повідомлення'),
        { upload: 'im-photo', accept: 'image/*' }, { upload: 'im-video', accept: 'video/*' }, { upload: 'im-audio', accept: 'audio/*' }, { upload: 'im-file' })}>
        <div class="chat_head">
          <a href="#/chat" class="icon_btn chat_back" aria-label="До розмов">${icon('chevron-left', 22)}</a>
          <a href="#/u/${peer.id}" class="chat_peer">
            <span class="ava${peer.online ? ' is_online' : ''}"><img src="${avatarUrl(peer)}" alt=""></span>
            <span style="min-width:0"><span class="chat_peer_name">${peer.name}</span>
              <span class="im_status"><span class="im_seen">${lastSeenText(peer)}</span><span class="im_typing">друкує<i>.</i><i>.</i><i>.</i></span></span></span>
          </a>
          <button type="button" class="icon_btn im_gallery" title="Спільні вкладення" aria-label="Спільні вкладення">${icon('image', 21)}</button>
          ${themeButton()}
          <a role="button" tabindex="0" class="icon_btn" data-act="chat-menu" data-id="${peer.id}" title="Дії з розмовою" aria-label="Дії з розмовою">${icon('more', 20)}</a>
        </div>
        <div class="im_pin" hidden></div>
        ${messageLog(html`
          <div class="im_more_wrap"><a class="im_more" role="button" tabindex="0"${hasMore ? '' : html` hidden`}>Попередні повідомлення</a></div>
          <div class="im_rows">${msgs.length ? renderAll(msgs, peer) : html`<div class="im_empty">Тут почнеться ваша розмова. Напишіть перше повідомлення 👋</div>`}</div>
        `)}
        ${peer.p2p ? html`<div class="im_p2p_note">${icon('wifi', 14)}<span>${p2pNote(peer)}</span></div>` : ''}
        ${result?.items[0]?.id === target ? html`<div class="search_quote">${quote({ ...result.items[0], text: msgSnippet(result.items[0]) }, peer)}
          <a href="#/chat/${peer.id}" aria-label="Закрити результат пошуку">${icon('x', 18)}</a></div>` : ''}
        <form class="im_form" data-form="im-send" data-peer="${peer.id}"${peer.p2p ? ' data-p2p="1"' : ''}>
          <div class="im_context">
            <div class="im_reply"></div>
            <div class="im_attach_preview"></div>
          </div>
          <a role="button" tabindex="0" class="icon_btn im_attach" data-act="im-attach" title="Прикріпити" aria-label="Прикріпити файл">${icon('clip', 22)}</a>
          <div class="im_form_main">
            ${pickerButton()}
            <textarea name="text" rows="1" maxlength="20000" placeholder="Повідомлення…" aria-label="Повідомлення"></textarea>
          </div>
          <button type="button" class="icon_btn im_voice" title="Голосове повідомлення" aria-label="Записати голосове повідомлення">${icon('mic', 21)}</button>
          <button class="im_send" title="Надіслати" aria-label="Надіслати">${icon('send', 20)}</button>
        </form>
      </section>
    </div>`);
  bindList(ctx, dialogs, peer.id);

  bindTheme(ctx, peer.id);
  $('.im_gallery', ctx.el).onclick = () => openGallery(peer, attachments);
  const log = bindLog(ctx);
  const rows = $('.im_rows', ctx.el);
  const form = $('.im_form', ctx.el);
  const ta = $('textarea', form);
  form._peer = peer;
  form._reply = (id) => {
    const m = msgs.find((x) => x.id === id);
    form.replyId = m?.id;
    $('.im_reply', form).innerHTML = m ? String(html`${quote({ ...m, text: msgSnippet(m) }, peer)}
      <button type="button" class="icon_btn" data-act="reply-cancel" aria-label="Скасувати відповідь">${icon('x', 16)}</button>`) : '';
  };
  const key = draftKey(peer.id);
  ta.value = draft(peer.id);
  ta.addEventListener('input', () => {
    try {
      if (ta.value) sessionStorage.setItem(key, ta.value);
      else sessionStorage.removeItem(key);
    } catch {}
  });
  autosize(ta, 200);
  bindPicker(ctx, form, (file, label) => {
    if (attached.has(form)) throw Error(tr('Спочатку приберіть поточне вкладення'));
    attachPhoto(form, { blob: file, name: file.name, label });
  });
  $('.im_voice', form).onclick = () => voice(form).catch(showError);
  ctx.onLeave(() => setAttached(form, null));
  const scrollDown = () => {
    log.scrollTop = log.scrollHeight;
  };
  scrollDown();
  markRows(rows);
  // фото й відео в повідомленнях отримують розмір пізніше — гортаємо вниз ще раз, якщо ми були внизу
  let stick = true;
  log.addEventListener('scroll', () => { stick = log.scrollHeight - log.scrollTop - log.clientHeight < 120; });
  const restick = () => { if (stick) scrollDown(); };
  const pinBar = $('.im_pin', ctx.el);
  let pin;
  function showPin(message) {
    pin = message;
    pinBar.hidden = !pin;
    pinBar.innerHTML = pin ? String(html`<button type="button" class="im_jump">
      ${icon('tack', 19)}<span><b>Закріплено для вас</b><span>${msgSnippet(pin)}</span></span></button>
      <button type="button" class="icon_btn im_unpin" aria-label="Відкріпити" title="Відкріпити">${icon('x', 17)}</button>`) : '';
    restick();
  }
  showPin(data.pin);
  ctx.onLeave(on('message_pin', (event) => {
    if (event.peer_id === peer.id) showPin(event.pin);
  }));
  const setPin = async (id, pinned) => {
    const previous = pin;
    const result = await put(`/messages/${id}/pin`, { pinned });
    if (ctx.alive() && pin === previous) showPin(result.pin);
  };
  pinBar.onclick = (e) => {
    if (!pin) return;
    if (e.target.closest('.im_unpin')) return setPin(pin.id, false).catch(showError);
    const row = $(`[data-mid="${pin.id}"]`, rows);
    if (row) {
      row.scrollIntoView({ block: 'center' });
      row.classList.add('found_message');
      setTimeout(() => row.classList.remove('found_message'), 1800);
    } else {
      const id = pin.id;
      const box = chatModal({ title: tr('Закріплено для вас'), autofocus: false,
        body: html`<div class="im_pinned_body">${msgBody(pin, peer)}</div>`, onClose: () => off() });
      const off = on('message_update', ({ message }) => {
        if (message.id !== id || $('video', box.body)) return;
        $('.im_pinned_body', box.body).innerHTML = String(html`${msgBody(message, peer)}`);
        markRows(box.body);
      });
      markRows(box.body);
    }
  };

  function updateReactions({ id, reactions }) {
    const m = msgs.find((item) => item.id === id);
    if (!m) return;
    const chips = $(`[data-mid="${id}"] .im_chips`, rows);
    m.reactions = reactions;
    if (!chips) return;
    chips.innerHTML = String(html`${reactionChips(m, peer)}`);
    chips.classList.add('im_animate');
    restick();
  }
  ctx.onLeave(on('message_reactions', (event) => {
    if (event.peer_id === peer.id) updateReactions(event);
  }));
  async function react(m, emoji) {
    const previous = m.reactions;
    const result = await put(`/messages/${m.id}/reaction`, { reaction: myReaction(m) === emoji ? null : emoji });
    if (ctx.alive() && m.reactions === previous) updateReactions(result);
  }
  let lastMenu;
  ctx.onLeave(() => lastMenu?.close());
  rows.addEventListener('click', (e) => {
    const el = e.target.closest('.im_options, .im_chip');
    if (!el) return;
    const row = el.closest('.im_msg');
    const m = msgs.find((item) => item.id === Number(row.dataset.mid));
    if (!m) return;
    if (el.dataset.emoji) return react(m, el.dataset.emoji).catch(showError);
    const pinned = m.id === pin?.id;
    const head = peer.p2p ? '' : html`<div class="im_picker">${REACTIONS.map((emoji) => html`
      <button type="button" data-emoji="${emoji}" aria-pressed="${String(myReaction(m) === emoji)}">${emoji}</button>`)}</div>`;
    const menu = popover(el, [
      { text: tr('Відповісти'), icon: 'reply', onClick: () => $('.im_reply_btn', row).click() },
      { text: pinned ? tr('Відкріпити') : tr('Закріпити для себе'), icon: 'tack', onClick: () => setPin(m.id, !pinned) },
      { text: tr('Видалити у себе'), icon: 'trash', danger: true, onClick: () => $('[data-act="msg-delete"]', row).click() },
    ], { head, align: m.out ? 'left' : 'right' });
    lastMenu = menu;
    if (menu) for (const b of $$('[data-emoji]', menu.el)) b.onclick = () => {
      menu.close();
      el.focus({ preventScroll: true });
      react(m, b.dataset.emoji).catch(showError);
    };
  });
  rows.addEventListener('load', restick, true);
  rows.addEventListener('loadedmetadata', restick, true);
  if (target) {
    const found = $(`[data-mid="${target}"]`, rows);
    if (found) {
      found.classList.add('found_message');
      stick = false;
      found.scrollIntoView({ block: 'center' });
    }
  }
  if (!touch) ta.focus({ preventScroll: true });

  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.isComposing && !e.shiftKey && !e.ctrlKey && !e.metaKey && !touch) {
      e.preventDefault();
      form.requestSubmit();
    }
  });
  let lastTyping = 0;
  ta.addEventListener('input', () => {
    const t = Date.now();
    if (t - lastTyping > 3000 && ta.value.trim()) {
      lastTyping = t;
      wsSend({ type: 'typing', to: peer.id });
    }
  });

  /** Намалювати показане наново; бульбашки файлів, що саме надсилаються, лишаються в кінці. */
  const redraw = () => {
    const sending = $$('.im_msg.pending', rows);
    rows.innerHTML = String(renderAll(msgs, peer));
    rows.append(...sending);
    $('.im_more', ctx.el).hidden = !hasMore;
    markRows(rows);
  };
  const append = (m) => {
    if ($(`[data-mid="${m.id}"]`, rows)) return;
    $('.im_empty', rows)?.remove();
    const atBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
    const prev = msgs[msgs.length - 1];
    msgs.push(m);
    // попереднє повідомлення тепер має продовження
    if (sameGroup(prev, m)) $(`[data-mid="${prev.id}"]`, rows)?.classList.add('cont_next');
    const frag = document.createElement('template');
    frag.innerHTML = String(msgRow(m, peer, prev, null));
    const pend = $('.im_msg.pending', rows);
    if (pend) pend.before(frag.content);
    else rows.appendChild(frag.content);
    markRows(rows);
    if (atBottom || m.out) scrollDown();
  };
  form._append = append;
  /** Повідомлення видалено: прибираємо й зі списку, інакше «Попередні повідомлення» перемалювали б його знову. */
  form._remove = (id) => {
    if (pin?.id === id) showPin(null);
    const i = msgs.findIndex((x) => x.id === id);
    if (i < 0) return;
    msgs.splice(i, 1);
    if (form.replyId === id) form._reply();
    for (const m of msgs) if (m.reply?.id === id) m.reply = { unavailable: true };
    for (const el of $$(`[data-quote="${id}"]`, rows)) el.textContent = tr('Повідомлення недоступне');
    const prev = msgs[i - 1];
    const next = msgs[i];
    const joined = !!sameGroup(prev, next);
    if (prev) $(`[data-mid="${prev.id}"]`, rows)?.classList.toggle('cont_next', joined);
    if (next) $(`[data-mid="${next.id}"]`, rows)?.classList.toggle('cont', joined);
  };

  /** Тимчасова бульбашка з прогресом, поки великий файл їде на сервер. */
  form._pending = (a, text) => {
    $('.im_empty', rows)?.remove();
    const el = document.createElement('div');
    el.className = 'im_msg out pending';
    el.innerHTML = String(html`
      <div class="bubble"><div class="im_upload">
        <div class="im_upload_name">${icon(a.kind === 'file' ? 'clip' : a.kind === 'video' ? 'video' : 'music', 18)}<span>${a.name}</span></div>
        <div class="progress"><div class="progress_fill"></div></div>
        <small>Надсилаємо…</small>
      </div>${text ? html`<span class="im_text">${fmt(text)}</span>` : ''}</div>`);
    rows.appendChild(el);
    scrollDown();
    const fill = $('.progress_fill', el);
    const info = $('small', el);
    return {
      set(f) {
        fill.style.width = `${Math.round(f * 100)}%`;
        info.textContent = tr`${fsize(a.file.size * f)} з ${fsize(a.file.size)}`;
      },
      remove: () => el.remove(),
      fail(msg) {
        el.classList.add('failed');
        info.textContent = tr`Не надіслано: ${msg}`;
        const x = document.createElement('a');
        x.className = 'im_upload_x';
        x.setAttribute('role', 'button');
        x.setAttribute('aria-label', tr('Прибрати'));
        x.innerHTML = String(icon('x', 14));
        x.onclick = () => el.remove();
        $('.im_upload', el).appendChild(x);
      },
    };
  };

  function showRead(out, through, ids) {
    // На різних вузлах порядок доставки відрізняється. Квитанція стосується конкретних повідомлень.
    const exact = ids && new Set(ids);
    if (!out && !exact) initialUnread = 0;
    for (const m of msgs) {
      if (m.out !== out || m.is_read || m.id > through || (exact && !exact.has(m.id))) continue;
      m.is_read = true;
      $(`[data-mid="${m.id}"]`, rows)?.classList.remove('unread');
    }
  }
  const markRead = debounce(async () => {
    if (!ctx.alive() || document.visibilityState !== 'visible' || !msgs.length) return;
    const through = msgs.at(-1).id;
    try {
      await post(`/messages/${peer.id}/read`, { through });
      if (ctx.alive()) showRead(false, through);
    } catch {} // повторимо після відновлення зв’язку
  }, 300);

  for (const message of arriving) append(message);
  arriving.length = 0;

  ctx.onLeave(on('message_new', ({ message }) => {
    if (message.peer_id !== peer.id) return;
    append(message);
    if (!message.out) {
      $('.im_typing', ctx.el)?.classList.remove('on');
      if (document.visibilityState === 'visible') markRead();
    }
  }));
  // сервер дотиснув відео чи аудіо — оновлюємо бульбашку (якщо його саме не дивляться)
  const update = (message) => {
    if (pin?.id === message.id) pin = message;
    const i = msgs.findIndex((x) => x.id === message.id);
    if (i < 0) return;
    message = { ...message, reactions: msgs[i].reactions, is_read: message.is_read || msgs[i].is_read };
    msgs[i] = message;
    const old = $(`[data-mid="${message.id}"]`, rows);
    if (!old) return;
    old.classList.toggle('unread', !message.is_read);
    const playing = $('video', old);
    if (playing && !playing.paused) return;
    const tpl = document.createElement('template');
    tpl.innerHTML = String(msgRow(message, peer, msgs[i - 1], msgs[i + 1]));
    const fresh = tpl.content.querySelector('.im_msg');
    fresh.className = old.className;
    old.replaceWith(fresh);
    markRows(rows);
  };
  ctx.onLeave(on('message_update', ({ message }) => {
    if (message.peer_id === peer.id) update(message);
  }));

  /** Поки зв’язку не було, події не доходили: добираємо пропущене й звіряємо показане з тим, що на сервері. */
  const catchUp = async () => {
    const latest = await get(`/messages/${peer.id}`, { limit: 50, mark_read: 0 });
    if (!ctx.alive()) return;
    if (latest.pin?.id !== pin?.id) showPin(latest.pin);
    const { items } = latest;
    const first = items[0]?.id;
    const last = items.at(-1)?.id;
    const known = new Map(items.map((m) => [m.id, m]));
    const same = (a, b) => JSON.stringify({ ...a, reactions: 0, is_read: 0 }) === JSON.stringify({ ...b, reactions: 0, is_read: 0 });
    for (const m of [...msgs]) {
      const now = known.get(m.id);
      const row = $(`[data-mid="${m.id}"]`, rows);
      if (!now) {
        // сервер віддав цей проміжок уже без нього — видалили на іншому пристрої
        if (m.id > first && m.id < last) {
          form._remove(m.id);
          row?.remove();
        }
        continue;
      }
      if (now.is_read && !m.is_read) {
        m.is_read = now.is_read;
        row?.classList.remove('unread');
      }
      if (JSON.stringify(now.reactions) !== JSON.stringify(m.reactions)) updateReactions(now);
      if (!same(now, m)) update(now);
    }
    const missed = items.filter((m) => !msgs.some((x) => x.id === m.id));
    if (items.some((m) => !m.out && !m.is_read)) markRead();
    if (!missed.length) return;
    const end = msgs.at(-1)?.id || 0;
    if (first > end && latest.has_more) {
      // пропущено більше, ніж уміщує сторінка: між показаним і новим була б дірка — показуємо останнє
      msgs = items;
      hasMore = true;
      redraw();
      scrollDown();
    } else if (missed[0].id > end) missed.forEach(append);
    else {
      msgs = [...msgs, ...missed].sort((a, b) => a.id - b.id);
      redraw();
      restick();
    }
  };
  ctx.onLeave(on('hello', () => catchUp().catch(() => {})));
  ctx.onLeave(on('messages_read', ({ peer_id: pid, reader_id: reader, through = Infinity, ids }) => {
    if (pid === peer.id) showRead(reader === peer.id, through, ids);
  }));
  let typingTimer;
  ctx.onLeave(on('typing', ({ from_id: from }) => {
    if (from !== peer.id) return;
    const el = $('.im_typing', ctx.el);
    el.classList.add('on');
    clearTimeout(typingTimer);
    typingTimer = setTimeout(() => el.classList.remove('on'), 5000);
  }));
  const onVisible = () => {
    if (document.visibilityState === 'visible' && (initialUnread || $('.im_msg.in.unread', rows))) markRead();
  };
  document.addEventListener('visibilitychange', onVisible);
  ctx.onLeave(() => document.removeEventListener('visibilitychange', onVisible));
  onVisible();

  $('.im_more_wrap', ctx.el).addEventListener('click', async (e) => {
    const a = e.target.closest('.im_more');
    if (!a) return;
    await busy(a, async () => {
      // показаного могло й не лишитися (усе видалили) — тоді беремо найновіше
      const older = await get(`/messages/${peer.id}`, { before_id: msgs[0]?.id, limit: 50, mark_read: 0 });
      if (!ctx.alive()) return;
      const h = log.scrollHeight;
      const known = new Set(msgs.map((m) => m.id));
      msgs = [...older.items.filter((m) => !known.has(m.id)), ...msgs];
      hasMore = older.has_more;
      redraw();
      log.scrollTop = log.scrollHeight - h;
    });
  });
}

/* ---------- Вкладення ---------- */

const attached = new WeakMap();
const chatForm = () => $('.im_form');

async function voice(form) {
  if (attached.has(form)) throw Error(tr('Спочатку приберіть поточне вкладення'));
  return recordVoice(form, (a) => {
    checkSize(a.file, 'audio');
    setAttached(form, a);
  });
}

function attachPhoto(form, img) {
  checkSize(img.blob, 'photo');
  if (!img.blob.size) throw Error(tr('Виберіть непорожнє зображення'));
  setAttached(form, { kind: 'photo', ...img, preview: URL.createObjectURL(img.blob) });
}

action('im-crop', (el) => {
  const form = el.closest('form');
  const photo = attached.get(form);
  editPhoto(photo, (img) => {
    if (attached.get(form) === photo) attachPhoto(form, img);
  });
});

function setAttached(form, a) {
  const prev = attached.get(form);
  if (prev && prev.preview) URL.revokeObjectURL(prev.preview);
  if (a) attached.set(form, a);
  else attached.delete(form);
  renderAttached(form);
}

function renderAttached(form) {
  const box = $('.im_attach_preview', form);
  const a = attached.get(form);
  if (!a) {
    box.innerHTML = '';
    return;
  }
  const x = html`<a role="button" tabindex="0" data-act="im-attach-remove" aria-label="Прибрати вкладення">${icon('x', 12)}</a>`;
  if (a.kind === 'photo') {
    const gif = a.blob.type === 'image/gif';
    const kind = a.label || (gif ? 'GIF' : tr('Фото'));
    const crop = !gif && !a.label;
    box.innerHTML = String(html`<span class="att_preview att_preview_media im_picture">
      <img src="${a.preview}" alt="${kind}">
      <span><b>${kind}</b><small>${fsize(a.blob.size)}</small></span>
      ${crop ? html`<button type="button" class="im_crop" data-act="im-crop" aria-label="Кадрувати фото">${icon('zoom', 18)}<span>Кадрувати</span></button>` : ''}
      ${x}</span>`);
    return;
  }
  const isVideo = a.kind === 'video' || a.kind === 'lib_video';
  const label = a.file ? `${a.name} · ${fsize(a.file.size)}` : a.name;
  box.innerHTML = String(html`
    <span class="att_preview att_preview_text att_preview_media">
      ${a.preview ? html`<img src="${a.preview}" alt="">` : html`<span class="att_ico">${icon(a.kind === 'file' ? 'clip' : isVideo ? 'video' : 'music', 20)}</span>`}
      <span>${label}</span>${x}
    </span>`);
}

/** Перевірка розміру до відправлення — щоб не чекати, поки гігабайт доїде й отримає відмову. */
function checkSize(file, kind) {
  const limit = window.SERVER_INFO?.limits?.[`${kind}_mb`];
  if (limit && file.size > limit * 1024 * 1024) throw new Error(tr`Файл завеликий: можна до ${limit >= 1024 ? tr`${(limit / 1024).toFixed(0)} ГБ` : tr`${limit} МБ`}`);
}

action('im-attach', (el) => {
  const form = el.closest('form');
  popover(el, [
    { text: tr('Голосове повідомлення'), icon: 'mic', onClick: () => voice(form) },
    { text: tr('Файл із пристрою'), icon: 'clip', upload: 'im-file' },
    { text: tr('Фото з пристрою'), icon: 'image', upload: 'im-photo', accept: 'image/*' },
    { text: tr('Відео з пристрою'), icon: 'video', upload: 'im-video', accept: 'video/*' },
    { text: tr('Аудіо з пристрою'), icon: 'music', upload: 'im-audio', accept: 'audio/*' },
    'sep',
    { text: tr('Моє відео'), icon: 'album', onClick: async () => {
      const v = await pickMyVideo(tr('Надіслати відео'));
      if (v) setAttached(form, { kind: 'lib_video', item: v, name: v.title, preview: null });
    } },
    { text: tr('Моя музика'), icon: 'playlist', onClick: async () => {
      const a = await pickMyAudio(tr('Надіслати трек'));
      if (a) setAttached(form, { kind: 'lib_audio', item: a, name: a.artist ? `${a.artist} – ${a.title}` : a.title });
    } },
  ], { align: 'left' });
});

uploadHandler('im-file', ([file]) => {
  const form = chatForm();
  if (!form) return;
  checkSize(file, 'file');
  if (!file.size) throw Error(tr('Виберіть непорожній файл'));
  setAttached(form, { kind: 'file', file, name: file.name });
  $('textarea', form).focus();
});

uploadHandler('im-photo', async ([file]) => {
  const form = chatForm();
  const previous = attached.get(form);
  const img = await prepareImage(file, 2048);
  if (form?.isConnected && form === chatForm() && previous === attached.get(form)) attachPhoto(form, img);
});

uploadHandler('im-video', async ([file]) => {
  const form = chatForm();
  checkSize(file, 'video');
  const a = { kind: 'video', file, name: file.name.replace(/\.[^.]+$/, '') || tr('Відео'), duration: 0, thumb: null };
  // обкладинку й тривалість знімаємо у фоні; якщо браузер не вміє цей формат — це зробить сервер
  a.ready = videoThumb(file).then((t) => {
    a.thumb = t.blob;
    a.duration = t.duration;
    if (t.blob && attached.get(form) === a) {
      a.preview = URL.createObjectURL(t.blob);
      renderAttached(form);
    }
  });
  setAttached(form, a);
  $('textarea', form).focus();
});

uploadHandler('im-audio', async ([file]) => {
  const form = chatForm();
  checkSize(file, 'audio');
  const previous = attached.get(form);
  const meta = await audioMeta(file);
  if (!form?.isConnected || form !== chatForm() || previous !== attached.get(form)) return;
  const name = meta.artist ? `${meta.artist} – ${meta.title}` : meta.title || file.name;
  setAttached(form, { kind: 'audio', file, name, duration: meta.duration || 0 });
  $('textarea', form).focus();
});

action('im-attach-remove', (el) => setAttached(el.closest('form'), null));

/** Відео чи аудіо з пристрою: вантажиться у фоні, а писати можна далі. */
async function sendFile(form, a, text, replyId) {
  const pending = form._pending(a, text);
  try {
    await a.ready;
    const fd = new FormData();
    fd.append('text', text);
    if (replyId) fd.append('reply_id', replyId);
    fd.append('duration', a.duration || 0);
    if (a.kind === 'file') {
      fd.append('file', a.file, a.file.name);
    } else if (a.kind === 'video') {
      if (a.thumb) fd.append('thumb', a.thumb, 'thumb.jpg');
      fd.append('video', a.file, a.file.name);
    } else {
      fd.append('name', a.name);
      fd.append('audio', a.file, a.file.name);
    }
    const m = await upload(`/messages/${form.dataset.peer}`, fd, (f) => pending.set(f));
    pending.remove();
    form._append(m);
  } catch (e) {
    pending.fail(e.message);
    showError(e);
  }
}

formHandler('im-send', async (form) => {
  const ta = $('textarea', form);
  const text = ta.value.trim();
  const a = attached.get(form);
  const btn = $('.im_send', form);
  if (!text && !a) return ta.focus();
  if (btn.classList.contains('busy')) return undefined; // попереднє ще надсилається: набране лишається в полі
  // поле звільняємо одразу: поки сервер відповідає, людина вже пише наступне — і відповідь його не зітре
  const replyId = form.replyId;
  const clear = () => {
    form._reply();
    ta.value = '';
    ta.dispatchEvent(new Event('input'));
    attached.delete(form);
    renderAttached(form);
  };
  const done = () => {
    if (a?.preview) URL.revokeObjectURL(a.preview);
  };
  if (a && ['video', 'audio', 'file'].includes(a.kind)) {
    clear();
    done();
    sendFile(form, a, text, replyId);
    ta.focus();
    return undefined;
  }
  clear();
  ta.focus();
  try {
    await busy(btn, async () => {
      const url = `/messages/${form.dataset.peer}`;
      let m;
      if (a && a.kind === 'photo') {
        const fd = new FormData();
        fd.append('text', text);
        if (replyId) fd.append('reply_id', replyId);
        fd.append('photo', a.blob, a.name);
        m = await upload(url, fd);
      } else if (a && a.kind === 'lib_video') m = await post(url, { reply_id: replyId, text, video_id: a.item.id });
      else if (a && a.kind === 'lib_audio') m = await post(url, { reply_id: replyId, text, audio_id: a.item.id });
      else m = await post(url, { reply_id: replyId, text });
      done();
      form._append(m);
    });
  } catch (e) {
    // не надіслалося — повертаємо текст і вкладення, якщо людина ще не почала нове
    if (!form.isConnected) {
      done();
      return;
    }
    if (!ta.value.trim()) {
      if (!form.replyId) form._reply(replyId);
      ta.value = text;
      ta.dispatchEvent(new Event('input'));
    }
    if (a && !attached.get(form)) setAttached(form, a);
    else done();
    throw e;
  }
  return undefined;
});

action('msg-reply', (el) => {
  const form = chatForm();
  form._reply(Number(el.dataset.id));
  $('textarea', form).focus();
});
action('reply-cancel', () => chatForm()._reply());

action('msg-delete', async (el) => {
  await del(`/messages/${el.dataset.id}`);
  chatForm()?._remove?.(Number(el.dataset.id));
  const row = el.closest('.im_msg');
  row.classList.add('deleted');
  setTimeout(() => row.remove(), 250);
});

action('chat-menu', (el) => {
  popover(el, [
    { text: tr('Профіль'), icon: 'user', href: `#/u/${el.dataset.id}` },
    { text: tr('Видалити розмову'), icon: 'trash', danger: true, onClick: async () => {
      if (!(await confirmBox(tr('Видалити всю розмову? У співрозмовника вона залишиться.'), { ok: tr('Видалити') }))) return;
      await del(`/dialogs/${el.dataset.id}`);
      try { sessionStorage.removeItem(draftKey(Number(el.dataset.id))); } catch {}
      go('/chat');
    } },
  ]);
});

