// Подкасти: мої підписки, пошук у відкритому каталозі, збережені випуски й сторінка подкасту.
// Випуск — звичайний трек для плеєра (id «p<номер>»); де людина зупинилася, пам’ятає сервер (player.js, server/src/podcasts.js).
import { get, post, put, del, on, emit, media } from '../api.js';
import { html, $, $$, action, busy, formHandler, setTitle, pageHead, crumbs, tabs, blockHead, confirmBox, moreButton, popover, fmt, fdur, fdateShort, fsize, pl, showError } from '../ui.js';
import { icon } from '../icons.js';
import { musicArt } from '../components/music-library.js';
import * as player from '../player.js';
import { go, reload } from '../router.js';
import { tr } from '../i18n.js';

const TOPICS = [tr('Історія'), tr('Новини'), tr('Наука'), tr('Культура'), tr('Гумор'), tr('Технології'), tr('Психологія'), tr('Для дітей')];
const episodesText = (n) => pl(n, 'випуск', 'випуски', 'випусків');

/* ---------- Рядок випуску ---------- */

const SAVE = {
  '': ['', 'download', () => tr('Зберегти випуск')],
  saving: ['off_busy', '', (e) => (e.total ? tr`Зберігається: ${fsize(e.loaded)} з ${fsize(e.total)}. Натисніть, щоб скасувати` : tr('Зберігається. Натисніть, щоб скасувати'))],
  saved: ['off_saved', 'check', (e) => tr`Збережено, ${fsize(e.size)}. Натисніть, щоб видалити`],
  failed: ['off_failed', 'info', (e) => tr`Не вдалося зберегти: ${e.error}. Натисніть, щоб спробувати ще раз`],
};
function saveButton(e) {
  const [cls, ico, title] = SAVE[e.save] || SAVE[''];
  return html`<button type="button" class="ar_act off_icon ${cls}" data-act="episode-save" data-id="${e.episode}" data-save="${e.save}" title="${title(e)}" aria-label="${title(e)}">
    ${ico ? icon(ico, 17) : html`<span class="off_ring" style="--p:${e.total ? Math.round((e.loaded / e.total) * 100) : 0}"></span>`}</button>`;
}

function status(e) {
  if (e.done) return tr('прослухано');
  const left = e.resume_at > 15 && e.duration ? Math.max(1, Math.round((e.duration - e.resume_at) / 60)) : 0;
  return left ? tr`лишилося ${left} хв` : '';
}
const about = (e, single) => [single ? '' : e.artist, e.published_at ? fdateShort(e.published_at) : '', status(e)].filter(Boolean).join(' · ');

/** single — рядки на сторінці самого подкасту: його назва й обкладинка там зайві. */
function episodeRow(e, { key, idx, single = false }) {
  return html`<div class="audio_row ep_row${e.done ? ' ep_done' : ''}" data-aid="${e.id}">
    <a role="button" tabindex="0" class="ar_play${e.cover && !single ? ' with_cover' : ''}" data-act="play" data-pl="${key}" data-idx="${idx}" aria-label="Слухати: ${e.title}">
      ${e.cover && !single ? html`<img src="${media(e.cover)}" alt="" loading="lazy">` : ''}${icon('play', 16, 'i_play')}${icon('pause', 16, 'i_pause')}</a>
    <div class="ar_info">
      <div class="ar_name"><span class="ar_title">${e.title}</span><span class="ar_artist">${about(e, single)}</span></div>
      <div class="ar_bar" data-seek="row"><div class="ar_fill"></div></div>
    </div>
    <div class="ar_dur">${e.duration ? fdur(e.duration) : ''}</div>
    <div class="ar_acts">${saveButton(e)}<button type="button" class="ar_act ar_more" data-act="episode-more" data-pl="${key}" data-idx="${idx}" aria-label="Дії з випуском">${icon('more', 17)}</button></div>
    ${e.about ? html`<details class="ep_about"><summary>Про випуск</summary><div>${fmt(e.about)}</div></details>` : ''}
  </div>`;
}

