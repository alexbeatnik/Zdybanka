import { get, post, patch, del, on, api, upload } from '../api.js';
import { $, $$, html, action, avatarUrl, busy, confirmBox, modal, pageHead, pl, setTitle, showError, tabs, toast, debounce } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { go } from '../router.js';
import { inviteFriends } from '../components/session-invite.js';
import { prepareImage, progressBox } from '../media.js';
import { locale, tr } from '../i18n.js';

const path = (id) => '/families/' + id;
const href = (id, tab = '') => '#/family/' + id + (tab ? '?tab=' + tab : '');
const pad = (n) => String(n).padStart(2, '0');
const ymd = (d) => d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
const local = (seconds) => new Date(seconds * 1000);
const dateLabel = (d) => d.toLocaleString(locale, { weekday: 'short', day: 'numeric', month: 'long', hour: '2-digit', minute: '2-digit' });
const labels = { event: tr('Подія'), list: tr('Список'), item: tr('Пункт списку'), album: tr('Альбом'), link: tr('Закладка') };
const actions = { event: tr('Додати подію'), list: tr('Новий список'), album: tr('Новий альбом'), link: tr('Додати закладку') };
const hints = { event: tr('Сімейна вечеря'), list: tr('Покупки на вихідні'), album: tr('Літо в Карпатах'), link: tr('Улюблений рецепт') };
const reminders = [['', tr('Без нагадування')], [0, tr('На початку')], [15, tr('За 15 хвилин')], [60, tr('За годину')], [1440, tr('За добу')]];
const sections = { home: tr('Огляд'), calendar: tr('Календар'), lists: tr('Списки'), albums: tr('Альбоми'), links: tr('Закладки родини'), people: tr('Учасники') };
const active = (f) => f.members.filter((m) => m.active);
const canEdit = (f, e) => f.owner_id === me().id || e.author_id === me().id;
const pictures = (n) => pl(n, 'фото', 'фото', 'фото');

action('family-create', () => modal({
  title: tr('Створити родину'),
  body: html`<label class="fm_field">Назва родини<input class="box_input" maxlength="180" placeholder="Наприклад, Наш дім"></label>
    <p class="hint">Запросити друзів із цього сервера можна після створення. Вміст родини бачать лише учасники.</p>`,
  buttons: [{ text: tr('Скасувати') }, { text: tr('Створити'), primary: true, onClick: async (box) => {
    const f = await post('/families', { title: $('input', box.body).value });
    go('/family/' + f.id);
  } }],
}));

export async function familiesPage(ctx) {
  setTitle(tr('Родина'));
  let revision = 0;
  const draw = async () => {
    const version = ++revision;
    const { items } = await get('/families');
    if (!ctx.alive() || revision !== version) return;
    const create = html`<button class="btn btn_small" data-act="family-create">${icon('plus', 16)}Створити родину</button>`;
    ctx.render(html`<section class="page_block fm">
      ${pageHead(tr('Родина'), items.length ? create : '')}
      ${items.length ? items.map((f) => f.active ? html`<a class="fm_space" href="${href(f.id)}">
        <span class="fm_stamp">${icon('heart', 22)}</span><span><b>${f.title}</b><small>${f.owner_id === me().id ? tr('Ви засновник') : f.host}</small></span>${icon('chevron-right', 20)}</a>`
        : html`<div class="fm_space fm_invite" data-id="${f.id}"><span class="fm_stamp">${icon('user-plus', 22)}</span>
          <span><b>${f.title}</b><small>${f.host} запрошує вас до родини</small></span>
          <button class="btn btn_small" data-join>Приєднатися</button>
          <button class="btn btn_gray btn_small" data-decline>Відхилити</button></div>`)
        : html`<div class="fm_welcome"><span class="fm_stamp">${icon('heart', 30)}</span>
          <h3>Сімейні плани й спогади</h3>
          <p>Узгоджуйте дати, складайте списки покупок і діліться фотографіями в приватному просторі.</p>
          ${create}<small>${icon('lock', 14)}Тільки для запрошених учасників</small></div>`}
    </section>`);
    for (const el of $$('.fm_invite', ctx.el)) {
      const id = el.dataset.id;
      $('[data-join]', el).onclick = (e) => busy(e.currentTarget, async () => {
        await post(path(id) + '/join');
        if (ctx.alive()) go('/family/' + id);
      }).catch(showError);
      $('[data-decline]', el).onclick = (e) => busy(e.currentTarget, async () => {
        await del(path(id) + '/members/' + me().id);
        if (ctx.alive()) await draw();
      }).catch(showError);
    }
  };
  const update = debounce(() => { if (ctx.alive()) draw().catch(showError); }, 80);
  for (const event of ['hello', 'family_changed']) ctx.onLeave(on(event, update));
  await draw();
}

