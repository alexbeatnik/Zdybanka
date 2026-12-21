// Дописи: картки, вкладення, коментарі, «Подобається», «Поділитися».
import './photo-viewer.js';
import { reload } from '../router.js';
import { get, put, post, del, media } from '../api.js';
import {
  html, raw, $, $$, toNode, fmt, fdate, avatar, avatarUrl, ownerLink, userLink, action, formHandler, busy, autosize, confirmBox,
  modal, toast, emptyState, loader, pl, fdur, showError, g, popover,
} from '../ui.js';
import { REACTIONS } from '../reactions.js';
import { icon } from '../icons.js';
import { registerList, audioRow } from '../player.js';
import { postForm, bindPostEditor } from './post-editor.js';
import { me } from '../state.js';
import { shareChannel } from './channel.js';
import { tr } from '../i18n.js';

/** «https://t.me/<канал>/<пост>» → «<канал>». */
const channelOf = (source) => (source || '').match(/^https:\/\/t\.me\/([^/]+)/)?.[1] || '';

const touch = matchMedia('(pointer: coarse)').matches;

/* ---------- Відображення ---------- */

export function renderComment(c) {
  return html`
    <div class="comment" id="comment${c.id}" data-cid="${c.id}">
      ${avatar(c.author, 'xs')}
      <div class="comment_body">
        <div class="comment_bubble">
          <div class="comment_head">${userLink(c.author)}<span class="comment_date">${fdate(c.created_at)}</span></div>
          <div class="comment_text">${fmt(c.text)}</div>
        </div>
        <div class="comment_foot">
          ${c.author.id !== me().id ? html`<button type="button" data-act="comment-reply" data-name="${c.author.first_name}" data-uid="${c.author.id}">${icon('reply', 14)}Відповісти</button>` : ''}
          ${c.can_delete ? html`<button type="button" data-act="comment-delete" data-id="${c.id}">Видалити</button>` : ''}
        </div>
      </div>
    </div>`;
}

const COMMENT_PREVIEW = 3;

/** Блок коментарів для post/photo/video. */
export function commentsBlock({ type, id, comments = [], total = comments.length, open = false }) {
  const partial = total > comments.length;
  return html`
    <div class="comments${!total && !open ? ' comments_empty' : ''}" data-type="${type}" data-id="${id}" data-total="${total}">
      ${type === 'post' ? html`<button type="button" class="comments_more" data-act="comments-all"
        aria-expanded="${String(!partial && total > COMMENT_PREVIEW)}"${total <= COMMENT_PREVIEW && !partial ? raw(' hidden') : ''}>${discussionLabel(total, !partial)}</button>` : ''}
      <div class="comments_list">${comments.map(renderComment)}</div>
      ${type === 'post' ? html`<button type="button" class="comments_fold" data-act="comments-fold"
        ${partial || total <= 2 * COMMENT_PREVIEW ? raw('hidden') : ''}>${icon('chevron-up', 16)}До останніх коментарів</button>` : ''}
      <form class="comment_form" data-form="comment">
        <img class="comment_form_ava" src="${avatarUrl(me())}" alt="">
        <div class="comment_form_main">
          <div class="comment_reply" hidden></div>
          <textarea name="text" rows="1" maxlength="4000" placeholder="Написати коментар…" aria-label="Написати коментар"></textarea>
          <input type="hidden" name="reply_to_user" value="">
          <button type="button" class="comment_emoji" data-act="text-emoji" aria-label="Емодзі для коментаря" aria-haspopup="menu" title="Емодзі">${icon('smile', 20)}</button>
          <button class="comment_send" title="Надіслати коментар" aria-label="Надіслати коментар">${icon('send', 18)}</button>
        </div>
      </form>
    </div>`;
}

// кінець тексту поста з відео з Telegram (так його записує сервер, server/src/telegram.js — VIDEO_MARK):
// замість напису — обкладинка з кнопкою «Дивитися», відео грає тут же
const TG_VIDEO = '▶ Відео — дивіться в Telegram'; // i18n-skip
// і допис самими фото, які ще не завантажено (там само — PHOTO_LATER, PHOTO_TG)
const TG_PHOTO = {
  '📷 Фото завантажиться через Wi‑Fi': // i18n-skip
    tr('📷 Фото завантажиться через Wi‑Fi'),
  '📷 Фото — дивіться в Telegram': // i18n-skip
    tr('📷 Фото — дивіться в Telegram'),
};
const tgVideoOf = (p) => !!p.source && typeof p.text === 'string' && p.text.endsWith(TG_VIDEO);