/** Список випусків, що сам оновлює рядки: збереження, де зупинилися, «прослухано». */
function episodeList(ctx, el, items, { single = false, onSave } = {}) {
  const key = player.registerList(items, ctx);
  el.innerHTML = String(html`${items.map((e, idx) => episodeRow(e, { key, idx, single }))}`);
  player.markRows(el);
  const update = (e, data) => {
    Object.assign(e, data);
    const row = $(`.ep_row[data-aid="${e.id}"]`, el);
    if (!row) return;
    row.classList.toggle('ep_done', e.done);
    $('.ar_artist', row).textContent = about(e, single);
    if (data.save === undefined) return;
    const old = $('[data-act="episode-save"]', row);
    const focused = old === document.activeElement;
    old.outerHTML = String(saveButton(e));
    if (focused) $('[data-act="episode-save"]', row).focus();
  };
  ctx.onLeave(on('podcast_save', ({ id, ...state }) => {
    const e = items.find((x) => x.episode === id);
    if (!e) return;
    onSave?.(e, state);
    update(e, state);
  }));
  ctx.onLeave(on('episode_progress', ({ id, resume_at, done }) => {
    const e = items.find((x) => x.episode === id);
    if (e) update(e, { resume_at, done });
  }));
  return {
    remove(id) {
      const index = items.findIndex((e) => e.episode === id);
      if (index < 0) return;
      const [removed] = items.splice(index, 1);
      $(`.ep_row[data-aid="${removed.id}"]`, el)?.remove();
      // І відтворення, і меню посилаються на індекс у зареєстрованому списку.
      for (let i = index; i < items.length; i++) {
        for (const btn of $$('[data-idx]', el.children[i])) btn.dataset.idx = i;
      }
    },
    add(more) {
      const known = new Set(items.map((e) => e.id));
      const fresh = more.filter((e) => !known.has(e.id));
      const from = items.push(...fresh) - fresh.length;
      el.insertAdjacentHTML('beforeend', String(html`${fresh.map((e, i) => episodeRow(e, { key, idx: from + i, single }))}`));
      player.markRows(el);
    },
  };
}

action('episode-save', (el) => busy(el, async () => {
  const id = Number(el.dataset.id);
  const url = `/podcasts/episodes/${id}/saved`;
  const { save } = el.dataset;
  if (save === 'saved' && !(await confirmBox(tr('Видалити збережений випуск? Його й далі можна буде слухати через інтернет.'), { ok: tr('Видалити') }))) return;
  const state = save === 'saved' || save === 'saving' ? await del(url) : await put(url, {});
  // Для короткого випуску подія про завершення може випередити відповідь на PUT.
  if (state.save === 'saving' && !el.isConnected) return;
  emit('podcast_save', { id, ...state });
}));

action('episode-more', (el) => {
  const e = player.listOf(el.dataset.pl)[Number(el.dataset.idx)];
  if (!e) return;
  const mark = async (done) => {
    try {
      const r = await put(`/podcasts/episodes/${e.episode}/progress`, { position: 0, duration: e.duration || 0, done });
      emit('episode_progress', { id: e.episode, resume_at: r.position, done: r.done });
    } catch (err) {
      showError(err);
    }
  };
  popover(el, [
    ...player.queueActions(e),
    e.save === 'failed' && { text: tr('Скасувати збереження'), icon: 'x', onClick: async () => {
      const state = await del(`/podcasts/episodes/${e.episode}/saved`);
      emit('podcast_save', { id: e.episode, ...state });
    } },
    { text: e.done ? tr('Позначити непрослуханим') : tr('Позначити прослуханим'), icon: 'check', onClick: () => mark(!e.done) },
    { text: tr('Відкрити подкаст'), icon: 'mic', href: e.href },
  ]);
});

/* ---------- «Подкасти» ---------- */

const page = (tab, body) => html`<div class="page_block podcasts">
  ${pageHead(tr('Подкасти'))}
  ${tabs([
    { key: 'my', text: tr('Мої'), href: '#/podcasts' },
    { key: 'find', text: tr('Знайти'), href: '#/podcasts?tab=find' },
    { key: 'saved', text: tr('Збережені'), href: '#/podcasts?tab=saved' },
  ], tab)}${body}</div>`;

const tile = (p, attrs, note) => html`<div class="music_tile">
  <a ${attrs} aria-label="${p.title}">${musicArt('album', p.title, p.cover || p.image)}<strong title="${p.title}">${p.title}</strong><small>${note}</small></a></div>`;