function editor(kind, existing, day, save) {
  const e = existing || {};
  const d = e.starts ? local(e.starts) : new Date(Date.now() + 3600000);
  const useTime = !day || day === ymd(d);
  const datetime = (day || ymd(d)) + 'T' + (useTime ? pad(d.getHours()) + ':' + pad(d.getMinutes()) : '18:00');
  const lead = e.remind_at == null ? '' : (e.starts - e.remind_at) / 60;
  return modal({
    title: existing ? labels[kind] : actions[kind],
    body: html`<label class="fm_field">Назва<input class="box_input" name="title" value="${e.title || ''}" placeholder="${hints[kind] || ''}" maxlength="180"></label>
      ${kind === 'event' ? html`<label class="fm_field">Дата й час<input name="starts" type="datetime-local" value="${datetime}"></label>
        <label class="fm_field">Нагадати всім<select name="lead">${reminders.map(([n, label]) => html`<option value="${n}"${lead === n ? ' selected' : ''}>${label}</option>`)}</select></label>
        <p class="hint">Час на вашому пристрої. Нагадування з’явиться в «Сповіщеннях» учасників.</p>` : ''}
      ${kind === 'link' ? html`<label class="fm_field">Посилання<input type="url" name="url" value="${e.url || ''}" placeholder="https://" maxlength="2048"></label>` : ''}
      ${['link','event'].includes(kind) ? html`<label class="fm_field">Примітка<textarea name="note" rows="2" maxlength="2000">${e.note || ''}</textarea></label>` : ''}`,
    buttons: [{ text: tr('Скасувати') }, { text: existing ? tr('Зберегти') : tr('Додати'), primary: true, onClick: async ({ body }) => {
      const value = (name) => $('[name=' + name + ']', body)?.value.trim();
      const data = { kind, title: value('title'), note: value('note'), url: value('url') };
      if (kind === 'event') {
        data.starts = new Date(value('starts')).getTime() / 1000;
        if (!Number.isFinite(data.starts)) throw Error(tr('Вкажіть дату й час'));
        data.lead = value('lead') === '' ? null : Number(value('lead'));
      }
      await save(data);
    } }],
  });
}

const empty = (text) => html`<p class="fm_empty">${text}</p>`;
const add = (kind) => html`<button type="button" class="btn btn_small" data-fam="add" data-kind="${kind}">${icon('plus', 15)}${actions[kind]}</button>`;
const tools = (f, e) => !canEdit(f, e) ? '' : html`<button class="icon_btn" data-fam="edit" data-id="${e.id}" aria-label="Редагувати ${e.title}">${icon('edit', 16)}</button>
  <button class="icon_btn" data-fam="delete" data-id="${e.id}" aria-label="Видалити ${e.title}">${icon('trash', 16)}</button>`;

function eventRow(f, e, selected = false) {
  const date = local(e.starts);
  const reminder = e.remind_at == null ? '' : reminders.find(([n]) => n === (e.starts - e.remind_at) / 60)?.[1];
  return html`<div class="fm_row fm_event ${selected ? 'fm_selected' : ''}" data-event="${e.id}">
    <span class="fm_stamp">${date.getDate()}<small>${date.toLocaleDateString(locale, { month: 'short' })}</small></span>
    <div class="fm_text"><b>${e.title}</b><small>${dateLabel(date)}</small>
      ${reminder ? html`<small>${icon('bell', 13)}${reminder}</small>` : ''}
      ${e.note ? html`<p>${e.note}</p>` : ''}</div>${tools(f, e)}</div>`;
}

