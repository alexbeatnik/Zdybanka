import { api, normalizeServer, post, setToken, setServer, getServer, isApp } from '../api.js';
import { html, $, $$, formHandler, action, busy, setTitle } from '../ui.js';
import { icon, brandMark } from '../icons.js';
import { enterApp, applyTheme } from '../app.js';
import { desktop } from '../desktop.js';
import { LANGS, lang, setLang, tr } from '../i18n.js';

function serverLine() {
  if (!isApp) return '';
  return html`<div class="auth_server">Сервер: <b>${getServer().replace(/^https?:\/\//, '')}</b> · <a role="button" tabindex="0" data-act="change-server">змінити</a></div>`;
}

/** Мова — ще до входу: інакше хто не читає українською, до налаштувань не дійде. */
const langLine = () => html`<div class="auth_lang" role="group" aria-label="Мова · Language">${LANGS.map(([v, t]) => html`
  <button type="button" data-act="lang" data-lang="${v}" lang="${v}" aria-pressed="${String(v === lang)}">${t}</button>`)}</div>`;
action('lang', (b) => b.dataset.lang !== lang && setLang(b.dataset.lang));

function authBrand(name) {
  return html`<header class="auth_intro">
    <div class="auth_brand brand">${brandMark()}<span class="brand_name">${name.toLowerCase()}</span></div>
    <div class="auth_caption">
      <strong>Свої поруч.</strong>
      <p>Спілкуйтеся, діліться фото й слухайте музику разом у локальній мережі.</p>
    </div>
  </header>`;
}

function inlineError(form, message) {
  let alert = $('.auth_error', form);
  if (!alert) {
    alert = document.createElement('div');
    alert.className = 'auth_error';
    alert.setAttribute('role', 'alert');
    form.prepend(alert);
  }
  alert.textContent = message;
  alert.hidden = !message;
  if (message) alert.scrollIntoView({ block: 'nearest' });
}

async function submitAuth(form, fn) {
  inlineError(form, '');
  try {
    await busy($('[type=submit]', form), fn);
  } catch (e) {
    if (!form.isConnected) throw e;
    inlineError(form, e.message);
  }
}

function passwordField(register = false) {
  const id = register ? 'register-password' : 'login-password';
  return html`<div class="password_field">
    <label for="${id}">${register ? tr('Придумайте пароль') : tr('Пароль')}</label>
    <div class="password_control">
      <input id="${id}" name="password" type="password" required autocomplete="${register ? 'new-password' : 'current-password'}"${register ? html` minlength="6" placeholder="щонайменше 6 символів"` : ''}>
      <button type="button" class="icon_btn" data-act="show-password" aria-controls="${id}" aria-label="Показати пароль" aria-pressed="false" title="Показати пароль">${icon('eye', 18)}</button>
    </div>
  </div>`;
}

action('show-password', (button) => {
  const input = document.getElementById(button.getAttribute('aria-controls'));
  const visible = input.type === 'password';
  input.type = visible ? 'text' : 'password';
  button.setAttribute('aria-pressed', String(visible));
  button.title = visible ? tr('Приховати пароль') : tr('Показати пароль');
  button.setAttribute('aria-label', button.title);
  button.innerHTML = String(icon(visible ? 'eye-off' : 'eye', 18));
});

