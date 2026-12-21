import { get, post, del, media } from '../api.js';
import { html, $, emptyState, action, tabs, busy, showError, setTitle, pageHead, avatarUrl, fdate, g, confirmBox } from '../ui.js';
import { icon } from '../icons.js';
import { me, setCounters } from '../state.js';
import { reload } from '../router.js';
import { tr } from '../i18n.js';

const OBJ = { post: tr('ваш допис'), photo: tr('ваше фото'), video: tr('ваше відео'), comment: tr('ваш коментар') };
const OBJ_COMMENT = { post: tr('ваш допис'), photo: tr('ваше фото'), video: tr('ваше відео') };
const quote = (t) => (t ? `: «${t.slice(0, 100)}»` : '');

/** Текст сповіщення (використовується і для спливаючих повідомлень). */
export function notifText(n) {
  const a = n.actor;
  switch (n.type) {
    case 'playlist_invite': return tr`запрошує до плейлиста «${n.text}»`;
    case 'family_invite': return tr`запрошує до родини «${n.text}»`;
    case 'family_reminder': return tr`Нагадування про подію «${n.text}»`;
    case 'comment': return `${g(a, tr('прокоментував'), tr('прокоментувала'))} ${OBJ_COMMENT[n.object_type] || tr('ваш допис')}${quote(n.text)}`;
    case 'reply': return tr`${g(a, tr('відповів'), tr('відповіла'))} вам${quote(n.text)}`;
    case 'like': return tr`${g(a, tr('вподобав'), tr('вподобала'))} ${OBJ[n.object_type] || tr('ваш допис')}`;
    case 'wall_post': return tr`${g(a, tr('написав'), tr('написала'))} на вашій сторінці${quote(n.text)}`;
    case 'repost': return tr`${g(a, tr('поділився'), tr('поділилася'))} вашим дописом`;
    case 'friend_accept': return tr`тепер у ваших друзях`;
    case 'friend_renewed': return tr`${g(a, tr('зареєструвався'), tr('зареєструвалася'))} заново — старий профіль більше не з’являється`;
    case 'poke': return tr`${g(a, tr('помахав'), tr('помахала'))} вам 👋`;
    default: return tr('нове сповіщення');
  }
}

const TYPE_ICON = {
  comment: 'comment', reply: 'comment', like: 'heart-fill', wall_post: 'edit', repost: 'share',
  playlist_invite: 'playlist', family_invite: 'heart', family_reminder: 'calendar', friend_accept: 'user-check', friend_renewed: 'users', poke: 'wave',
};

export function notifHref(n) {
  if (n.type === 'friend_renewed') return '#/friends';
  switch (n.object_type) {
    case 'playlist': return '#/audio?view=playlists';
    case 'family': return '#/family';
    case 'family_event': return `#/family/${n.family_id}?tab=calendar&event=${n.object_id}`;
    case 'post': return `#/post/${n.object_id}`;
    case 'photo': return `#/photo/${n.object_id}`;
    case 'video': return `#/video/${n.object_id}`;
    default: return `#/u/${n.actor.id}`;
  }
}

function dayGroup(ts) {
  const d = new Date(ts * 1000);
  const n = new Date();
  const daysAgo = (days) => new Date(n.getFullYear(), n.getMonth(), n.getDate() - days);
  if (d >= daysAgo(0)) return tr('Сьогодні');
  if (d >= daysAgo(1)) return tr('Вчора');
  if (d >= daysAgo(6)) return tr('За останній тиждень');
  return tr('Раніше');
}

