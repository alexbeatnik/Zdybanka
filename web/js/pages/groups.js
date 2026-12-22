import { themeButton, bindTheme } from '../components/chat-tools.js';
import { get, post, on } from '../api.js';
import { html, $, $$, action, setTitle, avatarUrl, busy, modal, confirmBox, toast, showError,
  fmt, fdate, pl, autosize, debounce } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { go, reload } from '../router.js';
import { pickerButton, bindPicker } from '../components/chat-picker.js';
import { listPane } from '../components/dialog-list.js';
import { bindList, messageLog, bindLog, draft, draftKey } from './messages.js';
import { tr } from '../i18n.js';

const endpoint = (id) => '/chats/' + id;
const href = (id) => '/chat/group/' + id;
const groupKey = (id) => 'group/' + id;
const numberOf = (g) => pl(g.members.filter((m) => m.state === 'active').length, 'учасник', 'учасники', 'учасників');

async function chooseFriends(group) {
  const data = await get('/users/' + me().id + '/friends', { limit: 500 });
  const existing = new Set(group?.members.map((m) => m.user_id));
  const friends = data.items.filter((u) => !existing.has(u.id));
  const limit = 32 - (group ? existing.size : 1);
  const dialog = modal({
    title: group ? tr('Запросити друзів') : tr('Нова група'),
    body: html`<div class="group_setup">
      ${group ? '' : html`<label>Назва групи<input name="title" class="box_input" maxlength="80" placeholder="Наприклад, Похід у Карпати"></label>`}
      <div class="group_pick_head"><b>Друзі</b><span class="muted group_count"></span></div>
      ${friends.length && limit ? html`
        <input type="search" class="box_input" placeholder="Знайти друга" aria-label="Знайти друга">
        <div class="pick_people">${friends.map((u) => html`
          <label class="pick_person" data-name="${u.name.toLowerCase()}">
            <img src="${avatarUrl(u)}" alt=""><span>${u.name}</span><input type="checkbox" value="${u.id}">
          </label>`)}</div>
        <p class="hint">Друзі побачать нові повідомлення після вступу. Між пристроями повідомлення передає вузол засновника групи.</p>`
        : html`<p class="hint">${limit ? tr('Немає друзів, яких можна запросити.') : tr('У групі вже 32 людини.')}</p>`}
    </div>`,
    buttons: [
      { text: tr('Скасувати') },
      { text: group ? tr('Запросити') : tr('Створити'), primary: true, disabled: true, onClick: async (box) => {
        const members = $$('input:checked', box.body).map((c) => Number(c.value));
        if (group) {
          await post(endpoint(group.id) + '/invite', { members });
          toast(tr('Запрошення надіслано'));
        } else {
          const result = await post('/chats', { title: $('[name=title]', box.body).value.trim(), members });
          go(href(result.id));
        }
      } },
    ],
  });
  const filter = $('input[type=search]', dialog.body);
  if (!filter) return;
  dialog.body.oninput = () => {
    const n = $$('input:checked', dialog.body).length;
    $('.group_count', dialog.body).textContent = tr('Вибрано ') + n + tr(' з ') + limit;
    dialog.buttons[1].disabled = !n || (!group && !$('[name=title]', dialog.body).value.trim());
    for (const row of $$('.pick_person', dialog.body)) {
      row.style.display = row.dataset.name.includes(filter.value.trim().toLowerCase()) ? '' : 'none';
      const check = $('input', row);
      check.disabled = !check.checked && n >= limit;
    }
  };
  dialog.body.oninput();
}

action('new-group', () => chooseFriends());