export function showAuth(tab = 'login') {
  const info = window.SERVER_INFO || {};
  const name = window.SITE_NAME || tr('Здибанка');
  const open = info.registration_open !== false;
  const first = info.has_users === false;
  // новий пристрій можна приєднати до свого профілю з іншого пристрою поруч (P2P, «Поруч» → «Це я»)
  const join = first && open && !!info.p2p;
  if (first && open) tab = 'register';
  if (!open) tab = 'login';
  setTitle(tab === 'login' ? tr('Вхід') : tr('Реєстрація'));
  document.body.className = 'auth_mode';
  applyTheme();
  const date = new Date();
  const today = new Date(date.getTime() - date.getTimezoneOffset() * 60000).toISOString().slice(0, 10);
  document.getElementById('app').innerHTML = String(html`
    <main class="auth">
      ${authBrand(name)}
      <section class="auth_panel">
        ${open && !first ? html`<div class="tabs" role="tablist" aria-label="Доступ до мережі">
          <button type="button" role="tab" id="tab-login" aria-controls="pane-login" tabindex="${tab === 'login' ? 0 : -1}" class="tab${tab === 'login' ? ' active' : ''}" data-act="auth-tab" data-tab="login" aria-selected="${String(tab === 'login')}">Вхід</button>
          <button type="button" role="tab" id="tab-register" aria-controls="pane-register" tabindex="${tab === 'register' ? 0 : -1}" class="tab${tab === 'register' ? ' active' : ''}" data-act="auth-tab" data-tab="register" aria-selected="${String(tab === 'register')}">Реєстрація</button>
        </div>` : ''}

        <div class="auth_pane" id="pane-login" role="tabpanel" aria-label="Вхід" data-pane="login"${tab === 'login' ? '' : ' hidden'}>
          <h1>З поверненням</h1>
          <div class="auth_sub">Увійдіть, щоб побачити, що нового в друзів.</div>
          <form class="auth_form" data-form="login" autocomplete="on">
            <label><span>Логін</span><input name="login" autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" required></label>
            ${passwordField()}
            <button type="submit" class="btn">Увійти ${icon('chevron-right', 16)}</button>
          </form>
          ${open ? '' : html`<div class="auth_sub" style="margin-top:18px">${first ? tr('Цей пристрій ще не налаштовано: перший обліковий запис створюють на ньому самому, у застосунку «Здибанка».') : tr('Реєстрацію закрито. Попросіть власника цього пристрою створити вам обліковий запис.')}</div>`}
        </div>

        ${open ? html`<div class="auth_pane" id="pane-register" role="tabpanel" aria-label="Реєстрація" data-pane="register"${tab === 'register' ? '' : ' hidden'}>
          <h1 class="only_new">Створіть профіль</h1>
          <h1 class="only_join">Приєднайте цей пристрій</h1>
          ${first ? html`<p class="auth_first">Ви першими налаштовуєте цей пристрій. Ваш обліковий запис стане його власником.</p>` : ''}
          ${join ? html`<button type="button" class="auth_join only_new" data-act="auth-join">
            ${icon('link', 21)}<span><small>Уже маєте профіль?</small>Приєднати цей пристрій</span>${icon('chevron-right', 18)}
          </button>
          <ol class="auth_steps only_join">
            <li>Придумайте логін і пароль для входу тут.</li>
            <li>Відкрийте Здибанку на обох пристроях в одній мережі Wi-Fi.</li>
            <li>У «Поруч» натисніть «Це я» біля свого імені. Звірте код і підтвердьте на іншому пристрої.</li>
          </ol>` : ''}
          <form class="auth_form" data-form="register">
            <div class="auth_row2 only_new">
              <label><span>Ім’я</span><input name="first_name" maxlength="50" required autocomplete="given-name"></label>
              <label><span>Прізвище</span><input name="last_name" maxlength="50" autocomplete="family-name"></label>
            </div>
            <div class="auth_row2 only_new">
              <label><span>Стать</span><select name="sex" required><option value="">Оберіть</option><option value="1">жіноча</option><option value="2">чоловіча</option></select></label>
              <label><span>Дата народження</span><input name="birthday" type="date" max="${today}"></label>
            </div>
            <label><span>Придумайте логін</span><input name="login" minlength="3" maxlength="64" required autocomplete="username" autocapitalize="off" autocorrect="off" spellcheck="false" placeholder="Від 3 символів"></label>
            ${passwordField(true)}
            <button type="submit" class="btn">Зареєструватися</button>
          </form>
          ${join ? html`<div class="auth_join_back only_join"><a role="button" tabindex="0" data-act="auth-join" data-off="1">Створити новий профіль</a></div>` : ''}
        </div>` : ''}
        ${serverLine()}
        ${langLine()}
      </section>
    </main>`);
  if (!matchMedia('(pointer: coarse)').matches) $(`[data-pane="${tab}"] input`)?.focus();
}

action('auth-tab', (el) => {
  const tab = el.dataset.tab;
  for (const t of $$('[data-act="auth-tab"]')) {
    t.classList.toggle('active', t === el);
    t.setAttribute('aria-selected', String(t === el));
    t.tabIndex = t === el ? 0 : -1;
  }
  for (const p of $$('.auth_pane')) {
    p.hidden = p.dataset.pane !== tab;
    if (p.hidden) $('[data-act="show-password"][aria-pressed="true"]', p)?.click();
  }
  setTitle(tab === 'login' ? tr('Вхід') : tr('Реєстрація'));
  el.focus();
});

document.addEventListener('keydown', (e) => {
  if (!e.target.matches('[data-act="auth-tab"]')) return;
  const tabs = $$('[data-act="auth-tab"]');
  let target;
  if (e.key === 'Home') target = tabs[0];
  if (e.key === 'End') target = tabs.at(-1);
  if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') target = tabs.find((t) => t !== e.target);
  if (target) {
    e.preventDefault();
    target.click();
  }
});

// «Приєднати цей пристрій»: лише логін і пароль для входу тут, профіль прийде з іншого пристрою
action('auth-join', (el) => {
  const on = !el.dataset.off;
  const pane = $('[data-pane="register"]');
  pane.classList.toggle('joining', on);
  for (const i of $$('.only_new input, .only_new select', pane)) i.disabled = on; // вимкнені поля не перевіряються
  $('[type=submit]', pane).textContent = on ? tr('Далі') : tr('Зареєструватися');
  setTitle(on ? tr('Приєднати пристрій') : tr('Реєстрація'));
  inlineError($('form', pane), '');
  $(on ? 'input[name=login]' : 'input[name=first_name]', pane).focus();
});

formHandler('login', async (f) => {
  await submitAuth(f, async () => {
    const r = await post('/auth/login', { login: f.login.value.trim(), password: f.password.value });
    setToken(r.token);
    await enterApp();
  });
});

