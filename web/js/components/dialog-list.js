import { get, patch, post, put, del, on } from '../api.js';
import { $, $$, html, avatarUrl, fdateShort, busy, confirmBox, debounce, popover, showError, toast } from '../ui.js';
import { chatModal } from './chat-tools.js';
import { icon } from '../icons.js';
import { dialogColors } from '../dialog-colors.js';
import { tr } from '../i18n.js';

const modes = { all: tr('Усі'), unread: tr('Непрочитані'), groups: tr('Групи'), archive: tr('Архів') };
const emptyText = {
  all: tr('Розмов поки немає. Напишіть комусь із друзів!'),
  unread: tr('Усі повідомлення прочитано'),
  groups: tr('Груп поки немає'),
  archive: tr('Архів порожній'),
};
let mode = 'all';
let folder = null;
function resetMode() {
  mode = 'all';
  folder = null;
}
on('route', ({ path }) => { if (!/^\/chat(?:\/|$)/.test(path)) resetMode(); });
on('me', (user) => { if (!user) resetMode(); });

export function listPane() {
  return html`<aside class="chat_list">
    <div class="chat_list_head">
      <h2>Повідомлення</h2>
      <button type="button" class="icon_btn" data-act="new-group" title="Створити групу" aria-label="Створити групу">${icon('users', 22)}</button>
      <a role="button" tabindex="0" class="icon_btn" data-act="im-new" title="Нове повідомлення" aria-label="Нове повідомлення">${icon('edit', 20)}</a>
    </div>
    <div class="dlg_search">
      <label class="chat_filter">${icon('search', 17)}
        <input type="search" class="dlg_filter" placeholder="Пошук розмов" aria-label="Пошук розмов">
      </label>
      <button type="button" class="icon_btn dlg_manage" title="Папки розмов" aria-label="Папки розмов">${icon('folder', 20)}</button>
    </div>
    <div class="dlg_modes" role="group" aria-label="Фільтр розмов">
      ${Object.entries(modes).map(([key, text]) => html`<button type="button" data-mode="${key}">${text}</button>`)}
    </div>
    <div class="dlg_folders" role="group" aria-label="Мої папки"></div>
    <div class="dialogs"></div>
    <div class="dlg_empty" hidden>
      ${icon('chat', 28)}<p role="status"></p>
      <button class="btn btn_gray btn_small" type="button">Скинути фільтри</button>
    </div>
  </aside>`;
}

const pinLabel = (prefs) => prefs.pinned ? tr('Відкріпити') : tr('Закріпити');
const archiveLabel = (prefs) => prefs.archived ? tr('З архіву') : tr('В архів');

function dialogRow(row, selected, preview, pending) {
  const { d, name, key, prefs, unread } = row;
  const m = d.last_message;
  const badge = d.state === 'invited' ? icon('plus', 14) : d.unread;
  const color = dialogColors[prefs.color];
  return html`<div class="dlg_wrap" data-key="${key}">
    <div class="dlg_slide" aria-hidden="true">
      <span>${icon('tack', 20)}${pinLabel(prefs)}</span><span>${icon('archive', 20)}${archiveLabel(prefs)}</span>
    </div>
    <div class="dlg_front">
      <a class="dlg${!m ? ' group_dlg' : ''}${unread ? ' unread' : ''}${selected ? ' active' : ''}"
         href="#/chat/${m ? d.peer.id : key}" data-name="${name.toLowerCase()}">
        ${m ? html`<span class="ava${d.peer.online ? ' is_online' : ''}"><img src="${avatarUrl(d.peer)}" alt=""></span>`
          : html`<span class="ava group_icon">${icon('users', 24)}</span>`}
        <span class="dlg_title">
          ${color ? html`<i class="dlg_dot" data-color="${prefs.color}" role="img" aria-label="${color}" title="${color}"></i>` : ''}
          <span class="dlg_name">${name}</span>
          ${prefs.pinned ? html`<span title="Закріплено" aria-label="Закріплено">${icon('tack', 14)}</span>` : ''}
          ${prefs.archived ? html`<span title="В архіві" aria-label="В архіві">${icon('archive', 14)}</span>` : ''}
        </span>
        <span class="dlg_time">${fdateShort(m?.created_at || d.updated_at)}</span>
        <span class="dlg_text">${preview(d)}</span>
        <span class="dlg_status">${unread ? html`<span class="dlg_badge">${badge}</span>`
          : pending ? html`<span class="dlg_seen" title="${pending.text}">${icon(pending.icon, 16)}</span>`
          : m?.out ? html`<span class="dlg_seen${m.is_read ? '' : ' unseen'}" title="${m.is_read ? tr('Прочитано') : tr('Надіслано')}">${icon(m.is_read ? 'checks' : 'check', 16)}</span>` : ''}</span>
      </a>
      <button type="button" class="dlg_more" title="Дії з розмовою" aria-haspopup="menu" aria-label="Дії з розмовою «${name}»">${icon('more', 17)}</button>
    </div>
  </div>`;
}