const textOf = (p) => (tgVideoOf(p) ? p.text.slice(0, -TG_VIDEO.length).trimEnd() : (p.source && TG_PHOTO[p.text]) || p.text);

// У переглядачі доступні також кадри поза колажем. Завантажуємо їх лише при відкритті.
function photoCollage(photos) {
  const count = photos.length;
  const portrait = photos[0].height > photos[0].width;
  return html`<div class="post_gallery gallery_${Math.min(5, count)}${portrait ? ' portrait_first' : ''}">
    ${photos.map((ph, i) => {
      const url = media(ph.url);
      const extra = i === 4 && count > 5 ? count - 5 : 0;
      return html`<a href="${ph.id ? `#/photo/${ph.id}` : url}" data-act="photo-zoom" data-caption="${ph.caption}"
        ${i >= 5 ? html`hidden data-src="${url}"` : ''}>
        ${i < 5 ? html`<img src="${url}" alt="Фото ${i + 1} з ${count}" loading="lazy">` : ''}
        ${i === 0 ? html`<span class="gallery_count" aria-hidden="true">${icon('album', 15)}${count}</span>` : ''}
        ${extra ? html`<span class="gallery_extra">+${extra}</span>` : ''}
      </a>`;
    })}
  </div>`;
}

function attachments(p, tgVideo = false) {
  const out = [];
  if (tgVideo) {
    out.push(html`<a href="${p.source}" target="_blank" rel="noopener" class="att_photo tg_video" data-act="tg-video" data-id="${p.id}" title="Дивитися відео" aria-label="Дивитися відео">
      ${p.photo ? html`<img src="${media(p.photo.url)}" alt="" loading="lazy">` : html`<span class="no_thumb"></span>`}<span class="play_ico"></span></a>`);
    out.push(html`<div class="tg_video_tools"><button type="button" class="btn btn_gray btn_small" data-act="tg-video-add" data-id="${p.id}" title="Зберегти собі копію цього відео — воно лишиться, навіть коли пост зникне з «Новин»">${icon('plus', 16)}До моїх відео</button></div>`);
  }
  // Зберігаємо порядок галереї допису, незалежно від порядку фото в альбомі.
  else if (p.photos?.length > 1) out.push(photoCollage(p.photos));
  else if (p.photo && p.source) out.push(html`<a href="${media(p.photo.url)}" class="att_photo" data-act="photo-zoom" data-link="${p.source}" aria-label="Відкрити фото"><img src="${media(p.photo.url)}" alt="" loading="lazy"></a>`);
  else if (p.photo) out.push(html`<a href="${p.photo.id ? `#/photo/${p.photo.id}` : media(p.photo.url)}" class="att_photo" data-act="photo-zoom" data-caption="${p.photo.caption}" aria-label="Відкрити фото"><img src="${media(p.photo.url)}" alt="${p.photo.caption || tr('Фото допису')}" loading="lazy"><span class="gallery_expand">${icon('expand', 18)}</span></a>`);
  if (p.video) out.push(videoAttach(p.video));
  if (p.audio) out.push(audioRow(p.audio, { pl: registerList([p.audio]), idx: 0 }));
  return out.length ? html`<div class="post_atts">${out}</div>` : '';
}

export function videoAttach(v) {
  return html`
    <a href="#/video/${v.id}" class="att_video">
      <span class="att_video_thumb">${v.thumb ? html`<img src="${media(v.thumb)}" alt="" loading="lazy">` : html`<span class="no_thumb"></span>`}
        <span class="play_ico"></span>${v.duration ? html`<span class="video_dur">${fdur(v.duration)}</span>` : ''}
        ${v.status === 'fetch' ? html`<span class="video_badge" title="${v.ask ? tr('Відео ще на пристрої друга — відкрийте його, щоб завантажити') : v.held ? tr('Відео не вмістилося на цьому пристрої — відкрийте його, щоб завантажити') : v.remote ? tr('Відео завантажиться з пристрою друга, коли ви будете поруч') : tr('Відео завантажиться з іншого вашого пристрою, коли пристрої будуть поруч')}">${icon('download', 12)}${v.held && !v.ask ? tr('не вмістилося') : v.remote ? tr('ще в друга') : tr('ще на іншому пристрої')}</span>` : ''}</span>
      <span class="att_video_title">${v.title}</span>
    </a>`;
}

function postText(text) {
  if (!text) return '';
  if (text.length > 700) {
    const cut = text.lastIndexOf(' ', 500) > 300 ? text.lastIndexOf(' ', 500) : 500;
    return html`<div class="post_text"><span class="text_short">${fmt(text.slice(0, cut))}… <a role="button" tabindex="0" data-act="expand-text">Показати повністю</a></span><span class="text_full">${fmt(text)} <a role="button" tabindex="0" data-act="expand-text">Згорнути</a></span></div>`;
  }
  return html`<div class="post_text">${fmt(text)}</div>`;
}

export function renderPost(p, { context = 'wall' } = {}) {
  const onOtherWall = p.owner && !p.as_owner && !(p.owner.type === 'user' && p.owner.id === p.author.id);
  const who = p.as_owner ? p.owner : p.author;
  // «→ власник стіни»: на чужій стіні людини й у стрічці
  const showOwner = onOtherWall && (context !== 'wall' || p.owner.type === 'user');
  let repost = '';
  if (p.repost) {
    const r = p.repost;
    const who = r.deleted || r.hidden ? null : r.owner.type === 'community' ? r.owner : r.author;
    repost = r.deleted || r.hidden
      ? html`<div class="repost repost_deleted">${r.hidden ? tr('Допис бачать лише друзі автора.') : tr('Допис видалено.')}</div>`
      : html`<div class="repost">
          <div class="repost_head">${avatar(who, 'xs')}
            <div><div class="post_names">${ownerLink(who)}</div><div class="post_meta"><a href="#/post/${r.id}">${fdate(r.created_at)}</a></div></div>
          </div>
          ${postText(textOf(r))}${attachments(r, tgVideoOf(r))}
        </div>`;
  }
  return html`
    <article class="post" id="post${p.id}" data-post="${p.id}">
      <div class="post_head">
        ${avatar(who, 's', { online: !p.as_owner })}
        <div class="post_who">
          <div class="post_names">
            ${p.as_owner ? ownerLink(p.owner, 'post_author') : userLink(p.author, 'post_author')}
            ${showOwner ? html`${icon('chevron-right', 14)}${ownerLink(p.owner)}` : ''}
            ${p.pinned ? html`<span class="pinned_label">${icon('pin', 14)}Закріплено</span>` : ''}
            ${p.repost ? html`<span class="post_shared">${g(p.author, tr('поділився'), tr('поділилася'))} дописом</span>` : ''}
          </div>
          <div class="post_meta"><a href="#/post/${p.id}">${fdate(p.created_at)}</a>${p.source ? html` · <a href="${p.source}" target="_blank" rel="noopener" class="post_source" title="Відкрити в Telegram">${icon('send', 12)}Telegram</a>` : ''}</div>
        </div>
        <a role="button" tabindex="0" class="icon_btn small" data-act="post-menu" data-id="${p.id}"${context === 'wall' && p.owner_type === 'user' && p.owner_id === me().id ? html` data-pin="${Number(p.pinned)}"` : ''}${p.can_delete ? raw(' data-del="1"') : ''}${p.source ? html` data-source="${p.source}" data-channel="${channelOf(p.source)}" data-channel-name="${p.owner?.name || ''}"` : ''} title="Дії з дописом" aria-label="Дії з дописом">${icon('more', 18)}</a>
      </div>
      ${postText(textOf(p))}
      ${attachments(p, tgVideoOf(p))}
      ${repost}
      ${context === 'saved' ? html`<button type="button" class="saved_assign" data-collection="${p.collection_id || 0}" title="Перемістити закладку">
        ${icon('folder', 16)}<span>${p.collection_title || tr('До колекції')}</span>${icon('chevron-right', 15)}</button>` : ''}
      <div class="post_actions">
        <div class="post_likes">
          ${likeButton('post', p.id, p.likes, p.liked, p.reaction)}
          <button class="act_btn reactions" title="Обрати реакцію" type="button" data-act="react" data-id="${p.id}"
            data-counts="${reactionCounts(p)}" aria-label="Обрати реакцію" aria-haspopup="menu">${reactionText(p)}</button>
        </div>
        <a role="button" tabindex="0" class="act_btn" data-act="comment-open" title="Коментувати" aria-label="Коментувати">${icon('comment', 20)}<span>Коментувати</span><b>${p.comments_count || ''}</b></a>
        <a role="button" tabindex="0" class="act_btn share_btn" data-act="repost" data-id="${p.id}" title="Поділитися дописом" aria-label="Поділитися дописом">${icon('share', 20)}<span>Поділитися</span><b>${p.reposts || ''}</b></a>
        <button type="button" class="act_btn bookmark" data-act="bookmark" data-id="${p.id}" aria-pressed="${String(!!p.bookmarked)}" aria-label="Закладка" title="Закладка">${icon('bookmark', 19)}</button>
      </div>
      ${commentsBlock({ type: 'post', id: p.id, comments: p.comments, total: p.comments_count })}
    </article>`;
}

export function likeButton(type, id, likes, liked, reaction = '') {
  const label = reactionLabel(reaction);
  return html`<a role="button" tabindex="0" class="act_btn like_btn${liked ? ' liked' : ''}" data-act="like" data-reaction="${reaction}" data-type="${type}" data-id="${id}" title="${label}" aria-label="${label}" aria-pressed="${liked ? 'true' : 'false'}">${icon('heart', 20, 'i_off')}<span class="i_on">${myReaction(reaction)}</span><b class="like_count">${likes || ''}</b></a>`;
}

function postPreview({ text, photos, video, audio }) {
  return html`${postText(text.trim())}${attachments({ photos, photo: photos[0], video })}
    ${audio ? html`<div class="post_track">${icon('music', 18)}${audio.artist} – ${audio.title}</div>` : ''}`;
}

const feedModes = [
  ['all', tr('Усі'), 'rows', tr('Усі дописи')],
  ['friends', tr('Друзі'), 'users', tr('Друзі у стрічці')],
  ['media', tr('Медіа'), 'image', tr('Медіа у стрічці')],
  ['mine', tr('Мої'), 'user', tr('Мої дописи')],
];

function feedFilters() {
  return html`<div class="feed_filters" role="group" aria-label="Фільтр стрічки">
    ${feedModes.map(([key, label, symbol, name]) => html`<button type="button" data-filter="${key}" aria-label="${name}" aria-pressed="${String(key === 'all')}">
      ${icon(symbol, 17)}${label}</button>`)}
  </div>`;
}

export const WALL_PAGE_SIZE = 10;

/** Змонтувати стіну (або стрічку) в контейнер. */
export function mountWall(el, { ownerId, ownerName, onLeave, canPost = true, placeholder = tr('Що у вас нового?'), context = 'wall', feed = false, source = null, emptyView = null }) {
  el.innerHTML = String(html`
    ${canPost ? postForm({ placeholder, ownerId, ownerName }) : ''}
    ${feed ? html`<div class="sync_box"></div>${feedFilters()}` : ''}
    <div class="wall_posts">${loader()}</div>
    <div class="wall_more"></div>`);
  el._options = { ownerId, canPost, placeholder, context, feed, source, emptyView };
  const list = $('.wall_posts', el);
  const more = $('.wall_more', el);
  const form = $('.post_form', el);
  if (form) bindPostEditor(form, { ownerId, published, postPreview, onLeave });
  const limit = WALL_PAGE_SIZE;
  let filter = 'all';
  let request = 0;
  let duplicates = 0;
  const modes = $$('.feed_filters button', el);
  function select(mode) {
    filter = mode;
    duplicates = 0;
    for (const button of modes) button.setAttribute('aria-pressed', String(button.dataset.filter === mode));
    list.innerHTML = String(loader());
    more.replaceChildren();
    return load().catch(showError);
  }
  for (const button of modes) button.onclick = () => {
    if (filter !== button.dataset.filter) select(button.dataset.filter);
  };
  function published(p) {
    if (feed && (filter === 'friends' || (filter === 'media' && !p.photo && !p.video && !p.audio))) {
      return select('all');
    }
    // Якщо перша сторінка ще вантажиться, перечитуємо її вже з новим дописом.
    if (list.getAttribute('aria-busy') === 'true' && !$('.post', list)) return load().catch(showError);
    $('.empty', list)?.remove();
    const pinned = $('.pinned_label', list)?.closest('.post');
    const node = toNode(renderPost(p, { context }));
    if (pinned) pinned.after(node);
    else list.prepend(node);
  }
  async function load() {
    const version = ++request;
    const offset = list.querySelectorAll('.post').length + duplicates;
    list.setAttribute('aria-busy', 'true');
    try {
      const data = source ? await source(offset, limit) : feed
        ? await get('/feed', { offset, limit, filter })
        : await get('/wall', { owner_id: ownerId, offset, limit });
      if (version !== request) return;
      if (!offset) list.replaceChildren();
      for (const p of data.items) {
        if (list.querySelector(`[data-post="${p.id}"]`)) duplicates++;
        else list.appendChild(toNode(renderPost(p, { context })));
      }
      const count = offset + data.items.length;
      if (!count && filter !== 'all') {
        const title = filter === 'friends' ? tr('Від друзів ще немає дописів') : filter === 'media'
          ? tr('Поки немає дописів з медіа') : tr('Ви ще нічого не публікували');
        list.innerHTML = String(emptyState(feedModes.find(([key]) => key === filter)[2], title, {
          actions: html`<button type="button" class="btn btn_gray">Показати всі дописи</button>`,
        }));
        $('button', list).onclick = () => select('all');
      } else if (!count) {
        const write = canPost ? html`<button type="button" class="btn" data-act="focus-post">${icon('edit', 17)}Написати допис</button>` : '';
        list.innerHTML = String(emptyView || (feed ? emptyState('comment', tr('У стрічці ще немає дописів'), {
          text: tr('Поділіться чимось своїм або знайдіть друзів, щоб бачити їхні дописи.'),
          actions: html`${write}<a href="#/search?people=1" class="btn btn_outline">Знайти друзів</a>`,
        }) : emptyState('comment', tr('Тут поки немає жодного допису.'), { actions: write })));
      }
      const hasMore = data.has_more ?? (feed || source ? data.items.length === limit : count < data.count);
      more.innerHTML = hasMore ? tr('<button class="show_more" type="button">Показати ще</button>') : '';
    } catch (error) {
      if (version !== request) return;
      if (!offset) list.replaceChildren();
      more.innerHTML = tr('<button class="show_more" type="button">Спробувати знову</button>');
      throw error;
    } finally {
      if (version === request) list.removeAttribute('aria-busy');
    }
  }
  more.onclick = (e) => {
    if (e.target.closest('.show_more')) busy(e.target, load).catch(showError);
  };
  return load().catch(showError);
}

action('focus-post', (el) => $('.post_form textarea', el.closest('.wall_posts').parentElement)?.focus());

/* ---------- Дії над дописами ---------- */

action('bookmark', async (el) => {
  const saved = el.getAttribute('aria-pressed') === 'true';
  const r = await busy(el, () => (saved ? del : post)(`/posts/${el.dataset.id}/bookmark`));
  if (!r) return;
  el.setAttribute('aria-pressed', String(r.bookmarked));
  toast(r.bookmarked ? tr('Додано в закладки') : tr('Прибрано із закладок'));
  if (!r.bookmarked) el.closest('.saved_wall')?.dispatchEvent(new CustomEvent('unsaved', { detail: el.closest('.post') }));
});

const reactionLabels = [tr('Подобається'), tr('Клас'), tr('Смішно'), tr('Ого'), tr('Сумно'), tr('Вогонь')];

function reactionLabel(reaction) {
  return reaction ? tr`Прибрати реакцію «${reactionLabels[REACTIONS.indexOf(reaction)]}»` : reactionLabels[0];
}

function myReaction(reaction) {
  return reaction && reaction !== REACTIONS[0] ? reaction : icon('heart-fill', 20);
}

function reactionCounts(p) {
  return REACTIONS.map((emoji) => p.reactions?.find((r) => r.emoji === emoji)?.count || 0).join(',');
}

function reactionText(p) {
  const others = p.reactions?.filter((r) => r.emoji !== (p.reaction || REACTIONS[0])).slice(0, 2);
  return others?.length ? html`${others.map((r) => html`<span>${r.emoji}</span>`)}` : icon('smile', 19);
}

// Мишею, дотиком або стрілками. Після вибору фокус знову на дописі.
function emojiMenu(el, head, choose) {
  const menu = popover(el, [], { head, align: el.dataset.act === 'react' ? 'left' : 'right' });
  if (!menu) return;
  const buttons = $$('button', menu.el);
  const selected = buttons.find((b) => b.getAttribute('aria-checked') === 'true');
  selected?.focus({ preventScroll: true });
  menu.el.onkeydown = (e) => {
    if (e.key === 'Escape') el.focus({ preventScroll: true });
    if (e.key === 'Tab') {
      menu.close();
      el.focus({ preventScroll: true });
    }
    const step = buttons.length > 6 ? 6 : 1;
    const delta = { ArrowRight: 1, ArrowLeft: -1, ArrowDown: step, ArrowUp: -step }[e.key];
    if (!delta) return;
    e.preventDefault();
    buttons[(buttons.indexOf(e.target) + delta + buttons.length) % buttons.length].focus();
  };
  menu.el.onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    menu.close();
    el.focus({ preventScroll: true });
    choose(button.dataset.emoji);
  };
}