formHandler('register', async (f) => {
  const joining = !!f.closest('.joining');
  await submitAuth(f, async () => {
    const r = await post('/auth/register', {
      // тимчасовий профіль: після «Це я» ім’я й решта прийдуть з іншого пристрою
      first_name: joining ? tr('Новий') : f.first_name.value.trim(),
      last_name: joining ? tr('пристрій') : f.last_name.value.trim(),
      sex: joining ? 0 : Number(f.sex.value),
      birthday: joining ? '' : f.birthday.value,
      login: f.login.value.trim(),
      password: f.password.value,
    });
    setToken(r.token);
    await enterApp();
    location.hash = joining ? '#/nearby?join=1' : '#/edit';
  });
});

/* ---------- Застосунок: вибір сервера ---------- */

/** Застосунок для комп’ютера може й сам бути сервером. */
function localServerBlock() {
  if (!desktop) return '';
  return html`
    <div class="srv_local">
      <h1>Цей комп’ютер — сервер</h1>
      <div class="auth_sub">Застосунок сам запустить сервер Здибанки. Телефони й інші комп’ютери в мережі підключатимуться до цього комп’ютера.</div>
      <form data-form="server-local" class="srv_local_form">
        <label class="srv_field"><span>Порт</span><input name="port" value="3000" inputmode="numeric" maxlength="5" aria-label="Порт сервера"></label>
        <input type="hidden" name="data_dir" value="">
        <div class="srv_dir"><span>Дані</span><code class="srv_dir_path">…</code><a role="button" tabindex="0" data-act="server-pick-dir">змінити</a></div>
        <button class="btn">Запустити сервер тут</button>
      </form>
    </div>
    <div class="srv_or"><span>або</span></div>`;
}

export function showServerSetup(error = '') {
  setTitle(tr('Підключення'));
  document.body.className = 'auth_mode';
  applyTheme();
  document.getElementById('app').innerHTML = String(html`
    <main class="auth">
      ${authBrand(tr('Здибанка'))}
      <section class="auth_panel server_setup">
        ${window.SERVER_INFO ? html`<button class="auth_return" data-act="cancel-setup">${icon('chevron-left', 16)}Назад</button>` : ''}
        ${error ? html`<div class="error_msg srv_error" role="alert">${error}</div>` : ''}
        ${localServerBlock()}
        ${desktop ? html`<h2>Сервер уже є в мережі</h2>` : html`<h1>Адреса сервера</h1>`}
        <div class="auth_sub">Її видно в консолі сервера після запуску, наприклад <b>192.168.0.10:3000</b>.</div>
        <form data-form="server-setup">
          <input name="server" value="${getServer()}" placeholder="192.168.0.10:3000" autocapitalize="off" autocorrect="off" inputmode="url" aria-label="Адреса сервера" required>
          <button class="btn">Підключитися</button>
        </form>
        <p class="hint" style="margin-top:14px">${icon('info', 14)} ${desktop ? tr('Комп’ютер') : tr('Телефон')} має бути в тій самій мережі, що й сервер.</p>
        ${langLine()}
      </section>
    </main>`);
  if (desktop) {
    desktop.server.status().then((s) => {
      const f = $('[data-form="server-local"]');
      if (!f) return;
      f.port.value = s.port;
      f.data_dir.value = s.data_dir === s.default_data_dir ? '' : s.data_dir;
      $('.srv_dir_path').textContent = s.data_dir;
    });
  }
}

formHandler('server-local', async (f) => {
  await busy($('button', f), async () => {
    let s;
    try {
      await desktop.server.configure({ mode: 'local', port: f.port.value.trim(), data_dir: f.data_dir.value });
      s = await desktop.server.start();
    } catch (e) {
      s = { error: e.message.replace(/^Error invoking remote method '[^']+': (Error: )?/, '') };
    }
    if (s.state !== 'running') {
      inlineError(f, tr`Сервер не запустився. ${s.error}`);
      return;
    }
    if (normalizeServer(s.url) !== getServer()) setToken(null);
    setServer(s.url);
    history.replaceState(null, '', '#/');
    location.reload();
  });
});

action('server-pick-dir', async () => {
  const dir = await desktop.server.pickDir();
  const f = $('[data-form="server-local"]');
  if (!dir || !f) return;
  f.data_dir.value = dir;
  $('.srv_dir_path').textContent = dir;
});

formHandler('server-setup', async (f) => {
  await busy($('button', f), async () => {
    try {
      const server = normalizeServer(f.server.value);
      const info = await api('/server-info', { server });
      // 'freetter' — сервер, ще не оновлений після перейменування застосунку
      if (!['zdybanka', 'freetter'].includes(info.app)) throw new Error(tr('За цією адресою не Здибанка'));
      // застосунок для комп’ютера: сервер деінде — власний (якщо працював) зупиняється
      if (desktop) await desktop.server.configure({ mode: 'remote' });
      if (server !== getServer()) {
        setToken(null);
        setServer(server);
        history.replaceState(null, '', '#/');
      }
      location.reload();
    } catch (e) {
      inlineError(f, tr`Не вдалося підключитися. ${e.message}`);
      f.server.focus();
    }
  });
});

action('change-server', () => showServerSetup());
action('cancel-setup', () => location.reload());