function folderEditor(current, saved) {
  const box = chatModal({
    title: current ? tr('Перейменувати папку') : tr('Нова папка'),
    body: html`<label>Назва папки<input type="text" class="box_input" maxlength="40" placeholder="Наприклад, Родина" value="${current?.name}"></label>`,
    buttons: [{ text: tr('Скасувати') }, { text: current ? tr('Зберегти') : tr('Створити'), primary: true, onClick: async () => {
      const name = input.value.trim();
      const result = current ? await put('/dialog-folders/' + current.id, { name }) : await post('/dialog-folders', { name });
      if (box.el.isConnected) await saved(result.id);
    } }],
  });
  const input = $('input', box.body);
  input.oninput = () => { box.buttons[1].disabled = !input.value.trim(); };
  input.oninput();
  input.onkeydown = (e) => { if (e.key === 'Enter' && !e.isComposing) box.buttons[1].click(); };
}

// Папки можна редагувати з панелі пошуку або вибрати для окремої розмови.
function folderList(folders, refresh, row, assign) {
  const active = row?.prefs.folder_id;
  const box = chatModal({
    title: row ? tr('Папка розмови') : tr('Папки розмов'), autofocus: false,
    body: html`<div class="dlg_folder_list">
      ${row ? html`<p>${row.name}</p>` : ''}
      ${row && active ? html`<button class="dlg_choose" data-folder="">${icon('x', 17)}Прибрати з папки</button>` : ''}
      ${folders.map((f) => html`<div class="dlg_folder_item">
        ${row ? html`<button class="dlg_choose" data-folder="${f.id}">${icon('folder', 18)}<span>${f.name}</span>${active === f.id ? icon('check', 18) : ''}</button>`
          : html`${icon('folder', 18)}<span>${f.name}</span>
            <button class="icon_btn" data-edit="${f.id}" aria-label="Перейменувати «${f.name}»">${icon('edit', 17)}</button>
            <button class="icon_btn danger" data-remove="${f.id}" aria-label="Видалити «${f.name}»">${icon('trash', 17)}</button>`}
      </div>`)}
      <button class="dlg_new_folder">${icon('plus', 18)}Нова папка</button>
      ${!row ? html`<p>Щоб додати чат до папки, відкрийте меню ⋯ біля його назви.</p>` : ''}
    </div>`,
  });
  for (const el of $$('[data-folder]', box.body)) el.onclick = () => busy(el, async () => {
    await assign(Number(el.dataset.folder) || null);
    box.close();
  }).catch(showError);
  $('.dlg_new_folder', box.body).onclick = () => {
    box.close();
    folderEditor(null, row ? assign : refresh);
  };
  for (const el of $$('[data-edit]', box.body)) el.onclick = () => {
    box.close();
    folderEditor(folders.find((f) => f.id === Number(el.dataset.edit)), refresh);
  };
  for (const el of $$('[data-remove]', box.body)) el.onclick = () => busy(el, async () => {
    const f = folders.find((item) => item.id === Number(el.dataset.remove));
    if (!await confirmBox(tr`Видалити папку «${f.name}»? Усі розмови збережуться.`, { ok: tr('Видалити') })) return;
    await del('/dialog-folders/' + f.id);
    box.close();
    await refresh();
  }).catch(showError);
}

