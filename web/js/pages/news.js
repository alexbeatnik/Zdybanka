// «Новини»: пости з Telegram-каналів, які сервер забирає щогодини. Канал можна додати у стрічку — тоді його новини
// з’являються ще й у звичайній стрічці; «Відписатися» прибирає канал зовсім.
// Прочитана новина — прогорнута (пішла за верхній край екрана чи лишилась видимою в кінці стрічки) або позначена
// кнопкою; з галочкою «Видаляти прочитані» сервер стирає прочитане з пристрою, коли «Новини» відкривають знову.
import { api, get, post, patch, del } from '../api.js';
import { html, $, emptyState, setTitle, action, busy, groupAvatarUrl, toast, blockHead, pl, confirmBox, showError } from '../ui.js';
import { icon } from '../icons.js';
import { mountWall, WALL_PAGE_SIZE } from '../components/wall.js';
import { mountFloatTools } from '../components/floattools.js';
import { reload, go } from '../router.js';
import { me } from '../state.js';
import '../components/channel.js'; // «Поділитися каналом» (data-act="channel-share")
import { tr } from '../i18n.js';

/** Довгі назви на кшталт «NV | nv.ua | Радіо NV | …» — до першого роздільника. */
const shortName = (name) => name.split(/\s+[|•]\s+/)[0].trim();

// порядок новин: спершу нові (типово) чи вперемішку; seed — який саме «вперемішку», щоб сторінки не повторювались
const ORDER = 'zd_news_order';
const SEED = 'zd_news_seed';
const newSeed = () => 1 + Math.floor(Math.random() * (2 ** 31 - 1));
function newsOrder() {
  if (localStorage.getItem(ORDER) !== 'random') return { random: false };
  let seed = Number(localStorage.getItem(SEED));
  if (!Number.isInteger(seed) || seed <= 0) localStorage.setItem(SEED, (seed = newSeed()));
  return { random: true, seed };
}

const READER = 'zd_news_reader';
const SIZE = 'zd_news_size';
const sizes = [16, 18, 20, 22, 24];

function bindReader(root) {
  const button = $('.news_reader', root);
  if (!button) return;
  let enabled = localStorage.getItem(READER) === '1';
  let size = Number(localStorage.getItem(SIZE));
  if (!sizes.includes(size)) size = 18;
  const smaller = $('[data-size="-1"]', root);
  const bigger = $('[data-size="1"]', root);
  function paint() {
    root.classList.toggle('reading', enabled);
    button.setAttribute('aria-pressed', String(enabled));
    $('.reader_size', root).hidden = !enabled;
    root.style.setProperty('--reader-size', size + 'px');
    $('.reader_size output', root).textContent = size + tr(' пкс');
    smaller.disabled = size === sizes[0];
    bigger.disabled = size === sizes.at(-1);
  }
  button.onclick = () => {
    enabled = !enabled;
    localStorage.setItem(READER, enabled ? '1' : '0');
    paint();
  };
  for (const control of [smaller, bigger]) control.onclick = () => {
    size = sizes[sizes.indexOf(size) + Number(control.dataset.size)];
    localStorage.setItem(SIZE, String(size));
    paint();
  };
  paint();
}

const AUTODEL_HINT = tr('Прочитані новини — прогорнуті чи позначені прочитаними — зникають з пристрою разом з фото й відео, для всіх, хто ним користується. Збережене в закладки й поширене лишається.');

/** Лічильники непрочитаних на сторінці — за відповіддю сервера { id каналу: скільки }. */
function paintUnread(root, channels, current, counts) {
  const total = current ? counts[current.id] || 0 : channels.reduce((n, c) => n + (counts[c.id] || 0), 0);
  const filter = $('.news_filter b', root);
  if (filter) filter.textContent = total;
  const button = $('.news_read', root);
  if (button && !total) button.remove();
  else if (button) $('.news_read_n', button).textContent = total;
  for (const chip of root.querySelectorAll('.news_chip[data-channel]')) {
    const n = counts[chip.dataset.channel] || 0;
    let badge = $('.unread_news', chip);
    if (!n) badge?.remove();
    else {
      if (!badge) chip.append((badge = Object.assign(document.createElement('b'), { className: 'unread_news' })));
      badge.textContent = n;
    }
  }
}