function showMembers(g) {
  const box = modal({
    title: g.title,
    body: html`<div class="group_pick_head"><b>${numberOf(g)}</b>
        ${g.owner ? html`<button type="button" class="btn btn_small add_people">${icon('plus', 16)}Запросити</button>` : ''}
      </div>
      <div class="group_members">${g.members.map((m, i) => html`
        <div class="group_person">
          <span class="group_initial">${m.name.slice(0, 1)}</span>
          <span>${m.name}${m.token === g.self ? tr(' (ви)') : ''}<small>${m.owner ? tr('Засновник') : m.state === 'invited' ? tr('Запрошення надіслано') : tr('Учасник')}</small></span>
          ${g.owner && !m.owner ? html`<button class="icon_btn" data-index="${i}" aria-label="Вилучити ${m.name}" title="Вилучити">${icon('x', 18)}</button>` : ''}
        </div>`)}</div>
      <p class="hint">Повідомлення між пристроями передає вузол засновника. Якщо він офлайн, вони чекатимуть на зв’язок.</p>`,
    buttons: g.owner ? [{ text: tr('Закрити групу'), onClick: async () => {
      if (!(await confirmBox(tr('Історію групи буде видалено. На інших пристроях група зникне після синхронізації. Закрити групу для всіх?'), { ok: tr('Закрити групу') }))) return false;
      await leave(g.id, 'close');
    } }] : [{ text: tr('Вийти з групи'), onClick: async () => {
      if (!(await confirmBox(tr('Після виходу історія цієї групи буде недоступна.'), { ok: tr('Вийти') }))) return false;
      await leave(g.id);
    } }],
  });
  const add = $('.add_people', box.body);
  if (add) add.onclick = () => {
    box.close();
    chooseFriends(g).catch(showError);
  };
  for (const button of $$('[data-index]', box.body)) button.onclick = async () => {
    const member = g.members[Number(button.dataset.index)];
    if (!(await confirmBox(tr`Вилучити ${member.name} з групи?`, { ok: tr('Вилучити') }))) return;
    try {
      await busy(button, () => post(endpoint(g.id) + '/remove', { token: member.token }));
      box.close();
    } catch (e) { showError(e); }
  };
}

async function leave(id, action = 'leave') {
  await post(endpoint(id) + '/' + action);
  exitGroup(id);
}

function exitGroup(id) {
  try { sessionStorage.removeItem(draftKey(groupKey(id))); } catch {}
  go('/chat');
}

function messages(lines) {
  return html`${lines.map((m) => html`
    <div class="im_msg ${m.out ? 'out' : 'in'}" data-line="${m.id}">
      <div class="bubble">
        ${m.out ? '' : html`<b class="group_sender">${m.name}</b>`}
        <span class="im_text">${fmt(m.text)}</span>
        <span class="im_meta">${m.pending ? html`${icon('clock', 13)}Чекає на зв’язок · ` : ''}${fdate(m.created_at)}</span>
      </div>
    </div>`)}`;
}

function invitation(g) {
  return html`<div class="group_invite">
    <span class="group_icon">${icon('users', 34)}</span>
    <h2>${g.title}</h2>
    ${g.state === 'invited' ? html`
      <p>${g.host} запрошує вас до групи. Після вступу учасники побачать ваше ім’я, а ви отримаєте доступ до нових повідомлень.</p>
      <button class="btn" data-act="group-join" data-id="${g.id}">Приєднатися</button>`
      : html`<p>Запрошення прийнято. Чекаємо на зв’язок із пристроєм засновника групи.</p>`}
    <button class="btn btn_gray" data-act="group-decline" data-id="${g.id}">${g.state === 'invited' ? tr('Відхилити') : tr('Скасувати вступ')}</button>
  </div>`;
}

action('group-join', async (el) => {
  await busy(el, () => post(endpoint(el.dataset.id) + '/join'));
  if (el.isConnected) reload();
});
action('group-decline', (el) => leave(Number(el.dataset.id)));

