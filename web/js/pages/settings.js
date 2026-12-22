import { get, post, patch, del, getToken, getServer, isApp } from '../api.js';
import { html, $, $$, formHandler, action, setTitle, pageHead, tabs, busy, toast, fdate, confirmBox, modal, avatarUrl, showError } from '../ui.js';
import { icon } from '../icons.js';
import { me, setMe } from '../state.js';
import { showServerSetup } from './auth.js';
import { applyTheme, ACCENTS, leaveApp } from '../app.js';
import { reload } from '../router.js';
import { desktop, isLocalServer } from '../desktop.js';
import { closeDock } from '../videodock.js';
import { devicesBlock } from './nearby.js';
import { spaceSettings } from '../components/space.js';
import { aboutBlock } from '../components/about.js';
import { bindUpdateSettings } from '../components/updates.js';
import { tones, selectedTone, soundEnabled, enableMessageAudio, playMessageSound } from '../message-sound.js';
import { LANGS, lang, setLang, tr } from '../i18n.js';

const ACCENT_NAMES = { teal: tr('Бірюзовий'), violet: tr('Фіалковий'), coral: tr('Кораловий'), blue: tr('Синій'), rose: tr('Рожевий') };

const themes = [['light', tr('Світла')], ['dark', tr('Темна')], ['auto', tr('Як у системі')]];

function appearance(u) {
  const theme = u.theme || 'auto';
  const accent = u.accent || 'teal';
  const sound = soundEnabled();
  const tone = selectedTone();
  return html`<section class="settings_block appearance" id="pref-look">
    <div class="sub_head">${icon('sun', 20)}Оформлення<small class="prefs_saved" role="status"></small></div>
    <div class="theme_pick" role="radiogroup" aria-label="Тема">
      ${themes.map(([v, t]) => html`
        <label class="theme_opt">
          <span class="theme_sample ts_${v}" aria-hidden="true"><i></i><i></i><i></i></span>
          <span class="theme_name"><input type="radio" name="theme" value="${v}" ${theme === v ? 'checked' : ''}>${t}</span>
        </label>`)}
    </div>
    <div class="settings_label">Акцентний колір <span class="accent_name">${ACCENT_NAMES[accent]}</span></div>
    <div class="accent_pick" role="radiogroup" aria-label="Акцентний колір">
      ${Object.entries(ACCENTS).map(([k, c]) => html`
        <label class="accent_opt" title="${ACCENT_NAMES[k]}" style="color:${c}"><input type="radio" name="accent" value="${k}" aria-label="${ACCENT_NAMES[k]}" ${accent === k ? 'checked' : ''}>${icon('check', 18)}</label>`)}
    </div>
    <label class="sound_setting">${icon('globe', 19)}<span>Мова · Language<small>На цьому пристрої</small></span>
      <select class="lang_pick" aria-label="Мова · Language">${LANGS.map(([v, t]) => html`<option value="${v}" ${v === lang ? 'selected' : ''}>${t}</option>`)}</select>
    </label>
    <label class="sound_setting">${icon('bell', 19)}<span>Звук повідомлень<small>На цьому пристрої</small></span>
      <input type="checkbox" class="sound_toggle" role="switch" ${sound ? 'checked' : ''}>
    </label>
    <div class="sound_controls">
      <select class="sound_pick" aria-label="Мелодія повідомлень" ${sound ? '' : 'disabled'}>
        ${tones.map(({ id, name }) => html`<option value="${id}" ${id === tone.id ? 'selected' : ''}>${name}</option>`)}
      </select>
      <button type="button" class="btn btn_gray sound_preview" ${sound ? '' : 'disabled'}>${icon('play', 16)}Прослухати</button>
    </div>
  </section>`;
}