/**
 * Прогорнуте — прочитане: непрочитаний пост, що пішов за верхній край екрана (під верхню панель) — хай і
 * проскочив одним ривком, — а в кінці стрічки й ті, що лишились видимими, коли людина догорнула донизу.
 * Сервер дізнається пачками.
 */
function trackReading(ctx, wall, unread, onCounts) {
  const topH = document.getElementById('topbar')?.offsetHeight || 0;
  const queue = new Set();
  let timer = 0;
  async function flush(keepalive = false) {
    clearTimeout(timer);
    timer = 0;
    if (!queue.size) return;
    const ids = [...queue];
    queue.clear();
    try {
      onCounts((await api('/news/seen', { method: 'POST', body: { ids }, keepalive })).unread);
    } catch {
      // не вдалося — ці пости лишаються непрочитаними, наступного разу прогорнуться знову
    }
  }
  function read(el) {
    if (!unread.delete(Number(el.dataset.post))) return;
    el.classList.remove('news_unread');
    queue.add(Number(el.dataset.post));
    timer ||= setTimeout(flush, 700);
  }
  const watch = () => {
    for (const el of wall.querySelectorAll('.wall_posts > .post:not([data-watched])')) {
      el.dataset.watched = '1';
      if (unread.has(Number(el.dataset.post))) el.classList.add('news_unread');
    }
  };
  const mo = new MutationObserver(watch);
  mo.observe(wall, { childList: true, subtree: true });
  // пости йдуть згори донизу: перевіряємо, доки не трапиться перший, що ще не пішов за край
  let frame = 0;
  function passed() {
    frame = 0;
    for (const el of wall.querySelectorAll('.post.news_unread')) {
      if (el.getBoundingClientRect().bottom > topH) break;
      read(el);
    }
  }
  // догорнули до кінця (більше нічого не підвантажується) — видимі там пости теж прочитані
  let endTimer = 0;
  function atEnd() {
    const root = document.documentElement;
    if ($('.wall_more .show_more', wall) || innerHeight + scrollY < root.scrollHeight - 40) return;
    for (const el of wall.querySelectorAll('.post.news_unread')) {
      const r = el.getBoundingClientRect();
      if (r.bottom > topH && r.top < innerHeight) read(el);
    }
  }
  const onScroll = () => {
    frame ||= requestAnimationFrame(passed);
    clearTimeout(endTimer);
    endTimer = setTimeout(atEnd, 1000);
  };
  const onHide = () => flush(true);
  addEventListener('scroll', onScroll, { passive: true });
  addEventListener('pagehide', onHide);
  ctx.onLeave(() => {
    removeEventListener('scroll', onScroll);
    removeEventListener('pagehide', onHide);
    cancelAnimationFrame(frame);
    clearTimeout(endTimer);
    mo.disconnect();
    flush(true);
  });
}