export function bindDialogList(ctx, data, activeId, activeGroup, preview, pendingOf) {
  const root = $('.chat_list', ctx.el);
  const filter = $('.dlg_filter', root);
  const tabs = $$('.dlg_modes button', root);
  const folders = $('.dlg_folders', root);
  const dialogs = $('.dialogs', root);
  const empty = $('.dlg_empty', root);
  const reset = $('button', empty);
  let rows, menu, folderMarkup;
  let version = 0;
  function apply() {
    const query = filter.value.trim().toLowerCase();
    for (const tab of tabs) tab.setAttribute('aria-pressed', String(tab.dataset.mode === mode));
    for (const button of $$('button', folders)) button.setAttribute('aria-pressed', String(Number(button.dataset.folder) === folder));
    let count = 0;
    for (const row of rows) {
      const match = mode === 'unread' ? row.unread : mode === 'archive' ? row.prefs.archived
        : !row.prefs.archived && (mode === 'all' || !row.d.peer);
      row.el.hidden = !match || (folder !== null && row.prefs.folder_id !== folder) || !row.name.toLowerCase().includes(query);
      if (!row.el.hidden) count++;
    }
    dialogs.hidden = !count;
    empty.hidden = !!count;
    if (!count) {
      $('p', empty).textContent = query || folder ? tr('Розмов не знайдено') : emptyText[mode];
      reset.hidden = !query && !folder && mode === 'all';
    }
  }

  function render() {
    const available = data.folders || [];
    if (!available.some((item) => item.id === folder)) folder = null;
    const pills = String(html`${available.map((f) => html`<button data-folder="${f.id}" title="${f.name}">${icon('folder', 15)}<span>${f.name}</span></button>`)}`);
    if (pills !== folderMarkup) {
      folders.innerHTML = pills;
      folderMarkup = pills;
    }
    rows = [...data.items, ...(data.groups || [])].map((d) => {
      const key = d.peer ? 'peer/' + d.peer.id : 'group/' + d.id;
      return {
        d, key, name: d.peer?.name || d.title, prefs: data.settings?.[key] || {},
        unread: !!d.unread || d.state === 'invited',
        time: d.state === 'invited' ? Infinity : d.last_message?.created_at || d.updated_at,
      };
    }).sort((a, b) => Number(!!b.prefs.pinned) - Number(!!a.prefs.pinned) || b.time - a.time);
    $('button[data-mode=archive]', root).classList.toggle('has_unread', rows.some((r) => r.unread && r.prefs.archived));
    dialogs.innerHTML = String(html`${rows.map((row) => {
      const d = row.d;
      const active = d.peer ? d.peer.id === activeId : d.id === activeGroup;
      return dialogRow(row, active, preview, d.last_message && pendingOf(d.last_message));
    })}`);
    rows.forEach((row, i) => { row.el = dialogs.children[i]; });
    apply();
  }

  async function refresh() {
    if (!ctx.alive()) return;
    const request = ++version;
    const latest = await get('/dialogs');
    if (request !== version || !ctx.alive()) return;
    data = latest;
    render();
  }
  // Власна зміна також повертається через WebSocket. Якщо вже оновили список, не запитуємо його двічі.
  const later = debounce((scheduled) => {
    if (scheduled === version) refresh().catch(() => {});
  }, 300);
  for (const event of ['message_new', 'message_update', 'messages_read', 'group_changed', 'group_read', 'dialogs_changed', 'hello']) {
    ctx.onLeave(on(event, () => later(version)));
  }

  for (const tab of tabs) tab.onclick = () => {
    mode = tab.dataset.mode;
    folder = null;
    apply();
    dialogs.scrollTop = 0;
  };
  folders.onclick = (e) => {
    const button = e.target.closest('[data-folder]');
    if (!button) return;
    const id = Number(button.dataset.folder);
    folder = folder === id ? null : id;
    apply();
    dialogs.scrollTop = 0;
  };
  reset.onclick = () => {
    filter.value = '';
    resetMode();
    apply();
    filter.focus();
  };
  filter.oninput = apply;
  $('.dlg_manage', root).onclick = () => folderList(data.folders || [], refresh);
  const change = async (row, fields) => {
    await patch('/dialogs/' + row.key, fields);
    await refresh();
    if (ctx.alive() && fields.pinned) dialogs.scrollTop = 0;
  };
  const toggle = async (row, field) => {
    const enabled = !row.prefs[field];
    await change(row, { [field]: enabled });
    if (ctx.alive()) toast(field === 'pinned' ? (enabled ? tr('Розмову закріплено') : tr('Розмову відкріплено'))
      : (enabled ? tr('Розмову переміщено в архів') : tr('Розмову повернуто з архіву')));
  };

  dialogs.onclick = (e) => {
    const button = e.target.closest('.dlg_more');
    if (!button) return;
    const wrapper = button.closest('.dlg_wrap');
    const row = rows.find((r) => r.el === wrapper);
    if (!row) return;
    const { prefs } = row;
    const assigned = data.folders?.find((f) => f.id === prefs.folder_id);
    const head = html`<div class="dlg_tag_picker">
      ${Object.entries(dialogColors).map(([value, name]) => html`<button data-color="${value}" title="${name}" aria-label="${name}"
        aria-pressed="${String(prefs.color === value)}"><i class="dlg_dot">${prefs.color === value ? icon('check', 14) : ''}</i></button>`)}
      <button data-color="" title="Без позначки" aria-label="Без позначки">${icon('x', 16)}</button>
    </div>`;
    menu = popover(button, [
      { text: pinLabel(prefs), icon: 'tack', onClick: () => toggle(row, 'pinned') },
      { text: archiveLabel(prefs), icon: 'archive', onClick: () => toggle(row, 'archived') },
      { text: assigned ? tr`Папка «${assigned.name}»` : tr('До папки'), icon: 'folder',
        onClick: () => folderList(data.folders || [], refresh, row, (id) => change(row, { folder_id: id })) },
    ], { head });
    if (menu) for (const el of $$('button[data-color]', menu.el)) el.onclick = () => {
      menu.close();
      const color = el.dataset.color;
      change(row, { color: color && color !== prefs.color ? color : null }).catch(showError);
    };
  };
  ctx.onLeave(() => menu?.close());
  bindSwipe(dialogs, (el, field) => {
    const row = rows.find((r) => r.el === el);
    if (row) toggle(row, field).catch(showError);
  });
  render();
}