function calendar(f, events, month, selected, dayFilter) {
  const start = new Date(month.getFullYear(), month.getMonth(), 1);
  const prefix = (start.getDay() + 6) % 7;
  const length = new Date(month.getFullYear(), month.getMonth() + 1, 0).getDate();
  const key = ymd(start).slice(0, 7);
  const inMonth = events.filter((e) => ymd(local(e.starts)).startsWith(key));
  const counts = new Map();
  for (const e of inMonth) {
    const date = ymd(local(e.starts));
    counts.set(date, (counts.get(date) || 0) + 1);
  }
  const today = ymd(new Date());
  const dayKey = dayFilter && ymd(dayFilter);
  const visible = dayKey ? inMonth.filter((e) => ymd(local(e.starts)) === dayKey) : inMonth;
  const title = dayFilter ? dayFilter.toLocaleDateString(locale, { weekday: 'long', day: 'numeric', month: 'long' }) : tr('Події місяця');
  return html`<div class="fm_calendar">
    <section class="fm_month">
      <div class="fm_row"><button class="icon_btn" data-fam="prev" aria-label="Попередній місяць">${icon('chevron-left', 18)}</button>
        <b>${month.toLocaleDateString(locale, { month: 'long', year: 'numeric' })}</b>
        <button class="icon_btn" data-fam="next" aria-label="Наступний місяць">${icon('chevron-right', 18)}</button></div>
      <div class="fm_days">${[tr('Пн'),tr('Вт'),tr('Ср'),tr('Чт'),tr('Пт'),tr('Сб'),tr('Нд')].map((d) => html`<small>${d}</small>`)}
        ${Array.from({ length: prefix }, () => html`<span></span>`)}
        ${Array.from({ length }, (_, i) => {
          const date = new Date(start.getFullYear(), start.getMonth(), i + 1);
          const day = ymd(date);
          const n = counts.get(day) || 0;
          return html`<button class="${day === today ? 'today' : ''} ${n ? 'marked' : ''}" data-fam="day" data-day="${day}"
            aria-pressed="${String(day === dayKey)}" ${day === today ? html`aria-current="date"` : ''}
            aria-label="${date.toLocaleDateString(locale)} · ${pl(n, 'подія', 'події', 'подій')}">${i + 1}
            ${n ? html`<span class="fm_dots" aria-hidden="true">${Array.from({ length: Math.min(n, 3) }, () => html`<i></i>`)}</span>` : ''}
          </button>`;
        })}</div>
      <div class="fm_period">
        <button class="btn btn_gray btn_small" data-fam="today">Сьогодні</button>
        <button class="btn btn_gray btn_small" data-fam="month" aria-pressed="${String(!dayFilter)}">Весь місяць · ${inMonth.length}</button>
      </div>
    </section>
    <section class="fm_agenda"><div class="fm_head">
      <div aria-live="polite"><h3>${title}</h3><small>${pl(visible.length, 'подія', 'події', 'подій')}</small></div>
      ${add('event')}</div>
      ${visible.length ? visible.map((e) => eventRow(f, e, e.id === selected))
        : html`<div class="fm_free">${icon('calendar', 26)}<b>${dayFilter ? tr('На цей день планів немає') : tr('Цього місяця ще немає подій')}</b>
          ${dayFilter ? tr('Додайте подію або виберіть інший день.') : tr('Оберіть день у календарі, щоб спланувати зустріч.')}</div>`}
    </section>
  </div>`;
}

function shopping(f, lists) {
  return html`<div class="fm_head"><h3>Спільні списки</h3>${add('list')}</div>
    ${lists.length ? html`<div class="fm_lists">${lists.map((l) => {
      const items = f.entries.filter((e) => e.parent_id === l.id).reverse();
      const count = items.filter((e) => e.done).length;
      return html`<section class="fm_box">
        <div class="fm_row"><div class="fm_text"><b>${l.title}</b><small>Виконано ${count} з ${items.length}</small></div>${tools(f, l)}</div>
        <progress value="${count}" max="${items.length || 1}" aria-label="Виконання списку"></progress>
        ${items.map((e) => html`<div class="fm_row"><label class="fm_check"><input type="checkbox" data-check="${e.id}"${e.done ? ' checked' : ''}><span>${e.title}</span></label>${tools(f, e)}</div>`)}
        <form data-list="${l.id}"><input placeholder="Новий пункт" aria-label="Новий пункт" maxlength="180" required>
          <button class="btn btn_small" aria-label="Додати пункт">${icon('plus', 17)}</button></form>
      </section>`;
    })}</div>` : empty(tr('Створіть список покупок або справ. Усі учасники зможуть додавати й відмічати пункти.'))}`;
}

