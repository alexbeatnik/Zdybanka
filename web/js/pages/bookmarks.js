import { get, post, patch, del } from '../api.js';
import { html, $, emptyState, modal, confirmBox, busy, toast, showError, setTitle, pl } from '../ui.js';
import { icon } from '../icons.js';
import { go } from '../router.js';
import { mountWall } from '../components/wall.js';
import { tr } from '../i18n.js';

const path = '/bookmark-collections';
function url(id, q) {
  const query = new URLSearchParams();
  if (id !== null) query.set('collection', id);
  if (q) query.set('q', q);
  return '/bookmarks' + (query.size ? '?' + query : '');
}

export async function bookmarksPage(ctx) {
  setTitle(tr('Закладки'));
  const q = (ctx.query.q || '').trim().slice(0, 100);
  const id = ctx.query.collection == null ? null : Number(ctx.query.collection);
  let data = await get(path);
  if (!ctx.alive()) return;
  const current = () => data.items.find((c) => c.id === id);
  if (id !== null && id !== 0 && !current()) return go(url(null, q), { replace: true });
  let dialog;
  ctx.onLeave(() => dialog?.close());
  ctx.render(html`<div class="saved_page">
    <header class="saved_head page_block">
      <div class="saved_heading"><div><h1 class="feed_title">Закладки</h1>
        <small>${icon('lock', 14)}Тільки для вас</small></div>
        <button class="btn btn_small" data-folder="new">${icon('plus', 16)}Нова колекція</button>
      </div>
      <form class="search_box" role="search">${icon('search', 18)}<input name="q" type="search" value="${q}"
        placeholder="Пошук у закладках" aria-label="Пошук у закладках" maxlength="100">
        <button class="icon_btn" aria-label="Знайти">${icon('chevron-right', 18)}</button>
      </form>
    </header>
    <div class="saved_layout">
      <aside class="saved_side card"></aside>
      <div class="feed_main saved_posts">
        <div class="saved_current"></div>
        <div class="saved_wall"></div>
      </div>
    </div>
  </div>`);
  const page = $('.saved_page', ctx.el);
  const wall = $('.saved_wall', page);
  const form = $('form', page);
  form.onsubmit = (e) => {
    e.preventDefault();
    go(url(id, form.elements.q.value.trim()));
  };
  form.elements.q.onsearch = () => { if (q && !form.elements.q.value) go(url(id, '')); };

  function drawFolders() {
    const total = data.items.reduce((sum, c) => sum + c.count, data.unfiled);
    const folder = (key, title, n, glyph) => html`
      <a href="#${url(key, q)}" aria-label="${key ? tr('Колекція ') : ''}${title}, ${pl(n, 'допис', 'дописи', 'дописів')}"
         ${key === id ? html`aria-current="page"` : ''}>
        ${icon(glyph, 18)}<span>${title}</span><small>${n}</small></a>`;
    $('.saved_side', page).innerHTML = String(html`
      <h3>Колекції</h3><nav aria-label="Колекції закладок">
        ${folder(null, tr('Усі закладки'), total, 'bookmark')}
        ${folder(0, tr('Без колекції'), data.unfiled, 'grid')}
        ${data.items.map((c) => folder(c.id, c.title, c.count, 'folder'))}
      </nav>`);
    const nav = $('.saved_side nav', page);
    const tab = $('[aria-current]', nav);
    if (tab && nav.scrollWidth > nav.clientWidth) {
      nav.scrollLeft = tab.getBoundingClientRect().left - nav.getBoundingClientRect().left - (nav.clientWidth - tab.clientWidth) / 2;
    }
    const active = current();
    $('.saved_current', page).innerHTML = String(html`<div>
      <h2>${active?.title || (id === 0 ? tr('Без колекції') : tr('Усі закладки'))}</h2>
      ${q ? html`<a href="#${url(id, '')}">Скинути пошук «${q}» ${icon('x', 14)}</a>`
        : html`<small>${pl(active?.count ?? (id === 0 ? data.unfiled : total), 'допис', 'дописи', 'дописів')}</small>`}</div>
      ${active ? html`<button class="icon_btn" data-folder="edit" aria-label="Перейменувати колекцію" title="Перейменувати колекцію">${icon('edit', 18)}</button>
        <button class="icon_btn" data-folder="delete" aria-label="Видалити колекцію" title="Видалити колекцію">${icon('trash', 18)}</button>` : ''}`);
  }
  const load = () => mountWall(wall, {
    canPost: false, context: 'saved',
    source: async (offset, limit) => {
      const result = await get('/bookmarks', { collection: id, q, offset, limit });
      const names = new Map(data.items.map((c) => [c.id, c.title]));
      for (const p of result.items) p.collection_title = names.get(p.collection_id);
      return result;
    },
    emptyView: q ? emptyState('search', tr('Збігів немає'), {
      text: tr('Спробуйте інше слово або коротшу фразу.'),
      actions: html`<button class="btn btn_gray" data-edit-search>Змінити запит</button>`,
    }) : id !== null ? emptyState(id ? 'folder' : 'bookmark', id ? tr('У колекції ще немає дописів') : tr('Немає закладок без колекції'), {
      text: id ? tr('Виберіть «До колекції» під збереженим дописом або натисніть назву його колекції.') : '',
      actions: html`<a class="btn btn_gray" href="#/bookmarks">Усі закладки</a>`,
    }) : emptyState('bookmark', tr('Зберігайте дописи на потім'), {
      text: tr('Натисніть значок закладки під дописом у стрічці або в новинах. Ваші закладки бачите тільки ви.'),
      actions: html`<a class="btn" href="#/feed">Перейти до стрічки${icon('chevron-right', 17)}</a>`,
    }),
  });

  let revision = 0;
  async function refresh() {
    const version = ++revision;
    const next = await get(path);
    if (!ctx.alive() || version !== revision) return;
    data = next;
    if (id && !current()) return go(url(null, q), { replace: true });
    drawFolders();
    if (!$('.post', wall)) await load();
  }
  wall.addEventListener('unsaved', (e) => {
    e.detail.remove();
    refresh().catch(showError);
  });

  const nameField = (title = '') => html`<label class="saved_field">Назва колекції
    <input maxlength="50" value="${title}" placeholder="Наприклад, Подорожі"></label>`;
  function editFolder(active) {
    dialog = modal({ title: active ? tr('Перейменувати колекцію') : tr('Нова колекція'),
      body: nameField(active?.title),
      buttons: [{ text: tr('Скасувати') }, { text: active ? tr('Зберегти') : tr('Створити'), primary: true, onClick: async ({ body }) => {
        const title = $('input', body).value.trim();
        if (!title) throw Error(tr('Вкажіть назву колекції'));
        const result = active ? await patch(path + '/' + active.id, { title }) : await post(path, { title });
        if (!ctx.alive()) return;
        await refresh();
        if (active) for (const button of wall.querySelectorAll('.saved_assign')) $('span', button).textContent = result.title;
        else toast(tr`Створено колекцію «${result.title}»`);
      } }],
    });
  }

  function move(button) {
    const old = Number(button.dataset.collection);
    const article = button.closest('.post');
    dialog = modal({ title: tr('Перемістити закладку'), autofocus: false,
      body: html`<label class="saved_field">Колекція<select>
        <option value="0">Без колекції</option>
        ${data.items.map((c) => html`<option value="${c.id}" ${old === c.id ? 'selected' : ''}>${c.title}</option>`)}
        <option value="new" ${data.items.length ? '' : 'selected'}>+ Нова колекція</option>
      </select></label><div class="saved_new">${nameField()}</div>`,
      buttons: [{ text: tr('Скасувати') }, { text: tr('Перемістити'), primary: true, onClick: async ({ body }) => {
        const choice = $('select', body).value;
        const title = $('input', body).value.trim();
        if (choice === 'new' && !title) throw Error(tr('Вкажіть назву колекції'));
        const folder = choice === 'new' ? await post(path, { title }) : data.items.find((c) => c.id === Number(choice));
        if (!ctx.alive() || old === (folder?.id || 0)) return;
        await patch('/posts/' + article.dataset.post + '/bookmark', { collection_id: folder?.id || null });
        if (!ctx.alive()) return;
        if (id !== null) article.remove();
        else {
          button.dataset.collection = folder?.id || 0;
          $('span', button).textContent = folder?.title || tr('До колекції');
        }
        toast(folder ? tr`Збережено в «${folder.title}»` : tr('Прибрано з колекції'));
        await refresh();
      } }],
    });
    const select = $('select', dialog.body);
    select.onchange = () => { $('.saved_new', dialog.body).hidden = select.value !== 'new'; };
    select.onchange();
    (select.value === 'new' ? $('input', dialog.body) : select).focus();
  }

  page.onclick = (e) => {
    if (e.target.closest('[data-edit-search]')) {
      form.elements.q.focus();
      form.elements.q.select();
      return;
    }
    const button = e.target.closest('[data-folder], .saved_assign');
    if (!button) return;
    if (button.classList.contains('saved_assign')) return move(button);
    if (button.dataset.folder !== 'delete') return editFolder(button.dataset.folder === 'edit' ? current() : null);
    busy(button, async () => {
      if (!await confirmBox(tr('Усі дописи залишаться в закладках.'), { title: tr`Видалити колекцію «${current().title}»?`, ok: tr('Видалити') }) || !ctx.alive()) return;
      await del(path + '/' + id);
      if (ctx.alive()) go(url(null, q), { replace: true });
    }).catch(showError);
  };
  drawFolders();
  await load();
}