export async function newsPage(ctx) {
  setTitle(tr('Новини'));
  const channel = Number(ctx.query.channel) || 0;
  const { random, seed } = newsOrder();
  const onlyUnread = ctx.query.unread === '1';
  const link = (id, fresh = onlyUnread) => '#/news' + (id ? '?channel=' + id : '') + (fresh ? (id ? '&' : '?') + 'unread=1' : '');
  const params = { channel, unread: onlyUnread ? 1 : undefined, ...(random ? { order: 'random', seed } : {}) };
  let first = await get('/news', { ...params, limit: WALL_PAGE_SIZE });
  if (!ctx.alive()) return;
  const { channels, loading = 0, delete_read: autodel = false } = first;
  const admin = !!me()?.is_admin;
  const current = channels.find((c) => c.id === channel) || null;
  if (channel && !current && !loading) return go(link(0).slice(1), { replace: true });
  const readLabel = current ? tr('Позначити канал прочитаним') : tr('Позначити все прочитаним');
  const unread = current ? current.unread : channels.reduce((n, c) => n + c.unread, 0);

  // одразу після запуску сервера канали ще вантажаться: показуємо це й оновлюємо сторінку, поки не завершиться
  if (loading) {
    const timer = setTimeout(reload, 8000);
    ctx.onLeave(() => clearTimeout(timer));
  }

  ctx.render(html`
    <div class="feed_layout news_layout">
      <div class="feed_main">
        <header class="news_banner card">
        <div class="news_head">
          <span class="news_symbol">${icon('newspaper', 25)}</span>
          <div><h1 class="feed_title">Новини</h1>
            ${channels.length ? html`<span class="muted">${pl(channels.length, 'Telegram-канал', 'Telegram-канали', 'Telegram-каналів')}<span class="news_schedule"> · оновлюються щогодини</span></span>` : ''}
          </div>
          ${channels.length ? html`<button type="button" class="btn btn_outline btn_small news_refresh" data-act="news-refresh" data-channel="${current ? current.id : 0}"
            aria-label="Підвантажити нові" title="${current ? tr`Забрати свіжі пости ${shortName(current.name)} з Telegram зараз` : tr('Забрати свіжі пости всіх каналів з Telegram зараз')}">${icon('refresh', 18)}<span>Підвантажити нові</span></button>
          <button type="button" class="icon_btn news_settings" aria-label="Налаштування новин" aria-controls="news_options" aria-expanded="false">${icon('settings', 20)}</button>` : ''}
        </div>
        ${channels.length ? html`
          <div class="news_view">
            <a class="news_filter" href="${link(channel, !onlyUnread)}" ${onlyUnread ? html`aria-current="page"` : ''}>
              ${icon(onlyUnread ? 'x' : 'bell', 16)}Непрочитані <b>${unread}</b></a>
            <button type="button" class="news_reader">${icon('reader', 17)}Режим читання</button>
            <div id="news_options" class="news_options">
              ${admin ? html`<label class="news_autodel" title="${AUTODEL_HINT}"><input type="checkbox" ${autodel ? 'checked' : ''}>${icon('trash', 16)}Видаляти прочитані</label>`
                : autodel ? html`<span class="news_autodel" title="${AUTODEL_HINT}">${icon('trash', 16)}Прочитані видаляються</span>` : ''}
              ${admin ? html`<button type="button" class="news_clear" data-act="news-clear" data-channel="${current?.id || 0}" data-name="${current ? shortName(current.name) : ''}">
                ${icon('trash', 16)}${current ? tr('Очистити дописи каналу') : tr('Очистити дописи Telegram')}</button>` : ''}
              <div class="reader_size" role="group" aria-label="Розмір тексту" hidden>
                <button type="button" data-size="-1" aria-label="Зменшити текст">А−</button>
                <output></output>
                <button type="button" data-size="1" aria-label="Збільшити текст">А+</button>
              </div>
            </div>
          </div>` : ''}
        </header>
        ${channels.length ? html`
          <div class="news_tools">
            <div class="tabs news_order" role="group" aria-label="Порядок новин">
              <button type="button" class="tab${random ? '' : ' active'}" data-act="news-order" data-order="date" aria-pressed="${String(!random)}">Спершу нові</button>
              <button type="button" class="tab${random ? ' active' : ''}" data-act="news-order" data-order="random" aria-pressed="${String(random)}">Випадково</button>
            </div>
            ${random ? html`<button type="button" class="btn btn_gray btn_small" data-act="news-shuffle" title="Показати новини в іншому випадковому порядку">${icon('shuffle', 16)}<span>Перемішати</span></button>` : ''}
            ${unread ? html`<button class="btn btn_gray btn_small news_read" title="${readLabel}" data-act="news-read" data-channel="${current?.id || 0}"${autodel ? html` data-purge="1"` : ''}>
              ${icon('checks', 16)}<span>${readLabel} · <span class="news_read_n">${unread}</span></span></button>` : ''}
          </div>` : ''}
        ${channels.length ? html`
          <nav class="news_chips" aria-label="Канали">
            <a href="${link(0)}" class="news_chip${current ? '' : ' active'}">${icon('globe', 16)}Усі</a>
            ${channels.map((c) => html`<a href="${link(c.id)}" class="news_chip${c.id === channel ? ' active' : ''}" data-channel="${c.id}" title="${c.name}"><img src="${groupAvatarUrl(c)}" alt=""><span>${shortName(c.name)}</span>${c.unread ? html`<b class="unread_news">${c.unread}</b>` : ''}</a>`)}
          </nav>` : ''}
        ${loading ? html`
          <div class="card news_loading" role="status">
            <span class="news_loading_dot" aria-hidden="true"></span>
            <div><b>Завантажуємо новини з Telegram</b>
              <span class="muted">${channels.length ? tr`Ще ${pl(loading, 'канал', 'канали', 'каналів')} — сторінка оновиться сама.` : tr('Перші новини з’являться за хвилину — сторінка оновиться сама.')}</span></div>
          </div>` : ''}
        ${current ? html`
          <div class="card news_channel">
            <span class="ava ava_s is_group"><img src="${groupAvatarUrl(current)}" alt=""></span>
            <div class="news_channel_info">
              <a href="https://t.me/${current.username}" target="_blank" rel="noopener" class="news_channel_name">${current.name}</a>
              <span class="muted">@${current.username} · ${current.subscribed ? tr('новини каналу є й у вашій стрічці') : tr('додайте канал у стрічку, щоб бачити його новини й там')}</span>
            </div>
            <div class="news_channel_btns">
              <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="channel-share" data-name="${current.name}" data-username="${current.username}" title="Надіслати канал другові в особисті повідомлення">${icon('share', 16)}Поділитися</a>
              ${current.subscribed
                ? html`<a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="news-unsub" data-id="${current.id}" title="Новини каналу є й у вашій стрічці — натисніть, щоб прибрати їх звідти">${icon('check', 16)}У стрічці</a>`
                : html`<a role="button" tabindex="0" class="btn btn_small" data-act="news-sub" data-id="${current.id}" title="Показувати новини каналу й у вашій стрічці">${icon('plus', 16)}У стрічку</a>`}
              ${me()?.is_admin ? html`<a role="button" tabindex="0" class="btn btn_gray btn_small news_remove" data-act="news-remove" data-name="${shortName(current.name)}" data-username="${current.username}"
                title="Прибрати канал з «Новин»: його пости зникнуть">${icon('x', 16)}Відписатися</a>` : ''}
            </div>
          </div>` : ''}
        <div class="news_wall"></div>
      </div>
      ${channels.length ? html`<aside class="rail">
        <div class="card news_rail">
          ${blockHead(tr('Канали'), { count: channels.length, right: html`<span class="muted">${channels.filter((c) => c.subscribed).length} у стрічці</span>` })}
          ${channels.map((c) => html`
            <div class="rail_person${c.id === channel ? ' active' : ''}">
              <a href="${link(c.id)}"><img src="${groupAvatarUrl(c)}" alt=""></a>
              <div class="rail_person_info"><a href="${link(c.id)}" title="${c.name}">${shortName(c.name)}</a><small>@${c.username}</small></div>
              ${c.subscribed
                ? html`<a role="button" tabindex="0" class="icon_btn small news_sub on" data-act="news-unsub" data-id="${c.id}" title="У стрічці — прибрати звідти" aria-label="Прибрати ${shortName(c.name)} зі стрічки">${icon('check', 16)}</a>`
                : html`<a role="button" tabindex="0" class="icon_btn small news_sub" data-act="news-sub" data-id="${c.id}" title="Додати у стрічку — новини й там" aria-label="Додати ${shortName(c.name)} у стрічку">${icon('plus', 16)}</a>`}
            </div>`)}
        </div>
      </aside>` : ''}
    </div>`);

  bindReader($('.news_layout', ctx.el));
  const settings = $('.news_settings', ctx.el);
  if (settings) {
    const options = $('.news_options', ctx.el);
    settings.onclick = () => {
      const opened = options.classList.toggle('expanded');
      settings.setAttribute('aria-expanded', String(opened));
    };
  }
  const box = $('.news_autodel input', ctx.el);
  if (box) box.onchange = () => toggleAutodel(box).catch(showError);
  // активний канал — у видиму частину стрічки чипів
  const chip = $('.news_chip.active', ctx.el);
  if (chip) {
    const strip = chip.parentElement;
    strip.scrollLeft = chip.getBoundingClientRect().left - strip.getBoundingClientRect().left - (strip.clientWidth - chip.clientWidth) / 2;
  }

  if (loading && !channels.length) return; // ще нічого показувати — вистачить напису про завантаження
  if (channels.length) {
    mountFloatTools(ctx, html`
      ${random ? html`<button type="button" class="float_btn" data-act="news-shuffle" title="Перемішати новини ще раз">${icon('shuffle', 17)}<span>Перемішати</span></button>` : ''}
      <button type="button" class="float_btn" data-act="news-refresh" data-channel="${current ? current.id : 0}" title="Забрати свіжі пости з Telegram зараз">${icon('refresh', 17)}<span>Оновити</span></button>`);
  }
  const wall = $('.news_wall', ctx.el);
  const unreadPosts = new Set(); // показані непрочитані — їх і рахуємо, прогорнуті
  trackReading(ctx, wall, unreadPosts, (counts) => paintUnread(ctx.el, channels, current, counts));
  let last = null; // останній показаний пост: наступна сторінка — після нього, хоч прочитане й зникло з «Непрочитаних»
  await mountWall(wall, {
    canPost: false,
    context: 'feed',
    source: async (offset, limit) => {
      const initial = first;
      first = null;
      const data = initial && !offset && limit === WALL_PAGE_SIZE ? initial
        : await get('/news', { ...params, limit, ...(offset && last ? { after: last.id, after_t: last.created_at } : { offset }) });
      for (const p of data.items) if (p.unread) unreadPosts.add(p.id);
      if (data.items.length) last = data.items.at(-1);
      return data;
    },
    emptyView: onlyUnread ? emptyState('checks', tr('Усі новини прочитано'), {
      actions: html`<a class="btn btn_gray" href="${link(channel, false)}">${current ? tr('Усі новини каналу') : tr('Усі новини')}</a>`,
    }) : channels.length ? emptyState('newspaper', tr('Свіжих новин поки немає'), {
      text: tr('Сервер перевіряє канали щогодини.'),
    }) : emptyState('newspaper', tr('Каналів ще немає'), {
      text: tr('Адміністратор може додати канали в налаштуваннях, на вкладці «Адміністрування».'),
    }),
  });
}