action('react', (el) => {
  const like = $('.like_btn', el.parentElement);
  const counts = el.dataset.counts.split(',');
  const head = html`<div class="quick_emoji">
    ${REACTIONS.map((emoji, i) => html`<button type="button" role="menuitemradio" data-emoji="${emoji}"
      aria-checked="${String(like.dataset.reaction === emoji)}" title="${reactionLabels[i]}" aria-label="${reactionLabels[i]} · ${counts[i]}">
      <span>${emoji}</span><small>${counts[i] === '0' ? '–' : counts[i]}</small>
    </button>`)}
  </div>`;
  emojiMenu(el, head, (emoji) => likePost(like, emoji).catch(showError));
});

action('like', (el) => likePost(el, el.dataset.type === 'post' ? el.dataset.reaction || REACTIONS[0] : undefined));

async function likePost(el, reaction) {
  const r = await busy(el, () => post('/likes', { type: el.dataset.type, id: Number(el.dataset.id), reaction }));
  if (!r) return;
  for (const b of $$(`.like_btn[data-type="${el.dataset.type}"][data-id="${el.dataset.id}"]`)) {
    b.classList.toggle('liked', r.liked);
    b.setAttribute('aria-pressed', r.liked ? 'true' : 'false');
    $('.like_count', b).textContent = r.likes || '';
    if (reaction) {
      b.dataset.reaction = r.reaction || '';
      b.title = reactionLabel(r.reaction);
      b.setAttribute('aria-label', b.title);
      $('.i_on', b).innerHTML = String(html`${myReaction(r.reaction)}`);
      const picker = $('.reactions', b.parentElement);
      picker.dataset.counts = reactionCounts(r);
      picker.innerHTML = String(html`${reactionText(r)}`);
    }
  }
}