// Один запит за раз. Кожна наступна зміна надсилає обидва значення разом.
function bindAppearance(root, u) {
  let saved = { theme: u.theme || 'auto', accent: u.accent || 'teal' };
  let pending, saving = false;
  const token = getToken();
  const status = $('.prefs_saved', root);
  const chosen = (name) => $(`input[name="${name}"]:checked`, root).value;
  const paint = ({ theme, accent }) => {
    applyTheme(theme, accent);
    $('.accent_name', root).textContent = ACCENT_NAMES[accent];
  };
  async function change() {
    pending = { theme: chosen('theme'), accent: chosen('accent') };
    paint(pending);
    if (saving) return;
    saving = true;
    status.textContent = tr('Збереження…');
    try {
      while (pending && getToken() === token) {
        const next = pending;
        pending = null;
        try {
          const { user } = await patch('/me/settings', next);
          if (getToken() !== token) return;
          saved = { theme: user.theme, accent: user.accent };
          if (!pending) {
            setMe(saved);
            status.textContent = tr('Збережено');
          }
        } catch (e) {
          if (pending || getToken() !== token) continue;
          for (const [name, value] of Object.entries(saved)) $(`input[name="${name}"][value="${value}"]`, root).checked = true;
          setMe(saved);
          paint(saved);
          status.textContent = tr('Не збережено');
          showError(e);
        }
      }
    } finally {
      saving = false;
    }
  }
  for (const radio of $$('input[type=radio]', root)) radio.onchange = change;
  $('.lang_pick', root).onchange = (e) => setLang(e.target.value);
  const pick = $('.sound_pick', root);
  const preview = $('.sound_preview', root);
  $('.sound_toggle', root).onchange = (e) => {
    const enabled = e.target.checked;
    localStorage.setItem('zd_sound', enabled ? 'on' : 'off');
    pick.disabled = preview.disabled = !enabled;
    if (enabled) enableMessageAudio();
  };
  pick.onchange = () => localStorage.setItem('zd_message_tone', pick.value);
  preview.onclick = async () => {
    if (!await playMessageSound({ preview: true })) toast(tr('Не вдалося відтворити звук.'));
  };
}

function sessionList(items) {
  const rows = [...items].sort((a, b) => Number(b.current) - Number(a.current));
  return html`
    <div class="sub_head">${icon('monitor', 20)}Активні сеанси <span class="head_cnt">${items.length}</span></div>
    <p class="hint">Входи у ваш обліковий запис на цьому сервері.</p>
    <div class="sessions">${rows.map((s) => html`
      <div class="session_row">
        <span class="near_device_ico">${icon(/Android|iPhone|iPad/.test(s.device || '') ? 'phone' : 'monitor', 20)}</span>
        <div><b>${shortDevice(s.device)}</b>${s.current ? html` <span class="chip chip_accent">цей сеанс</span>` : ''}
          <small>Вхід · ${fdate(s.created_at)}</small>
          ${s.current ? '' : html`<small>Активність · ${fdate(s.last_used)}</small>`}
        </div>
        ${!s.current && s.id ? html`<button class="btn btn_small btn_gray" data-act="end-session" data-id="${s.id}"
          data-label="${shortDevice(s.device)} · ${fdate(s.created_at)}">Завершити</button>` : ''}
      </div>`)}</div>
    ${items.length > 1 ? html`<button class="btn btn_gray btn_small" data-act="logout-others">Завершити всі інші сеанси</button>` : ''}`;
}

function account(u) {
  return html`
    <section class="settings_block" id="pref-access">
      <div class="sub_head">${icon('lock', 20)}Пароль</div>
      <form class="edit_form" data-form="password">
        ${[['old_password', tr('Поточний пароль')], ['new_password', tr('Новий пароль')], ['new_password2', tr('Ще раз')]].map(([field, title]) => html`
          <label class="form_row"><span class="form_label">${title}</span><span class="form_input">
            <input type="password" name="${field}" ${field === 'old_password' ? html`autocomplete="current-password"` : html`minlength="6" autocomplete="new-password"`} required>
          </span></label>`)}
        <label class="check_row"><input type="checkbox" name="logout_others" checked> Вийти на всіх інших пристроях</label>
        <button class="btn">Змінити пароль</button>
      </form>
    </section>
    <section class="settings_block">
      <div class="sub_head">${icon('user', 20)}Логін</div>
      <form class="edit_form" data-form="login-change">
        <label class="form_row"><span class="form_label">Логін для входу</span><span class="form_input">
          <input name="login" value="${u.login}" minlength="3" maxlength="64" autocapitalize="off" required></span></label>
        <button class="btn">Зберегти</button>
      </form>
    </section>`;
}

/**
 * Шапка налаштувань. Своє й те, що стосується пристрою (device.js), — дві вкладки однієї сторінки. jumps — [id блока, назва, значок]: кнопки під шапкою.
 */
export function prefsHeader(tab, jumps) {
  const u = me();
  return html`
    <header class="prefs_header page_block">
      ${pageHead(tr('Налаштування'))}
      <div class="prefs_profile">
        <a href="#/u/${u.id}"><img src="${avatarUrl(u)}" alt="">${u.name}</a>
        <a class="btn btn_small btn_gray" href="#/edit">${icon('edit', 16)}Редагувати профіль</a>
      </div>
      ${u.is_owner ? tabs([
        { key: 'own', text: tr('Мої налаштування'), href: '#/settings' },
        { key: 'device', text: tr('Цей пристрій'), href: '#/settings?tab=device' },
      ], tab) : ''}
    </header>
    <nav class="prefs_nav" aria-label="Розділи налаштувань">
      ${jumps.filter(Boolean).map(([id, label, glyph]) => html`<button type="button" data-jump="${id}">${icon(glyph, 16)}${label}</button>`)}
    </nav>`;
}