/** Галочка «Видаляти прочитані» (лише власник пристрою): вмикаючи — питаємо, бо прочитане зникає одразу. */
async function toggleAutodel(box) {
  const on = box.checked;
  if (on && !(await confirmBox(tr`${AUTODEL_HINT} Те, що вже прочитано, зникне одразу.`, { title: tr('Видаляти прочитані новини?'), ok: tr('Видаляти') }))) {
    box.checked = false;
    return;
  }
  box.disabled = true;
  try {
    const r = await patch('/admin/telegram', { delete_read: on });
    toast(!on ? tr('Прочитані новини більше не видаляються')
      : r.removed ? tr`Видалено ${pl(r.removed, 'прочитану новину', 'прочитані новини', 'прочитаних новин')}` : tr('Прочитані новини тепер видалятимуться'));
    reload();
  } catch (e) {
    box.checked = !on;
    throw e;
  } finally {
    box.disabled = false;
  }
}

action('news-clear', async (el) => {
  const { name, channel } = el.dataset;
  if (!await confirmBox(
    tr`Буде видалено дописи ${name ? tr`каналу «${name}»` : tr('з усіх Telegram-каналів')} для всіх профілів на цьому сервері. Канали, закладки й поширені дописи залишаться. Цю дію не можна скасувати.`,
    { title: name ? tr('Очистити дописи каналу?') : tr('Очистити дописи Telegram?'), ok: tr('Очистити') },
  )) return;
  const { removed } = await busy(el, () => post('/admin/telegram/clear', { channel: Number(channel) }));
  toast(tr('Видалено ') + pl(removed, 'допис', 'дописи', 'дописів'));
  reload();
});