function links(f, items) {
  return html`<div class="fm_head"><h3>Сімейні закладки</h3>${add('link')}</div>
    ${items.length ? items.map((e) => html`<div class="fm_row fm_link">
      <span class="fm_stamp">${icon('link', 20)}</span>
      <div class="fm_text"><a href="${e.url}" target="_blank" rel="noopener noreferrer"><b>${e.title}</b><small>${new URL(e.url).hostname}</small></a>
        ${e.note ? html`<p>${e.note}</p>` : ''}</div>${tools(f, e)}</div>`) : empty(tr('Збережіть сімейні рецепти, маршрути чи корисні сайти.'))}`;
}

function people(f) {
  const own = f.owner_id === me().id;
  return html`<div class="fm_head"><h3>Учасники</h3>${own ? inviteButton() : ''}</div>
    ${f.members.map((u) => html`<div class="fm_row fm_person">
      <img src="${avatarUrl(u)}" alt="">
      <div class="fm_text"><b>${u.name}</b><small>${u.id === f.owner_id ? tr('Засновник') : u.active ? tr('Учасник') : tr('Запрошення надіслано')}</small></div>
      ${own && u.id !== me().id ? html`<button class="btn btn_gray btn_small" data-fam="remove" data-id="${u.id}">${u.active ? tr('Вилучити') : tr('Відкликати')}</button>` : ''}
    </div>`)}
    <button class="btn btn_outline btn_danger fm_leave" data-fam="leave">${own ? tr('Закрити родину') : tr('Вийти з родини')}</button>`;
}

const inviteButton = () => html`<button class="btn btn_small" data-fam="invite">${icon('user-plus', 17)}Запросити</button>`;

function albums(f, items, album, photos, offset) {
  if (!album) return html`<div class="fm_head"><h3>Сімейні альбоми</h3>${add('album')}</div>
    ${items.length ? html`<div class="fm_grid">${items.map((a) => html`<a class="fm_album" href="${href(f.id, 'albums')}&album=${a.id}">
      <div>${a.cover ? html`<img data-picture="${a.cover}" alt="">` : icon('album', 36)}</div>
      <b>${a.title}</b><small>${pictures(a.count)}</small></a>`)}</div>` : empty(tr('Створіть альбом. Учасники родини зможуть додати до нього свої фото.'))}`;
  const url = href(f.id, 'albums') + '&album=' + album.id;
  return html`<a href="${href(f.id, 'albums')}">← Усі альбоми</a>
    <div class="fm_head fm_album_head"><h3>${album.title}</h3>${tools(f, album)}
      <label class="file_btn btn btn_small">${icon('upload', 16)}Додати фото<input class="file_input" type="file" accept="image/*" multiple data-photos="${album.id}"></label>
    </div>
    ${photos.length ? html`<div class="fm_grid">${photos.map((p) => html`<div class="fm_photo">
      <button data-fam="zoom" data-id="${p.id}" aria-label="Відкрити фото"><img data-picture="${p.id}" alt="Сімейне фото"></button>
      ${canEdit(f, p) ? html`<button data-fam="delete" data-id="${p.id}" aria-label="Видалити фото">${icon('trash', 17)}</button>` : ''}
    </div>`)}</div>` : empty(tr('У цьому альбомі поки немає фотографій.'))}
    <div class="fm_head">${offset ? html`<a href="${url}&offset=${Math.max(0, offset - 40)}">← Назад</a>` : ''}
    ${offset + 40 < album.count ? html`<a href="${url}&offset=${offset + 40}">Далі →</a>` : ''}</div>`;
}