action('post-menu', (el) => {
  const { id, del: canDelete, source, channel, channelName } = el.dataset;
  popover(el, [
    channel ? { text: tr('Поділитися каналом у повідомленні'), icon: 'chat', onClick: () => shareChannel({ name: channelName, username: channel }).catch(showError) } : null,
    source ? { text: tr('Відкрити в Telegram'), icon: 'send', href: source } : null,
    el.dataset.pin !== undefined && { text: el.dataset.pin === '1' ? tr('Відкріпити') : tr('Закріпити на стіні'), icon: 'pin', onClick: async () => {
      await put('/me/pin', { post_id: el.dataset.pin === '1' ? null : Number(id) });
      reload();
    } },
    { text: tr('Відкрити допис'), icon: 'link', href: `#/post/${id}` },
    canDelete ? { text: tr('Видалити допис'), icon: 'trash', danger: true, onClick: () => deletePost(id) } : null,
  ].filter(Boolean));
});

// відео з Telegram: сервер забирає файл (перший раз — кілька секунд) — і воно грає тут же, замість обкладинки
action('tg-video', async (el, e) => {
  e?.preventDefault();
  if (el.classList.contains('loading')) return;
  el.classList.add('loading');
  el.setAttribute('aria-busy', 'true');
  try {
    const { url } = await post(`/news/${el.dataset.id}/video`);
    const poster = el.querySelector('img')?.getAttribute('src') || '';
    const box = toNode(html`<div class="att_photo tg_video_box"><video src="${media(url)}" controls autoplay playsinline${poster ? html` poster="${poster}"` : ''}></video></div>`);
    el.replaceWith(box);
    box.querySelector('video').focus({ preventScroll: true });
  } catch (err) {
    el.classList.remove('loading');
    el.removeAttribute('aria-busy');
    if (err.data?.telegram) {
      // завелике для веб-версії Telegram: далі обкладинка веде просто в Telegram
      delete el.dataset.act;
      el.classList.add('tg_only');
      el.title = tr('Дивитися в Telegram');
      el.insertAdjacentHTML('beforeend', String(html`<span class="tg_only_label">${icon('send', 14)}Дивитися в Telegram</span>`));
    }
    toast(err.message);
  }
});