export async function podcastsPage(ctx) {
  setTitle(tr('Подкасти'));
  if (ctx.query.tab === 'find') return findPage(ctx);
  if (ctx.query.tab === 'saved') return savedPage(ctx);
  const data = await get('/podcasts');
  if (!data.items.length && !data.started.length) {
    ctx.render(page('my', html`<div class="empty empty_big">${icon('mic', 44)}<b>Підпишіться на перший подкаст</b>
      Пошук і прослуховування — без реєстрації на інших сайтах.<a class="btn" href="#/podcasts?tab=find">Знайти подкаст</a></div>`));
  } else {
    ctx.render(page('my', html`
      ${data.started.length ? html`${blockHead(tr('Дослухати'))}<div class="audio_list ep_started"></div>` : ''}
      ${data.items.length ? html`${blockHead(tr('Мої подкасти'))}<div class="music_grid">${data.items.map((p) => tile(p, html`href="#/podcast/${p.id}"`, p.author))}</div>` : ''}
      ${data.latest.length ? html`${blockHead(tr('Нові випуски'))}<div class="audio_list ep_latest"></div>` : ''}`));
    if (data.started.length) episodeList(ctx, $('.ep_started', ctx.el), data.started);
    if (data.latest.length) episodeList(ctx, $('.ep_latest', ctx.el), data.latest);
  }
  ctx.onLeave(on('podcasts_updated', reload));
}

const isUrl = (s) => /^(https?|feed|itpc|podcast):/i.test(s);

async function findPage(ctx) {
  const q = (ctx.query.q || '').trim();
  let items = [];
  let error = '';
  if (q) {
    try {
      ({ items } = await get('/podcasts/search', { q }));
    } catch (e) {
      error = e.message;
    }
  }
  ctx.render(page('find', html`
    <form data-form="podcast-search" class="audio_search ep_search"><input type="search" name="q" value="${q}" maxlength="2000" placeholder="Назва, тема, автор або адреса RSS" aria-label="Пошук подкастів">
      <button type="submit" class="icon_btn" aria-label="Знайти">${icon('search', 19)}</button></form>
    <nav class="ep_topics" aria-label="Теми">${TOPICS.map((t) => html`<a href="#/podcasts?tab=find&q=${encodeURIComponent(t)}"${t === q ? html` aria-current="page"` : ''}>${t}</a>`)}</nav>
    ${error ? html`<div class="empty empty_big">${icon('info', 40)}<b>Не вдалося знайти</b>${error}</div>`
      : items.length ? html`<div class="music_grid">${items.map((p) => tile(p, html`role="button" tabindex="0" data-act="podcast-open" data-feed="${p.feed}"`,
        html`${p.subscribed ? html`${icon('check', 14)} ` : ''}${p.author}`))}</div>`
      : q ? html`<div class="empty empty_big">${icon('search', 40)}<b>Нічого не знайдено</b>Спробуйте іншу назву або вставте адресу RSS-стрічки подкасту.</div>`
      : html`<div class="empty">Пошук іде у відкритому каталозі Apple Podcasts: туди потрапляє лише текст запиту. Обліковий запис не потрібен.</div>`}`));
  if (!q && matchMedia('(hover: hover)').matches) $('.ep_search input', ctx.el).focus();
}

async function openFeed(feed) {
  const p = await post('/podcasts', { feed });
  go(`/podcast/${p.id}`);
}
formHandler('podcast-search', (f) => {
  const q = f.q.value.trim();
  if (!q) return undefined;
  return isUrl(q) ? openFeed(q) : go(`/podcasts?tab=find&q=${encodeURIComponent(q)}`);
});
action('podcast-open', (el) => busy(el, () => openFeed(el.dataset.feed)));

async function savedPage(ctx) {
  const data = await get('/podcasts/saved');
  ctx.render(page('saved', data.count ? html`<div class="list_count">${episodesText(data.count)} · ${fsize(data.size)}</div><div class="audio_list ep_saved"></div><div class="ep_more"></div>`
    : html`<div class="empty empty_big">${icon('download', 44)}<b>Тут поки порожньо</b>Збережені випуски лежать на пристрої, де працює Здибанка, і грають без інтернету.</div>`));
  if (!data.count) return;
  function onSave(e, { save, size = 0 }) {
    if (save !== '' && save !== 'saved') return;
    data.size += size - e.size;
    if (!save) {
      list.remove(e.episode);
      data.count--;
      if (!data.items.length) return reload();
    }
    $('.list_count', ctx.el).textContent = `${episodesText(data.count)} · ${fsize(data.size)}`;
  }
  const list = episodeList(ctx, $('.ep_saved', ctx.el), data.items, { onSave });
  bindMore(ctx, list, data, (offset) => get('/podcasts/saved', { offset }));
}