action('news-read', async (el) => {
  if (el.dataset.purge) {
    const all = Number(el.dataset.channel) ? tr('Усі новини каналу') : tr('Усі новини');
    const ok = await confirmBox(tr`${all} стануть прочитаними й зникнуть з пристрою разом з фото й відео — для всіх, хто ним користується. Збережене в закладки й поширене лишиться.`,
      { title: tr('Позначити прочитаним і видалити?'), ok: tr('Позначити й видалити') });
    if (!ok) return;
  }
  await busy(el, () => post('/news/read', { channel: Number(el.dataset.channel) }));
  reload();
});

action('news-refresh', async (el) => {
  const r = await busy(el, () => post('/news/refresh', { channel: Number(el.dataset.channel) || 0 }));
  if (r.wifi) return toast(tr('Зараз немає Wi‑Fi — новини підвантажаться, щойно він з’явиться'));
  if (r.added) {
    toast(tr`Є ${pl(r.added, 'нова новина', 'нові новини', 'нових новин')}`);
    window.scrollTo(0, 0);
    return reload();
  }
  toast(r.failed ? tr('Telegram зараз не відповідає — спробуйте трохи згодом') : tr('Нових новин поки немає'));
});

action('news-sub', async (el) => {
  await busy(el, () => post(`/news/${el.dataset.id}/subscribe`));
  toast(tr('Готово: новини каналу тепер і у вашій стрічці'));
  reload();
});