// відео з Telegram — до своїх відео (своя копія: пост зі стрічки новин згодом прибирається)
action('tg-video-add', async (el) => {
  try {
    const v = await busy(el, () => post(`/videos/from-news/${el.dataset.id}`));
    if (!v) return;
    el.replaceWith(toNode(html`<a href="#/video/${v.id}" class="btn btn_gray btn_small" title="Відкрити в «Моїх відео»">${icon('check', 16)}У моїх відео</a>`));
    toast(tr('Відео додано до «Моїх відео»'));
  } catch (err) {
    toast(err.data?.telegram ? tr('Це відео завелике для перегляду поза Telegram — додати його не вийде') : err.message);
  }
});

async function deletePost(id) {
  if (!(await confirmBox(tr('Видалити цей допис?'), { ok: tr('Видалити') }))) return;
  await del(`/posts/${id}`);
  for (const p of $$(`.post[data-post="${id}"]`)) p.remove();
  toast(tr('Допис видалено'));
}

action('repost', async (el) => {
  const box = modal({
    title: tr('Поділитися дописом'),
    body: html`<div class="box_text">Допис з’явиться на вашій сторінці та в стрічці ваших друзів.</div>
      <textarea class="box_textarea" rows="3" placeholder="Додайте кілька слів (необов’язково)" aria-label="Ваш коментар"></textarea>`,
    buttons: [
      {
        text: tr('Поділитися'),
        primary: true,
        onClick: async (b) => {
          await post(`/posts/${el.dataset.id}/repost`, { text: $('textarea', b.body).value });
          const cnt = $('b', el);
          cnt.textContent = Number(cnt.textContent || 0) + 1;
          toast(tr('Допис опубліковано на вашій сторінці'));
        },
      },
      { text: tr('Скасувати') },
    ],
  });
  return box;
});