// Вертикальні рухи залишаються прокручуванням. Після горизонтального жесту не відкриваємо чат.
function bindSwipe(list, commit) {
  let drag;
  let blockClick = false;
  function cancel() {
    if (!drag) return;
    drag.row.classList.remove('dragging', 'to_pin', 'to_archive', 'ready');
    drag.row.style.removeProperty('--pull');
    drag = null;
  }
  list.addEventListener('pointerdown', (e) => {
    cancel();
    blockClick = false;
    const row = e.target.closest('.dlg_wrap');
    if (e.pointerType !== 'touch' || !e.isPrimary || !row || e.target.closest('button')) return;
    drag = { row, id: e.pointerId, x: e.clientX, y: e.clientY, dx: 0 };
  });
  list.addEventListener('pointermove', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const dx = e.clientX - drag.x;
    if (!blockClick) {
      const dy = e.clientY - drag.y;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 10) return;
      if (Math.abs(dx) < Math.abs(dy) * 1.4) return cancel();
      blockClick = true;
      drag.row.setPointerCapture(e.pointerId);
    }
    drag.dx = dx;
    const row = drag.row;
    row.classList.add('dragging');
    row.classList.toggle('ready', Math.abs(dx) >= 76);
    row.classList.toggle('to_pin', dx > 0);
    row.classList.toggle('to_archive', dx < 0);
    row.style.setProperty('--pull', Math.max(-104, Math.min(104, dx)) + 'px');
  });
  list.addEventListener('pointerup', (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const { row, dx } = drag;
    cancel();
    if (Math.abs(dx) >= 76) commit(row, dx > 0 ? 'pinned' : 'archived');
  });
  list.addEventListener('pointercancel', cancel);
  list.addEventListener('lostpointercapture', (e) => {
    if (drag?.row === e.target) cancel();
  });
  list.addEventListener('click', (e) => {
    if (blockClick && e.detail) {
      e.preventDefault();
      e.stopImmediatePropagation();
    }
    blockClick = false;
  }, true);
}