export function bindJumps(root) {
  $('.prefs_nav', root).onclick = (e) => {
    const id = e.target.closest('[data-jump]')?.dataset.jump;
    if (!id) return;
    const target = document.getElementById(id);
    target.tabIndex = -1;
    target.focus({ preventScroll: true });
    target.scrollIntoView({ block: 'start' });
  };
}

export async function settingsPage(ctx) {
  setTitle(tr('Налаштування'));
  const p2p = window.SERVER_INFO?.p2p;
  const [sessions, local, space, linked] = await Promise.all([
    get('/me/sessions'), desktop ? desktop.server.status() : null,
    p2p ? get('/p2p/space').catch(() => null) : null,
    p2p ? get('/p2p/devices').catch(() => null) : null,
  ]);
  if (!ctx.alive()) return;
  const u = me();
  ctx.render(html`
    <div class="settings">
      ${prefsHeader('own', [
        ['pref-look', tr('Оформлення'), 'sun'],
        ['pref-access', tr('Доступ'), 'lock'],
        ['pref-devices', tr('Пристрої'), 'monitor'],
        space && ['pref-space', tr('Сховище'), 'download'],
        isApp && ['pref-server', tr('Сервер'), 'server'],
        ['pref-about', tr('Про застосунок'), 'info'],
      ])}
      <div class="prefs_grid">
        <div class="prefs_column">
          ${appearance(u)}
          ${account(u)}
          ${aboutBlock()}
        </div>
        <div class="prefs_column" id="pref-devices">
          <section class="settings_block prefs_sessions">${sessionList(sessions.items)}</section>
          ${linked?.devices?.length ? devicesBlock(linked) : p2p ? html`<a class="btn btn_gray" href="#/nearby">Мої пристрої в «Поруч»</a>` : ''}
          ${space ? html`<div id="pref-space">${spaceSettings(space)}</div>` : ''}
          ${local?.mode === 'local' ? localServerSettings(local) : isApp ? html`
            <div class="settings_block" id="pref-server">
              <div class="sub_head">${icon('server', 18)} Сервер</div>
              <p>Підключено до <b>${getServer()}</b>.</p>
              <button class="btn btn_gray btn_small" data-act="settings-server">Змінити сервер</button>
            </div>` : ''}
        </div>
      </div>
      <div class="prefs_exit">
        <button class="btn btn_outline" data-act="logout">${icon('logout', 18)}Вийти з облікового запису</button>
        ${window.SERVER_INFO?.can_reset && u.is_owner ? html`<details class="prefs_reset">
          <summary>Очистити профіль</summary>
          <p>Буде видалено ваш профіль, дописи, медіа й повідомлення на цьому пристрої. Дані на інших пристроях залишаться.</p>
          <button class="btn btn_outline btn_danger" data-act="device-reset">${icon('trash', 18)}Очистити профіль</button>
        </details>` : ''}
      </div>
    </div>`);
  bindAppearance($('.appearance', ctx.el), u);
  bindUpdateSettings(ctx.el);
  bindJumps(ctx.el);
}

/** Застосунок для комп’ютера, який сам є сервером. */
function localServerSettings(s) {
  const mac = desktop.platform === 'darwin';
  return html`
    <div class="settings_block srv_settings" id="pref-server">
      <div class="sub_head">${icon('server', 18)} Сервер на цьому комп’ютері</div>
      <p>${s.state === 'running' ? tr('Сервер працює.') : html`<b class="danger_text">Сервер не працює${s.error ? `: ${s.error}` : ''}</b>`}
        ${mac ? tr('Він зупиняється, коли ви виходите із застосунку (закрите вікно його не зупиняє).') : tr('Він працює, поки відкритий застосунок.')}</p>
      ${s.addresses.length ? html`<div class="srv_addrs"><span class="settings_label">Адреса для телефонів та інших комп’ютерів у мережі</span>
        ${s.addresses.map((a) => html`<code>${a}</code>`)}</div>` : html`<p class="hint">Комп’ютер не підключений до мережі — інші пристрої не бачитимуть сервер.</p>`}
      <p class="hint">Дані: ${s.data_dir} · порт ${s.port}</p>
      <div class="srv_buttons">
        <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="server-restart">${icon('repeat', 15)}Перезапустити</a>
        <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="server-log">${icon('info', 15)}Журнал сервера</a>
        <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="server-open-data">${icon('folder', 15)}Тека з даними</a>
        <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="settings-server">${icon('server', 15)}Змінити</a>
      </div>
    </div>`;
}