action('expand-text', (el) => {
  const text = el.closest('.post_text');
  const expanded = text.classList.toggle('expanded');
  if (!expanded && text.getBoundingClientRect().top < 0) text.scrollIntoView({ block: 'center' });
});

action('text-emoji', (el) => {
  const ta = $('textarea', el.form);
  const symbols = '😊 😂 🤗 🥰 😍 😮 😢 😎 🥳 🤔 🫶 🙌 👍 👏 ❤️ 🔥 ✨ 🎉 🌻 🌿 ☕ 🏔️ 📸 🇺🇦';
  const head = html`<div class="quick_emoji">${symbols.split(' ').map((emoji) =>
    html`<button type="button" role="menuitem" data-emoji="${emoji}"><span>${emoji}</span></button>`)}</div>`;
  emojiMenu(el, head, (emoji) => {
    ta.focus();
    if (ta.value.length - ta.selectionEnd + ta.selectionStart + emoji.length > ta.maxLength) {
      return toast(tr('Немає місця для цього емодзі'));
    }
    ta.setRangeText(emoji, ta.selectionStart, ta.selectionEnd, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  });
});

action('comment-open', (el) => {
  const c = $('.comments', el.closest('.post'));
  c.classList.remove('comments_empty');
  $('textarea', c).focus();
});

function replyTo(form, target, focus = true) {
  const banner = $('.comment_reply', form);
  const input = $('input[name=reply_to_user]', form);
  const ta = $('textarea', form);
  input.value = target?.dataset.uid || '';
  banner.hidden = !target;
  banner.dataset.comment = target?.closest('.comment').dataset.cid || '';
  if (target) {
    const comment = target.closest('.comment');
    banner.innerHTML = String(html`
      ${icon('reply', 16)}<div><b>Відповідь · ${ $('.user_link', comment).textContent }</b>
      <span>${ $('.comment_text', comment).textContent }</span></div>
      <button type="button" data-act="cancel-reply" aria-label="Скасувати відповідь">${icon('x', 18)}</button>`);
    banner.dataset.prefix = target.dataset.name + ', ';
  } else {
    delete banner.dataset.prefix;
    banner.replaceChildren();
  }
  if (focus) ta.focus();
}

action('comment-reply', (el) => replyTo($('.comment_form', el.closest('.comments')), el));
action('cancel-reply', (el) => replyTo(el.form, null));

function discussionLabel(count, expanded) {
  return expanded ? html`${icon('chevron-up', 16)}Згорнути обговорення`
    : html`${icon('chevron-down', 16)}Показати всі ${pl(count, 'коментар', 'коментарі', 'коментарів')}`;
}

function commentCount(c, count, expanded) {
  c.dataset.total = Math.max(0, count);
  const postEl = c.closest('.post');
  if (!postEl) return;
  $('[data-act="comment-open"] b', postEl).textContent = Number(c.dataset.total) || '';
  const more = $('.comments_more', c);
  const rows = $$('.comment', c);
  const all = expanded ?? (more.getAttribute('aria-expanded') === 'true' || (more.hidden && !!c.closest('.single_post')));
  $('.comments_fold', c).hidden = !all || count <= 2 * COMMENT_PREVIEW;
  more.hidden = count <= COMMENT_PREVIEW && rows.length === count;
  more.setAttribute('aria-expanded', String(all));
  more.innerHTML = String(discussionLabel(count, all));
  rows.forEach((row, i) => { row.hidden = !all && i < rows.length - COMMENT_PREVIEW; });
}

action('comments-fold', (el) => {
  const c = el.closest('.comments');
  commentCount(c, Number(c.dataset.total), false);
  const more = $('.comments_more', c);
  more.focus({ preventScroll: true });
  more.scrollIntoView({ block: 'center' });
});

action('comments-all', async (el) => {
  const c = el.closest('.comments');
  const list = $('.comments_list', c);
  const expand = el.getAttribute('aria-expanded') !== 'true';
  if (expand && list.childElementCount < Number(c.dataset.total)) {
    const data = await busy(el, async () => {
      // Не затираємо власний новий коментар або видалення, що завершилось раніше за GET.
      let result, version;
      do {
        version = c.dataset.version;
        result = await get('/comments', { type: c.dataset.type, id: c.dataset.id });
      } while (c.isConnected && version !== c.dataset.version);
      return result;
    });
    if (!data || !c.isConnected) return;
    list.innerHTML = String(html`${data.items.map(renderComment)}`);
    const target = $('.comment_reply', c).dataset.comment;
    if (target && !$(`[data-cid="${target}"]`, list)) replyTo($('.comment_form', c), null, false);
    c.dataset.total = data.items.length;
  }
  commentCount(c, Number(c.dataset.total), expand);
  if (!el.hidden) el.focus({ preventScroll: true });
});

action('comment-delete', (el) => busy(el, async () => {
  const c = el.closest('.comments');
  await del(`/comments/${el.dataset.id}`);
  if ($('.comment_reply', c).dataset.comment === el.dataset.id) replyTo($('.comment_form', c), null);
  // Оновлений список міг уже врахувати видалення під час очікування відповіді.
  const row = $(`[data-cid="${el.dataset.id}"]`, c);
  if (row) {
    c.dataset.version = Number(c.dataset.version || 0) + 1;
    row.remove();
    commentCount(c, Number(c.dataset.total) - 1);
  }
  toast(tr('Коментар видалено'));
}));

formHandler('comment', async (form) => {
  const c = form.closest('.comments');
  const ta = $('textarea', form);
  const value = ta.value;
  const text = value.trim();
  if (!text) return ta.focus();
  const replyInput = $('input[name=reply_to_user]', form);
  const recipient = replyInput.value;
  const prefix = $('.comment_reply', form).dataset.prefix || '';
  const message = text.startsWith(prefix) ? text : prefix + text;
  if (message.length > ta.maxLength) return toast(tr`Скоротіть відповідь на ${pl(message.length - ta.maxLength, 'символ', 'символи', 'символів')}`);
  await busy($('.comment_send', form), async () => {
    const cm = await post('/comments', {
      type: c.dataset.type, id: Number(c.dataset.id), text: message, reply_to_user: Number(recipient) || undefined,
    });
    if (ta.value === value && replyInput.value === recipient) {
      ta.value = '';
      replyTo(form, null, false);
      ta.style.height = '';
    }
    const list = $('.comments_list', c);
    if (!$(`[data-cid="${cm.id}"]`, list)) {
      c.dataset.version = Number(c.dataset.version || 0) + 1;
      const row = toNode(renderComment(cm));
      row.classList.add('new_comment');
      list.appendChild(row);
      commentCount(c, Number(c.dataset.total) + 1);
    }
  });
  return undefined;
});

// Коментар: Enter — надіслати, Shift+Enter — новий рядок (на телефоні Enter — новий рядок)
document.addEventListener('focusin', (e) => {
  const ta = e.target;
  if (!ta.matches('.comment_form textarea') || ta._sized) return;
  ta._sized = true;
  autosize(ta, 200);
  ta.addEventListener('keydown', (ev) => {
    if (ev.key === 'Escape' && !$('.comment_reply', ta.form).hidden) {
      ev.stopPropagation();
      replyTo(ta.form, null);
    }
    if (ev.key === 'Enter' && !ev.isComposing && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !touch) {
      ev.preventDefault();
      ta.form.requestSubmit();
    }
  });
});

export { raw };