function overview(f, events, lists, albums, links) {
  const upcoming = events.filter((e) => e.starts * 1000 >= Date.now()).slice(0, 3);
  const todo = f.entries.filter((e) => e.kind === 'item' && !e.done);
  return html`<div class="fm_hero"><div><h3>${f.title}</h3>
    <a href="${href(f.id, 'people')}" class="fm_faces">${active(f).slice(0, 5).map((u) => html`<img src="${avatarUrl(u)}" alt="" title="${u.name}">`)}
      ${pl(active(f).length, 'учасник', 'учасники', 'учасників')}</a></div>
    ${f.owner_id === me().id ? inviteButton() : html`<small>${icon('lock', 15)}Приватна родина</small>`}
  </div>
  <div class="fm_overview"><section class="fm_box">
    <div class="fm_head"><a href="${href(f.id, 'calendar')}">${icon('calendar', 19)}Найближчі події</a>${add('event')}</div>
    ${upcoming.length ? upcoming.map((e) => eventRow(f, e)) : empty(tr('Немає запланованих подій'))}
  </section>
  <section class="fm_box"><div class="fm_head"><a href="${href(f.id, 'lists')}">${icon('checks', 19)}Списки</a>${add('list')}</div>
    ${lists.length ? html`<a href="${href(f.id, 'lists')}" class="fm_shortcut"><b>${todo.length ? tr`Залишилось ${pl(todo.length, 'пункт', 'пункти', 'пунктів')}` : tr('Усе виконано')}</b>
      <small>${todo.length ? todo.slice(0, 4).map((e) => e.title).join(' · ') : lists[0].title}</small></a>` : empty(tr('Додайте список покупок або справ'))}
  </section>
  <a class="fm_box fm_shortcut" href="${href(f.id, 'albums')}"><b>${icon('album', 20)}Альбоми</b>
    <small>${albums.length ? pictures(albums.reduce((n, a) => n + a.count, 0)) : tr('Поділіться сімейними фотографіями')}</small></a>
  <a class="fm_box fm_shortcut" href="${href(f.id, 'links')}"><b>${icon('bookmark', 20)}Закладки родини</b>
    <small>${links.length ? links[0].title : tr('Зберігайте важливі посилання')}</small></a></div>`;
}

// Файли доступні лише з авторизацією. Тимчасові адреси діють до виходу зі сторінки.
function privatePictures(ctx, base) {
  const urls = new Map();
  const pending = new Set();
  let wanted = new Set();
  let viewer;
  function clear(id) {
    if (viewer?.id === id) viewer.box.close();
    URL.revokeObjectURL(urls.get(id));
    urls.delete(id);
  }
  async function load(img) {
    const id = img.dataset.picture;
    if (urls.has(id)) { img.src = urls.get(id); return; }
    if (pending.has(id)) return;
    pending.add(id);
    try {
      const response = await api(base + '/photos/' + id, { raw: true });
      if (!response.ok) throw Error(tr('Не вдалося відкрити фото'));
      const blob = await response.blob();
      if (!ctx.alive() || !wanted.has(id)) return;
      const url = URL.createObjectURL(blob);
      urls.set(id, url);
      for (const node of $$(`[data-picture="${id}"]`, ctx.el)) node.src = url;
    } catch {
      if (img.isConnected) img.alt = tr('Фото недоступне');
    } finally { pending.delete(id); }
  }
  const observer = new IntersectionObserver((records) => {
    for (const record of records) if (record.isIntersecting) {
      observer.unobserve(record.target);
      load(record.target);
    }
  }, { rootMargin: '160px' });
  ctx.onLeave(() => {
    observer.disconnect();
    for (const id of urls.keys()) clear(id);
  });
  return {
    draw() {
      observer.disconnect();
      const images = $$('[data-picture]', ctx.el);
      wanted = new Set(images.map((img) => img.dataset.picture));
      for (const id of urls.keys()) if (!wanted.has(id)) clear(id);
      for (const img of images) observer.observe(img);
    },
    zoom(id) {
      if (!urls.has(id)) return toast(tr('Зачекайте, поки фото завантажиться'));
      const box = modal({ title: tr('Сімейне фото'), width: 920,
        body: html`<img class="fm_full" src="${urls.get(id)}" alt="Сімейне фото">`, onClose: () => { viewer = null; } });
      viewer = { box, id };
    },
  };
}