action('server-restart', async (el) => {
  if (!(await confirmBox(tr('Перезапустити сервер? Усі, хто зараз у мережі, на кілька секунд втратять зв’язок.'), { ok: tr('Перезапустити') }))) return;
  const s = await busy(el, () => desktop.server.restart());
  if (s.state === 'running') toast(tr('Сервер перезапущено'));
  else throw new Error(tr`Сервер не запустився: ${s.error}`);
  reload();
});

action('server-log', async () => {
  const log = await desktop.server.log();
  const box = modal({
    title: tr('Журнал сервера'),
    width: 760,
    body: html`<pre class="srv_log">${log || tr('Порожньо')}</pre>`,
    buttons: [{ text: tr('Закрити'), primary: true }],
  });
  const pre = $('.srv_log', box.body);
  pre.scrollTop = pre.scrollHeight;
});

action('server-open-data', () => desktop.server.openData());

function shortDevice(ua) {
  if (!ua) return tr('Невідомий пристрій');
  const os = /Android/.test(ua) ? 'Android' : /iPhone|iPad/.test(ua) ? 'iOS' : /Mac OS/.test(ua) ? 'macOS' : /Windows/.test(ua) ? 'Windows' : /Linux/.test(ua) ? 'Linux' : '';
  const br = /Edg\//.test(ua) ? 'Edge' : /Firefox\//.test(ua) ? 'Firefox' : /Chrome\//.test(ua) ? 'Chrome' : /Safari\//.test(ua) ? 'Safari' : ua.split(/[ /]/)[0];
  return [br, os].filter(Boolean).join(', ');
}

formHandler('password', async (f) => {
  if (f.new_password.value !== f.new_password2.value) throw new Error(tr('Нові паролі не збігаються'));
  await busy($('button', f), () => post('/me/password', {
    old_password: f.old_password.value,
    new_password: f.new_password.value,
    logout_others: f.logout_others.checked,
  }));
  const refresh = f.logout_others.checked;
  f.reset();
  toast(tr('Пароль змінено'));
  if (refresh) await refreshSessions(f);
});

formHandler('login-change', async (f) => {
  const r = await busy($('button', f), () => patch('/me/settings', { login: f.login.value.trim() }));
  if (r && f.isConnected) setMe({ login: r.user.login });
  toast(tr('Логін змінено'));
});

async function refreshSessions(el) {
  const panel = el.closest('.settings')?.querySelector('.prefs_sessions');
  if (!panel?.isConnected) return;
  const result = await get('/me/sessions');
  if (panel.isConnected) panel.innerHTML = String(sessionList(result.items));
}

action('end-session', async (el) => {
  if (!(await confirmBox(tr('На цьому пристрої доведеться увійти знову.'), {
    title: tr`Завершити сеанс «${el.dataset.label}»?`, ok: tr('Завершити'),
  })) || !el.isConnected) return;
  await busy(el, async () => {
    await del('/me/sessions/' + encodeURIComponent(el.dataset.id));
    await refreshSessions(el);
    toast(tr('Сеанс завершено'));
  });
});

action('logout-others', async (el) => {
  if (!(await confirmBox(tr('Завершити всі сеанси, крім поточного?'))) || !el.isConnected) return;
  await busy(el, async () => {
    await post('/me/sessions/logout-others');
    await refreshSessions(el);
  });
});

action('settings-server', () => {
  closeDock();
  showServerSetup();
});

/* ---------- Очистити профіль (лише власник, лише в застосунку: сервер стирає дані й запускається знову) ---------- */

action('device-reset', () => {
  modal({
    title: tr('Очистити профіль на цьому пристрої?'),
    body: html`
      <div class="box_text">
        <p>З цього пристрою зникне все: профіль, дописи, фото, відео, музика, повідомлення, друзі й інші облікові записи, якщо вони тут є. Повернути це не вийде.</p>
        <p>На інших ваших пристроях і в друзів усе лишиться: щоб мати тут свій профіль знову, приєднайте цей пристрій до нього.</p>
      </div>
      <label class="reset_pass"><span>Ваш пароль</span><input type="password" name="reset_password" autocomplete="current-password" required></label>`,
    buttons: [
      { text: tr('Очистити все'), primary: true, onClick: async ({ body }) => {
        const password = $('input', body).value;
        if (!password) throw new Error(tr('Введіть пароль'));
        await post('/device/reset', { password });
        await afterReset();
      } },
      { text: tr('Скасувати') },
    ],
  });
});

/** Сервер стирає все й запускається знову — чекаємо, поки він відповість уже порожній, і показуємо перший запуск. */
async function afterReset() {
  // збережене для перегляду без мережі теж з цього профілю
  if (await isLocalServer().catch(() => false)) await desktop.clear().catch(() => {});
  const until = Date.now() + 90000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, 1000));
    const info = await get('/server-info').catch(() => null);
    if (info?.has_users === false) break;
  }
  await leaveApp();
}