action('news-order', (el) => {
  const random = el.dataset.order === 'random';
  if (random === (localStorage.getItem(ORDER) === 'random')) return;
  if (random) {
    localStorage.setItem(ORDER, 'random');
    localStorage.setItem(SEED, newSeed());
  } else {
    localStorage.removeItem(ORDER);
  }
  // вибране видно одразу, ще до того, як новини завантажаться в новому порядку
  for (const tab of el.parentElement.querySelectorAll('[data-act="news-order"]')) {
    tab.classList.toggle('active', tab === el);
    tab.setAttribute('aria-pressed', String(tab === el));
  }
  if (!random) el.closest('.news_tools').querySelector('[data-act="news-shuffle"]')?.remove();
  window.scrollTo(0, 0);
  reload();
});

action('news-shuffle', () => {
  localStorage.setItem(SEED, newSeed());
  window.scrollTo(0, 0);
  reload();
});

// «Відписатися» від каналу — прибрати його зовсім (тут і на інших своїх пристроях); лише адміністратор пристрою
action('news-remove', async (el) => {
  const { name, username } = el.dataset;
  const ok = await confirmBox(
    tr`«${name}» зникне з «Новин» разом з його постами — тут і на інших ваших пристроях. Повернути канал можна в «Адмініструванні».`,
    { title: tr('Відписатися від каналу?'), ok: tr('Відписатися') },
  );
  if (!ok) return;
  await busy(el, () => del(`/admin/telegram/${encodeURIComponent(username)}`));
  toast(tr`Ви відписалися від «${name}»`);
  go('/news', { replace: true });
});

action('news-unsub', async (el) => {
  await busy(el, () => del(`/news/${el.dataset.id}/subscribe`));
  reload();
});