export async function groupPage(ctx) {
  const id = Number(ctx.params.id);
  const api = endpoint(id);
  let changed = false;
  const stopWatching = on('group_changed', (event) => {
    if (event.id === id) changed = true;
  });
  const [initial, dialogs] = await Promise.all([get(api), get('/dialogs')]).finally(stopWatching);
  if (!ctx.alive()) return;
  let g = initial;
  const active = g.state === 'active';
  setTitle(g.title);
  ctx.render(html`<div class="chat_layout has_peer">
    ${listPane()}
    <section class="chat_pane group_pane">
      <div class="chat_head">
        <a href="#/chat" class="icon_btn chat_back" aria-label="До розмов">${icon('chevron-left', 22)}</a>
        <div class="chat_peer">
          <span class="group_icon">${icon('users', 22)}</span>
          <span style="min-width:0"><span class="chat_peer_name">${g.title}</span>
            <span class="im_status">${active ? numberOf(g) : tr('Запрошення')}</span></span>
        </div>
        ${active ? html`${themeButton()}<button type="button" class="icon_btn group_info" aria-label="Учасники групи" title="Учасники групи">${icon('more', 22)}</button>` : ''}
      </div>
      ${active ? html`
        ${messageLog(html`
          <div class="im_more_wrap"><button class="im_more" type="button">Попередні повідомлення</button></div>
          <div class="im_rows"></div>
        `, true)}
        <form class="im_form group_form">
          <div class="im_form_main">${pickerButton()}<textarea rows="1" maxlength="4000" placeholder="Повідомлення в групу…" aria-label="Повідомлення в групу"></textarea></div>
          <button class="im_send" aria-label="Надіслати">${icon('send', 20)}</button>
        </form>` : invitation(g)}
    </section>
  </div>`);
  bindList(ctx, dialogs, 0, id);
  const log = active ? bindLog(ctx) : null;
  if (active) bindTheme(ctx, groupKey(id));
  const lines = new Map();
  const key = draftKey(groupKey(id));
  let lastRead = 0;
  let revision = 0;
  const atEnd = () => log.scrollHeight - log.scrollTop - log.clientHeight < 50;
  const read = () => {
    const through = g.items.length ? Math.max(...g.items.map((m) => m.id)) : 0;
    if (!ctx.alive() || !active || !through || through <= lastRead || document.hidden || !atEnd()) return;
    lastRead = through;
    post(api + '/read', { through }).catch(() => { lastRead = 0; });
  };
  const renderLines = (page, older = false) => {
    const height = log.scrollHeight;
    const follow = !older && (atEnd() || page.items.at(-1)?.out);
    const first = Math.min(...lines.keys());
    for (const m of page.items) lines.set(m.id, m);
    if (older || !lines.size || Math.min(...page.items.map((m) => m.id)) <= first) $('.im_more', log).hidden = !page.has_more;
    // як у засновника групи (version) — однаково в усіх; ще не підтверджене — у кінці
    const order = (a, b) => (a.version == null) - (b.version == null) || (a.version ?? 0) - (b.version ?? 0) || a.id - b.id;
    $('.im_rows', log).innerHTML = String(lines.size ? messages([...lines.values()].sort(order))
      : html`<div class="im_empty">${icon('chat', 32)}<p>Тут ще немає повідомлень.</p>
          ${g.owner && g.members.every((m) => m.owner || m.state === 'invited') ? tr('Чекаємо на друзів. Вони бачитимуть повідомлення з моменту вступу.') : tr('Напишіть перше повідомлення групі.')}</div>`);
    if (older) log.scrollTop += log.scrollHeight - height;
    else if (follow) log.scrollTop = log.scrollHeight;
    read();
  };
  const refresh = debounce(async () => {
    if (!ctx.alive()) return;
    const n = ++revision;
    try {
      const next = await get(api);
      if (!ctx.alive() || n !== revision) return;
      if (next.state !== g.state) return reload();
      g = next;
      if (active) {
        $('.im_status', ctx.el).textContent = numberOf(g);
        renderLines(g);
      }
    } catch (e) {
      if (!ctx.alive()) return;
      if (e.status === 404) exitGroup(id);
      else showError(e);
    }
  }, 90);
  ctx.onLeave(on('group_changed', (event) => {
    if (event.id !== id) return;
    if (event.removed) exitGroup(id);
    else refresh();
  }));
  ctx.onLeave(on('hello', refresh));
  if (changed) refresh();
  if (!active) return;
  $('.group_info', ctx.el).onclick = () => showMembers(g);
  renderLines(g);
  log.scrollTop = log.scrollHeight;
  log.addEventListener('scroll', read);
  document.addEventListener('visibilitychange', read);
  ctx.onLeave(() => document.removeEventListener('visibilitychange', read));
  read();
  const more = $('.im_more', log);
  more.onclick = () => busy(more, async () => {
    const page = await get(api, { before_id: Math.min(...lines.keys()) });
    if (ctx.alive()) renderLines(page, true);
  }).catch(showError);

  const form = $('.group_form', ctx.el);
  const ta = $('textarea', form);
  ta.value = draft(groupKey(id));
  autosize(ta, 180);
  bindPicker(ctx, form);
  ta.oninput = () => {
    try {
      if (ta.value) sessionStorage.setItem(key, ta.value);
      else sessionStorage.removeItem(key);
    } catch {}
  };
  ta.onkeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && !matchMedia('(pointer: coarse)').matches) {
      e.preventDefault();
      form.requestSubmit();
    }
  };
  form.onsubmit = (e) => {
    e.preventDefault();
    const value = ta.value;
    if (!value.trim()) return ta.focus();
    busy($('.im_send', form), async () => {
      await post(api + '/messages', { text: value });
      if (ta.value === value) {
        ta.value = '';
        ta.dispatchEvent(new Event('input'));
      }
      if (ctx.alive()) {
        ta.focus();
        refresh();
      }
    }).catch(showError);
  };
}