export async function familyPage(ctx) {
  const id = Number(ctx.params.id);
  const base = path(id);
  const tab = Object.hasOwn(sections, ctx.query.tab) ? ctx.query.tab : 'home';
  const offset = Math.max(0, Math.floor(Number(ctx.query.offset) || 0));
  const selected = Number(ctx.query.event);
  const images = privatePictures(ctx, base);
  let f, photos, month, dayFilter, revision = 0, dialog;
  const find = (eid) => f.entries.find((e) => e.id === eid) || photos.find((p) => p.id === eid);
  const entryPath = (eid) => base + '/entries/' + eid;
  const leave = () => {
    if (!ctx.alive()) return;
    dialog?.close();
    ctx.el.replaceChildren();
    go('/family', { replace: true });
  };

  function draw() {
    const drafts = new Map($$('form[data-list]', ctx.el).map((form) => [form.dataset.list, $('input', form).value]));
    const focused = document.activeElement.closest('form[data-list]')?.dataset.list;
    const all = (kind) => f.entries.filter((e) => e.kind === kind);
    const events = all('event').sort((a, b) => a.starts - b.starts);
    const lists = all('list');
    const gallery = all('album');
    const album = gallery.find((a) => a.id === Number(ctx.query.album));
    const bookmarks = all('link');
    if (!month) {
      const event = events.find((e) => e.id === selected);
      dayFilter = event ? local(event.starts) : null;
      month = dayFilter || new Date();
    }
    const body = {
      home: () => overview(f, events, lists, gallery, bookmarks),
      calendar: () => calendar(f, events, month, selected, dayFilter),
      lists: () => shopping(f, lists),
      albums: () => albums(f, gallery, album, photos, offset),
      links: () => links(f, bookmarks),
      people: () => people(f),
    };
    setTitle(f.title);
    ctx.render(html`<section class="page_block fm">
      <div class="fm_heading"><a class="fm_back" href="#/family">${icon('chevron-left', 15)}Родина</a>
        <a href="${href(id, 'people')}" class="fm_private">${icon('lock', 14)}${pl(active(f).length, 'учасник', 'учасники', 'учасників')}</a></div>
      ${tab !== 'home' ? html`<h2>${f.title}</h2>` : ''}
      ${tabs(Object.entries(sections).map(([key, text]) => ({ key, text, href: href(id, key) })), tab)}
      <div class="fm_body">${body[tab]()}</div>
    </section>`);
    for (const form of $$('form[data-list]', ctx.el)) {
      const input = $('input', form);
      input.value = drafts.get(form.dataset.list) || '';
      if (form.dataset.list === focused) input.focus({ preventScroll: true });
      form.onsubmit = (ev) => {
        ev.preventDefault();
        const title = input.value.trim();
        if (!title) return;
        const list = form.dataset.list;
        busy($('button', form), async () => {
          await post(base + '/entries', { kind: 'item', title, parent_id: Number(list) });
          if (!ctx.alive()) return;
          const field = $(`form[data-list="${list}"] input`, ctx.el);
          if (field && field.value.trim() === title) field.value = '';
          await refresh();
          if (ctx.alive()) $(`form[data-list="${list}"] input`, ctx.el)?.focus({ preventScroll: true });
        }).catch(showError);
      };
    }
    for (const input of $$('[data-check]', ctx.el)) input.onchange = async () => {
      input.disabled = true;
      try { await patch(entryPath(input.dataset.check), { done: input.checked }); await refresh(); }
      catch (e) { input.checked = !input.checked; showError(e); }
      finally { input.disabled = false; }
    };
    const picker = $('[data-photos]', ctx.el);
    if (picker) picker.onchange = () => addPhotos(picker).catch(showError);
    $('.fm_body', ctx.el).onclick = (e) => {
      const button = e.target.closest('[data-fam]');
      if (button) busy(button, () => handle(button.dataset)).catch(showError);
    };
    images.draw();
  }

  async function addPhotos(input) {
    const files = [...input.files];
    input.value = '';
    if (!files.length) return;
    if (files.length > 20) throw Error(tr('Оберіть до 20 фотографій за раз'));
    const box = progressBox(tr('Сімейний альбом'));
    const data = new FormData();
    try {
      for (const [i, file] of files.entries()) {
        box.set(file.name, i / files.length, tr('Підготовка фото…'));
        const image = await prepareImage(file);
        data.append('photos', image.blob, image.name);
      }
      if (!ctx.alive()) return;
      await upload(base + '/albums/' + input.dataset.photos, data, (p) => box.set(tr('Завантаження фото'), p));
      if (offset && ctx.alive()) go('/family/' + id + '?tab=albums&album=' + input.dataset.photos);
      else await refresh();
    } finally { box.close(); }
  }

  async function refresh(background = false) {
    if (!ctx.alive()) return;
    const n = ++revision;
    try {
      const data = await get(base);
      if (n !== revision || !ctx.alive()) return;
      // Після власної зміни сервер також надсилає family_changed. Зберігаємо фокус
      // і поточні елементи, якщо дані ті самі. Фото альбому читаємо окремо.
      if (background && f && tab !== 'albums' && JSON.stringify(data) === JSON.stringify(f)) return;
      const album = tab === 'albums' && data.entries.find((e) => e.kind === 'album' && e.id === Number(ctx.query.album));
      const entries = album ? (await get(base + '/albums/' + album.id, { offset })).items : [];
      if (n !== revision || !ctx.alive()) return;
      f = data;
      photos = entries;
      draw();
    } catch (e) {
      if (e.status === 404) leave();
      else throw e;
    }
  }

  async function handle({ fam, id: key, day, kind }) {
    const eid = Number(key);
    if (['prev', 'next', 'today', 'day', 'month'].includes(fam)) {
      if (fam === 'prev' || fam === 'next') month = new Date(month.getFullYear(), month.getMonth() + (fam === 'prev' ? -1 : 1), 1);
      if (fam === 'today') month = new Date();
      dayFilter = fam === 'day' ? new Date(day + 'T12:00') : fam === 'today' ? month : null;
      draw();
      $(day ? `[data-day="${day}"]` : `[data-fam="${fam}"]`, ctx.el)?.focus({ preventScroll: true });
      return;
    }
    if (fam === 'zoom') return images.zoom(key);
    if (fam === 'invite') {
      dialog = await inviteFriends(f.members.map((u) => u.id), ctx.alive, async (members) => {
        await post(base + '/invite', { members });
        await refresh();
      });
    } else if (fam === 'add' || fam === 'edit') {
      const existing = fam === 'edit' ? find(eid) : null;
      if (fam === 'add' && kind === 'event' && tab === 'calendar') {
        if (dayFilter) day = ymd(dayFilter);
        else if (ymd(month).slice(0, 7) !== ymd(new Date()).slice(0, 7)) day = ymd(new Date(month.getFullYear(), month.getMonth(), 1));
      }
      dialog = editor(kind || existing.kind, existing, day, async (body) => {
        if (!ctx.alive()) return;
        const result = existing ? await patch(entryPath(eid), body) : await post(base + '/entries', body);
        if (!ctx.alive()) return;
        if (body.kind === 'event') {
          month = local(body.starts);
          if (dayFilter) dayFilter = month;
        }
        if (!existing && body.kind === 'list' && tab === 'home') go('/family/' + id + '?tab=lists');
        else if (body.kind === 'album' && !existing) go('/family/' + id + '?tab=albums&album=' + result.id);
        else await refresh();
      });
    } else if (fam === 'delete') {
      const e = find(eid);
      const message = e.kind === 'album' ? tr('Видалити альбом разом з усіма фотографіями?') :
        e.kind === 'list' ? tr('Видалити список разом з усіма пунктами?') : e.title ? tr`Видалити «${e.title}»?` : tr('Видалити фото для всієї родини?');
      if (!await confirmBox(message, { ok: tr('Видалити') }) || !ctx.alive()) return;
      await del(entryPath(eid));
      await refresh();
    } else if (fam === 'remove') {
      const u = f.members.find((m) => m.id === eid);
      if (!await confirmBox(u.active ? tr`Вилучити ${u.name} з родини?` : tr('Відкликати запрошення?'), { ok: u.active ? tr('Вилучити') : tr('Відкликати') }) || !ctx.alive()) return;
      await del(base + '/members/' + eid);
      await refresh();
    } else if (fam === 'leave') {
      const own = f.owner_id === me().id;
      if (!await confirmBox(own ? tr('Назавжди видалити родину, усі події, списки, фото та закладки для всіх учасників?') : tr('Вийти з родини? Ваші записи залишаться в ній.'), { ok: own ? tr('Закрити родину') : tr('Вийти') }) || !ctx.alive()) return;
      await del(own ? base : base + '/members/' + me().id);
      leave();
    }
  }

  const update = debounce(() => refresh(true).catch(showError), 100);
  ctx.onLeave(on('family_changed', (event) => {
    if (event.id !== id) return;
    if (event.removed) leave();
    else update();
  }));
  ctx.onLeave(on('hello', update));
  ctx.onLeave(() => dialog?.close());
  await refresh();
}