function notifRow(n) {
  const o = n.object;
  const discussion = ['comment', 'reply', 'wall_post'].includes(n.type);
  const preview = discussion ? n.text : o?.text;
  const thumb = o && o.image ? media(o.image) : '';
  return html`
    <div class="notif_row${n.is_read ? '' : ' unread'}">
      <a href="#/u/${n.actor.id}" class="notif_ava" aria-label="${n.actor.name}"><img src="${avatarUrl(n.actor)}" alt=""><span class="notif_type nt_${n.type}">${icon(TYPE_ICON[n.type] || 'bell', 13)}</span></a>
      <div class="notif_body">
        ${n.object_type === 'family_event' ? html`<a href="${notifHref(n)}" class="user_link">${notifText(n)}</a>`
          : html`<a href="#/u/${n.actor.id}" class="user_link">${n.actor.name}</a> ${notifText(discussion ? { ...n, text: null } : n)}`}
        ${preview
          ? html`<a href="${notifHref(n)}" class="notif_quote">${preview.length > 150 ? preview.slice(0, 150) + '…' : preview}</a>` : ''}
        <div class="notif_foot"><a href="${notifHref(n)}">${fdate(n.created_at)}</a>
          ${['family_invite', 'playlist_invite'].includes(n.type) ? html` · <a class="act_link" href="${notifHref(n)}">Переглянути запрошення</a>` : ''}
          ${n.type === 'poke' ? html` · <a role="button" tabindex="0" class="act_link" data-act="poke" data-id="${n.actor.id}">Помахати у відповідь</a>` : ''}
          ${n.type === 'friend_accept' ? html` · <a class="act_link" href="#/chat/${n.actor.id}">Написати</a>` : ''}
          ${n.type === 'friend_renewed' && n.renewed ? html` · <a role="button" tabindex="0" class="act_link" data-act="renewed-drop" data-id="${n.object_id}" data-renewed="${n.actor.id}" data-name="${n.actor.name}">Прибрати старий профіль</a>
            · <a role="button" tabindex="0" class="act_link" data-act="renewed-keep" data-id="${n.object_id}" data-renewed="${n.actor.id}">Це різні люди</a>` : ''}
        </div>
      </div>
      ${thumb ? html`<a href="${notifHref(n)}" class="notif_img" aria-label="Відкрити матеріал"><img src="${thumb}" alt=""></a>` : ''}
    </div>`;
}

const categories = [
  { key: 'all', text: tr('Усі'), href: '#/notifications' },
  { key: 'discussions', text: tr('Обговорення'), href: '#/notifications?filter=discussions' },
  { key: 'reactions', text: tr('Реакції'), href: '#/notifications?filter=reactions' },
  { key: 'people', text: tr('Люди й події'), href: '#/notifications?filter=people' },
];

export async function notificationsPage(ctx) {
  setTitle(tr('Сповіщення'));
  const uid = me().id;
  const filter = categories.find((c) => c.key === ctx.query.filter)?.key || 'all';
  const data = await get('/notifications', { filter });
  if (!ctx.alive()) return;
  ctx.render(html`
    <div class="people_page notices_page">
      <div class="page_block people_head">
        ${pageHead(tr('Сповіщення'), data.items.length && filter === 'all' ? html`<button class="btn btn_gray btn_small" data-act="notif-clear">${icon('trash', 16)}Очистити</button>` : '')}
        ${tabs(categories, filter)}
      </div>
      <div class="notice_groups">${data.items.length ? '' : emptyState('bell', tr('Поки тихо'), {
        text: filter === 'all' ? tr('Тут з’являтимуться вподобайки, коментарі й інші події.') : tr('У цій категорії ще немає сповіщень.'),
        actions: filter === 'all' ? html`<a class="btn btn_gray" href="#/feed">Перейти до стрічки</a>`
          : html`<a class="btn btn_gray" href="#/notifications">Усі сповіщення</a>`,
      })}</div>
      <button type="button" class="show_more" hidden>Показати ще</button>
    </div>`);
  const groups = $('.notice_groups', ctx.el);
  const more = $('.show_more', ctx.el);
  let before, lastDay;
  async function append(page) {
    if (!ctx.alive()) return;
    for (const n of page.items) {
      const day = dayGroup(n.created_at);
      if (day !== lastDay) {
        groups.insertAdjacentHTML('beforeend', String(html`<h3 class="notif_day">${day}</h3><div class="notif_list"></div>`));
        lastDay = day;
      }
      groups.lastElementChild.insertAdjacentHTML('beforeend', String(notifRow(n)));
      before = n.id;
    }
    more.hidden = !page.has_more;
    const ids = page.items.filter((n) => !n.is_read).map((n) => n.id);
    if (ids.length) {
      const { unread } = await post('/notifications/read', { ids });
      if (me()?.id === uid) setCounters({ notifications: unread });
    }
  }
  more.onclick = () => busy(more, async () => {
    await append(await get('/notifications', { filter, before_id: before }));
  }).catch(showError);
  await busy(more, () => append(data)).catch(showError);
}

action('notif-clear', async () => {
  if (!(await confirmBox(tr('Видалити всі сповіщення?'), { ok: tr('Видалити') }))) return;
  await del('/notifications');
  setCounters({ notifications: 0 });
  reload();
});