/** Кнопка «Показати ще» під списком. */
function bindMore(ctx, list, data, load) {
  const box = $('.ep_more', ctx.el);
  const draw = () => {
    box.innerHTML = String(data.items.length < data.count ? moreButton() : '');
    const more = $('.show_more', box);
    if (more) more.onclick = () => busy(more, async () => {
      const offset = data.items.length;
      const { items, count } = await load(offset);
      if (!ctx.alive()) return;
      if (offset !== data.items.length) return draw(); // поки чекали, зі списку прибрали випуск
      list.add(items);
      data.count = data.items.length > offset ? count : offset;
      draw();
    }).catch(showError);
  };
  draw();
}

/* ---------- Сторінка подкасту ---------- */

const subButton = (p) => html`<button type="button" class="btn${p.subscribed ? ' btn_gray' : ''}" data-act="podcast-sub" data-id="${p.id}" aria-pressed="${String(p.subscribed)}">
  ${icon(p.subscribed ? 'check' : 'plus', 17)}${p.subscribed ? tr('Ви підписані') : tr('Підписатися')}</button>`;

action('podcast-sub', (el) => busy(el, async () => {
  const url = `/podcasts/${el.dataset.id}/sub`;
  const p = el.getAttribute('aria-pressed') === 'true' ? await del(url) : await put(url, {});
  el.outerHTML = String(subButton(p));
}));

export async function podcastPage(ctx) {
  const { id } = ctx.params;
  const q = (ctx.query.q || '').trim();
  const order = ctx.query.order === 'old' ? 'old' : '';
  const params = { ...(q && { q }), ...(order && { order }) };
  const { podcast: p, count, items } = await get(`/podcasts/${id}`, params);
  setTitle(p.title);
  const href = (over) => `#/podcast/${id}?${new URLSearchParams(Object.entries({ q, order, ...over }).filter(([, v]) => v))}`;
  ctx.render(html`<div class="page_block podcasts">
    ${pageHead(crumbs([['#/podcasts', tr('Подкасти')], p.title]))}
    <header class="ep_head">
      ${musicArt('album', p.title, p.cover)}
      <div><h3>${p.title}</h3><p class="muted">${p.author}</p>
        <div class="ep_head_acts">${subButton(p)}${p.site ? html`<a class="btn btn_gray" href="${p.site}" target="_blank" rel="noopener noreferrer">${icon('globe', 16)}Сайт</a>` : ''}</div></div>
      ${p.about ? html`<details class="ep_about"${p.subscribed ? '' : html` open`}><summary>Про подкаст</summary><div>${fmt(p.about)}</div></details>` : ''}
    </header>
    ${p.error ? html`<div class="ep_error" role="status">${icon('info', 17)}<span>Не вдалося оновити: ${p.error}. Показуємо те, що вже є.</span></div>` : ''}
    <div class="audio_toolbar">
      <form data-form="podcast-filter" data-id="${id}" data-order="${order}" class="audio_search"><input type="search" name="q" value="${q}" maxlength="100" placeholder="Пошук серед випусків" aria-label="Пошук серед випусків">
        <button type="submit" class="icon_btn" aria-label="Знайти">${icon('search', 19)}</button></form>
      <a class="btn btn_gray btn_small" href="${href({ order: order ? '' : 'old' })}">${icon(order ? 'chevron-up' : 'chevron-down', 16)}${order ? tr('Спочатку старі') : tr('Спочатку нові')}</a>
    </div>
    <div class="list_count">${episodesText(count)}</div>
    ${items.length ? html`<div class="audio_list ep_list"></div><div class="ep_more"></div>` : html`<div class="empty">Нічого не знайдено</div>`}
  </div>`);
  if (items.length) {
    const list = episodeList(ctx, $('.ep_list', ctx.el), items, { single: true });
    bindMore(ctx, list, { items, count }, (offset) => get(`/podcasts/${id}`, { ...params, offset }));
  }
  ctx.onLeave(on('podcasts_updated', () => {
    // не перемальовуємо під руками: людина могла догорнути далеко чи читати опис
    if (window.scrollY < 200 && !$$('.ep_row details[open]', ctx.el).length) reload();
  }));
}
formHandler('podcast-filter', (f) => go(`/podcast/${f.dataset.id}?${new URLSearchParams(Object.entries({ q: f.q.value.trim(), order: f.dataset.order }).filter(([, v]) => v))}`));
