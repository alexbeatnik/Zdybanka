import { get, post, patch, del, emit } from '../api.js';
import { html, $, action, formHandler, setTitle, modal, confirmBox, toast, fdate, fsize, avatarUrl, busy, popover, groupAvatarUrl, pl, showError } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { reload } from '../router.js';
import { dirHref, forgetDiskFolders } from './library.js';
import { bindJumps, prefsHeader } from './settings.js';
import { connectDirect } from '../components/disk-direct.js';
import { tr } from '../i18n.js';

/** Вкладка «Адміністрування» в налаштуваннях: те, що спільне для всіх на цьому сервері. */
export async function adminPage(ctx) {
  if (!me().is_admin) throw Object.assign(new Error(tr('Лише для адміністратора')), { status: 404 });
  setTitle(tr('Адміністрування'));
  const [stats, settings, users, tg, lib] = await Promise.all([get('/admin/stats'), get('/admin/settings'), get('/admin/users'), get('/admin/telegram'), get('/admin/library')]);
  ctx.render(html`
    <div class="settings admin">
      ${prefsHeader('admin', [
        ['admin-disk', tr('Папки з диска'), 'server'],
        ['admin-news', tr('Новини'), 'newspaper'],
        ['admin-people', tr('Люди'), 'users'],
      ])}
      <div class="settings_block">
      <div class="admin_stats">
        ${[
          ['users', tr('Люди'), stats.users], ['edit', tr('Дописи'), stats.posts], ['comment', tr('Коментарі'), stats.comments], ['chat', tr('Повідомлення'), stats.messages],
          ['globe', tr('Канали'), stats.channels], ['image', tr('Фото'), stats.photos], ['video', tr('Відео'), stats.videos], ['music', tr('Треки'), stats.audios],
        ].map(([ic, l, v]) => html`<div class="stat">${icon(ic, 18)}<b>${v}</b><span>${l}</span></div>`)}
      </div>
      <div class="admin_disk">${icon('server', 16)} ${stats.files} файлів · ${fsize(stats.disk_bytes)} · <code>${stats.data_dir}</code></div>
      <div class="admin_disk">${icon('sparkle', 16)} ${!stats.media.enabled ? tr('Стиснення медіа вимкнено (MEDIA_COMPRESS=0)')
        : stats.media.ffmpeg ? html`Стиснення медіа: ffmpeg ${stats.media.version} · відео ${stats.media.video ? tr('так') : tr('ні')} · аудіо ${stats.media.audio ? tr('так') : tr('ні')}${stats.media.queue ? tr` · у черзі: ${stats.media.queue}` : ''}`
        : html`<span class="danger">ffmpeg не знайдено — відео й аудіо не стискаються.</span> Встановіть ffmpeg і перезапустіть сервер.`}</div>
      </div>

      <div class="settings_block lib_block" id="admin-disk">${libBlock(lib)}</div>

      <div class="settings_block tg_block" id="admin-news">${tgBlock(tg)}</div>

      <div class="settings_block" id="admin-people">
        <div class="sub_head">${icon('users', 18)} Люди <a role="button" tabindex="0" class="btn btn_small admin_add" data-act="admin-add-user">${icon('user-plus', 16)}Додати</a></div>
        <div class="person_list admin_users">${users.items.map((u) => html`
          <div class="person_row">
            <a href="#/u/${u.id}" class="person_ava ava${u.online ? ' is_online' : ''}"><img src="${avatarUrl(u)}" alt="" loading="lazy"></a>
            <div class="person_info">
              <a href="#/u/${u.id}" class="person_name">${u.name}</a>${u.is_admin ? html` <span class="badge">адмін</span>` : ''}
              <div class="person_sub">@${u.login} · з нами з ${fdate(u.created_at)} · ${u.online ? tr('онлайн') : u.last_seen ? tr`активність ${fdate(u.last_seen)}` : tr('ще не заходив(-ла)')}</div>
            </div>
            <div class="person_acts">
              <a role="button" tabindex="0" class="icon_btn" data-act="admin-user-menu" data-id="${u.id}" data-name="${u.name}" data-admin="${u.is_admin ? 1 : ''}" data-self="${u.id === me().id ? 1 : ''}" title="Дії" aria-label="Дії з користувачем ${u.name}">${icon('more', 20)}</a>
            </div>
          </div>`)}</div>
        <label class="check_row admin_reg"><input type="checkbox" class="reg_toggle" ${settings.registration === 'open' ? 'checked' : ''}>
          <span>Дозволити іншим реєструватися на цьому пристрої<small>Хто в цій самій мережі відкриє його адресу, зможе створити тут акаунт. Інакше нових людей додаєте ви кнопкою «Додати».</small></span></label>
      </div>
    </div>`);
  bindJumps(ctx.el);
  $('.reg_toggle', ctx.el).onchange = async (e) => {
    const on = e.target.checked;
    try {
      await patch('/admin/settings', { registration: on ? 'open' : 'closed' });
      toast(on ? tr('Тепер інші в мережі можуть зареєструватися на цьому пристрої') : tr('Реєстрацію закрито: нових людей додаєте ви'));
    } catch (err) {
      e.target.checked = !on;
      showError(err);
    }
  };
  if (lib.music.scan.running) libTimer = setTimeout(() => showLib().catch(() => {}), 3000);
}

action('admin-user-menu', (el) => {
  const { id, name, admin, self } = el.dataset;
  const items = [{ text: tr('Новий пароль'), icon: 'lock', onClick: () => adminPassword(id, name) }];
  if (!self) {
    items.push({ text: admin ? tr('Зняти права адміна') : tr('Зробити адміном'), icon: 'shield', onClick: async () => {
      await post(`/admin/users/${id}/admin`, { is_admin: !admin });
      reload();
    } });
    items.push('sep', { text: tr('Видалити'), icon: 'trash', danger: true, onClick: async () => {
      if (!(await confirmBox(tr`Видалити ${name} разом з усіма дописами, фото, відео й повідомленнями? Цю дію не можна скасувати.`, { ok: tr('Видалити назавжди') }))) return;
      await del(`/admin/users/${id}`);
      reload();
    } });
  }
  popover(el, items, { head: name });
});

function adminPassword(id, name) {
  modal({
    title: tr`Новий пароль: ${name}`,
    body: html`<input type="text" class="box_input" name="password" minlength="6" placeholder="Щонайменше 6 символів" autocomplete="off">
      <div class="hint">Усі сеанси цього користувача буде завершено.</div>`,
    buttons: [
      { text: tr('Встановити'), primary: true, onClick: async (b) => { await post(`/admin/users/${id}/password`, { password: $('input', b.body).value }); toast(tr('Пароль змінено')); } },
      { text: tr('Скасувати') },
    ],
  });
}

action('admin-add-user', () => {
  modal({
    title: tr('Новий користувач'),
    body: html`
      <label class="form_row"><span class="form_label">Ім’я</span><span class="form_input"><input name="first_name" maxlength="50"></span></label>
      <label class="form_row"><span class="form_label">Прізвище</span><span class="form_input"><input name="last_name" maxlength="50"></span></label>
      <label class="form_row"><span class="form_label">Стать</span><span class="form_input"><select name="sex"><option value="1">жіноча</option><option value="2">чоловіча</option></select></span></label>
      <label class="form_row"><span class="form_label">Логін</span><span class="form_input"><input name="login" maxlength="64" autocapitalize="off"></span></label>
      <label class="form_row"><span class="form_label">Пароль</span><span class="form_input"><input name="password" minlength="6" autocomplete="off"></span></label>`,
    buttons: [
      {
        text: tr('Створити'),
        primary: true,
        onClick: async (b) => {
          const v = (n) => $(`[name=${n}]`, b.body).value;
          await post('/admin/users', { first_name: v('first_name'), last_name: v('last_name'), sex: Number(v('sex')), login: v('login'), password: v('password') });
          toast(tr('Користувача створено'));
          reload();
        },
      },
      { text: tr('Скасувати') },
    ],
  });
});

/* ---------- Папки з диска: локального, USB чи мережевого ---------- */

function musicLine(d) {
  if (!d.items.some((f) => f.kind === 'audio')) return '';
  const s = d.music.scan;
  const state = s.running
    ? html`<b>Сервер оновлює список…</b>${s.to_read ? tr` Назви з файлів: ${s.read} з ${s.to_read}.` : ''}`
    : html`Сервер сам перевіряє папки під час запуску й раз на 6 годин.`;
  return html`<div class="lib_music">${icon('music', 18)}<span>Уся музика з диска: <b>${pl(d.music.tracks, 'трек', 'треки', 'треків')}</b>. ${state}</span>
    ${s.running ? '' : html`<a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="lib-rescan">Оновити список музики</a>`}</div>`;
}

/** Що в папці: значок, напис у списку, «додати як …» і розділ, де її видно. */
const KINDS = {
  video: { icon: 'video', badge: tr('відео'), as: tr('відео'), section: tr('Відео') },
  audio: { icon: 'music', badge: tr('музика'), as: tr('музику'), section: tr('Музика') },
  photo: { icon: 'image', badge: tr('фото'), as: tr('фото'), section: tr('Фото') },
};

function libBlock(d) {
  return html`
    <div class="sub_head">${icon('server', 18)} Відео, музика й фото з диска</div>
    <p class="muted lib_help">Будь-яка папка на цьому пристрої: на його диску чи на USB-диску. Або папка на мережевому диску (NAS) —
      знайдіть його кнопкою нижче чи вкажіть адресу <code>smb://nas.local/Video</code>, і пристрій читатиме NAS сам, навіть телефон. Без пароля — вхід гостем.
      Додавайте скільки завгодно папок — сервер лише читає їх, а люди бачать їх у вкладці «Диск» розділів «Відео», «Музика» й «Фото».${d.cache_bytes ? tr` Копії для браузера займають ${fsize(d.cache_bytes)} з ${d.cache_limit_gb} ГБ.` : ''}</p>
    ${window.ZdybankaFolders ? html`
      <div class="lib_phone">
        <a role="button" tabindex="0" class="btn btn_small" data-act="lib-phone" data-kind="audio">${icon('music', 16)} Папка з музикою на телефоні</a>
        <a role="button" tabindex="0" class="btn btn_small" data-act="lib-phone" data-kind="video">${icon('video', 16)} Папка з відео на телефоні</a>
        <a role="button" tabindex="0" class="btn btn_small" data-act="lib-phone" data-kind="photo">${icon('image', 16)} Папка з фото на телефоні</a>
      </div>` : ''}
    <div class="nas_find">
      <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="nas-find">${icon('wifi', 16)} Знайти диски в мережі</a>
      <div class="nas_found" aria-live="polite"></div>
    </div>
    <form class="lib_add" data-form="lib-add">
      <input name="title" placeholder="Назва, наприклад Фільми" aria-label="Назва папки" maxlength="60">
      <input name="path" placeholder="${d.suggest[0] || 'smb://nas.local/Video'}" aria-label="Шлях до папки чи адреса NAS" list="lib_suggest" required autocapitalize="off" autocorrect="off" spellcheck="false">
      <datalist id="lib_suggest">${d.suggest.map((p) => html`<option value="${p}"></option>`)}</datalist>
      <input class="lib_nas" name="user" placeholder="Логін на NAS" aria-label="Логін на NAS" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
      <input class="lib_nas" name="password" type="password" placeholder="Пароль (без нього — гість)" aria-label="Пароль на NAS" autocomplete="new-password">
      <select name="kind" aria-label="Що в папці"><option value="video">Відео</option><option value="audio">Музика</option><option value="photo">Фото</option></select>
      <button class="btn">Додати папку</button>
    </form>
    <div class="person_list lib_list">${d.items.map((f) => html`
      <div class="person_row">
        <span class="lib_ico">${icon(KINDS[f.kind]?.icon || 'folder', 20)}</span>
        <div class="person_info">
          <div class="person_name"><a href="${dirHref(f.kind, f.id)}">${f.name}</a> <span class="badge">${KINDS[f.kind]?.badge || f.kind}${f.tracks ? ` · ${pl(f.tracks, 'трек', 'треки', 'треків')}` : ''}</span></div>
          <div class="person_sub"><code>${f.path}</code>${f.nas ? ` · ${f.user ? tr`вхід: ${f.user}` : tr('гість')}` : ''}</div>
          ${f.error ? html`<div class="person_sub danger">${f.error}</div>` : ''}
          ${f.system ? html`<a role="button" tabindex="0" class="btn btn_small lib_relogin${f.error ? '' : ' btn_gray'}" data-act="lib-direct" data-id="${f.id}" aria-label="Підключати ${f.name} напряму">${icon('wifi', 15)} Підключати напряму</a>` : ''}
          ${f.login ? html`<a role="button" tabindex="0" class="btn btn_small lib_relogin" data-act="lib-login" data-id="${f.id}" data-name="${f.name}" data-user="${f.user}">Вписати новий логін і пароль</a>` : ''}
        </div>
        ${f.nas ? html`<a role="button" tabindex="0" class="icon_btn" data-act="lib-login" data-id="${f.id}" data-name="${f.name}" data-user="${f.user}" title="Логін і пароль на NAS" aria-label="Логін і пароль на NAS для ${f.name}">${icon('lock', 18)}</a>` : ''}
        <a role="button" tabindex="0" class="icon_btn" data-act="lib-remove" data-id="${f.id}" data-name="${f.name}" title="Прибрати папку" aria-label="Прибрати папку ${f.name}">${icon('trash', 18)}</a>
      </div>`)}</div>
    ${musicLine(d)}`;
}

let libTimer = 0;
async function showLib() {
  clearTimeout(libTimer);
  forgetDiskFolders();
  const d = await get('/admin/library');
  const box = $('.lib_block');
  if (!box) return;
  // форму лишаємо ту саму: поки сервер складає список музики, блок оновлюється щокілька секунд, а людина саме вписує нову папку
  const form = $('.lib_add', box);
  const found = $('.nas_find', box); // знайдені диски й уже введений логін теж лишаються
  box.innerHTML = String(libBlock(d));
  if (form) $('.lib_add', box).replaceWith(form);
  if (found) $('.nas_find', box).replaceWith(found);
  // поки сервер складає список музики — показуємо, скільки вже знайдено
  if (d.music.scan.running) libTimer = setTimeout(() => showLib().catch(() => {}), 3000);
}

// адреса NAS (smb://…, \\nas\…) — у формі з’являються логін і пароль
document.addEventListener('input', (e) => {
  const f = e.target.closest?.('.lib_add');
  if (f && e.target.name === 'path') f.classList.toggle('is_nas', /^(smb:|\\\\|\/\/)/i.test(e.target.value.trim()));
});

formHandler('lib-add', async (f) => {
  await busy($('button', f), () => post('/admin/library', { name: f.title.value, path: f.path.value, kind: f.kind.value, user: f.user.value, password: f.password.value }));
  f.reset();
  f.classList.remove('is_nas');
  await showLib();
  toast(tr('Папку додано — її видно у вкладці «Диск»'));
});

/* ---------- Диски в мережі: знайти NAS і додати його спільну папку ---------- */

function nasFound(d) {
  if (!d.items.length) {
    return html`<p class="muted nas_none">${d.network === 'mobile' || d.network === 'none'
      ? tr('Диски шукаються в домашній мережі: підключіться до Wi‑Fi, у якому NAS.')
      : tr('Дисків не знайдено. Пристрій має бути в тій самій мережі, що й NAS, а в NAS — увімкнено SMB (спільний доступ для Windows). Адресу можна вписати й вручну, нижче.')}</p>`;
  }
  return html`<div class="person_list nas_list">${d.items.map((n) => html`
    <div class="nas_dev" data-address="${n.address}" data-name="${n.name}">
      <div class="person_row">
        <span class="lib_ico">${icon('server', 20)}</span>
        <div class="person_info">
          <div class="person_name">${n.name}</div>
          <div class="person_sub"><code>${n.url}</code>${n.ip && n.ip !== n.address ? ` · ${n.ip}` : ''}</div>
        </div>
        <a role="button" tabindex="0" class="btn btn_small" data-act="nas-open" aria-label="Відкрити ${n.name}">Відкрити</a>
      </div>
      <div class="nas_shares"></div>
    </div>`)}</div>`;
}

/*
 * Знайдений диск — маленький провідник: спільні папки → папки в них, скільки завгодно вглиб.
 * Додається саме та папка, у якій людина зараз («Додати цю папку як відео / музику / фото»), а не весь диск.
 * Стан — на елементі диска (не в розмітці): nasAuth — логін, що підійшов, nasShares — спільні папки,
 * nasStack — шлях [{ name, url }] від спільної папки до поточної, nasLast — що показано зараз.
 */
function addButtons(name, url) {
  return html`<span class="nas_share_add"><span class="muted">Додати цю папку як</span>
    ${Object.entries(KINDS).map(([k, x]) => html`<a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="nas-add" data-kind="${k}" data-url="${url}" data-name="${name}" aria-label="Додати ${name} як ${x.as}">${icon(x.icon, 16)} ${x.as}</a>`)}
  </span>`;
}

function dirRow(x, comment = '') {
  return html`<a role="button" tabindex="0" class="nas_dir" data-act="nas-dir" data-url="${x.url}" data-name="${x.name}" aria-label="Відкрити папку ${x.name}">
    ${icon('folder', 18)}<span class="nas_dir_name">${x.name}${comment ? html` <span class="muted">${comment}</span>` : ''}</span><span class="nas_go" aria-hidden="true">›</span></a>`;
}

function filesLine(d) {
  const parts = [d.videos ? pl(d.videos, 'відео', 'відео', 'відео') : '', d.audios ? pl(d.audios, 'пісня', 'пісні', 'пісень') : '',
    d.photos ? pl(d.photos, 'фото', 'фото', 'фото') : ''].filter(Boolean);
  const list = parts.length > 1 ? tr`${parts.slice(0, -1).join(', ')} і ${parts.at(-1)}` : parts[0];
  if (parts.length) return tr`Тут: ${list}${d.dirs.length ? tr(' — і ще вкладені папки') : ''}`;
  return d.dirs.length ? tr('Відео, музика й фото — у вкладених папках') : tr('Ні відео, ні музики, ні фото тут немає');
}

function nasRender(dev) {
  const box = $('.nas_shares', dev);
  const v = dev.nasLast;
  if (!v) {
    box.innerHTML = '';
    return;
  }
  if (v.shares) {
    box.innerHTML = String(v.shares.length
      ? html`<p class="muted nas_hint">Оберіть спільну папку, а в ній — папку з фільмами чи музикою.</p>
        <div class="nas_dirs">${v.shares.map((x) => dirRow(x, x.comment))}</div>`
      : html`<p class="muted nas_hint">На цьому диску немає спільних папок, відкритих для цього входу.</p>`);
    return;
  }
  const d = v.dir;
  const stack = dev.nasStack;
  const here = stack[stack.length - 1];
  box.innerHTML = String(html`
    <nav class="nas_crumbs" aria-label="Шлях на диску">
      <a role="button" tabindex="0" data-act="nas-up" data-depth="0">Спільні папки</a>${stack.map((c, i) => html`<span class="nas_sep">›</span>${i === stack.length - 1
        ? html`<b>${c.name}</b>`
        : html`<a role="button" tabindex="0" data-act="nas-up" data-depth="${i + 1}">${c.name}</a>`}`)}
    </nav>
    <div class="nas_share nas_here">
      <span class="nas_share_name">${icon('folder', 18)}<span>${filesLine(d)}</span></span>
      ${addButtons(here.name, d.url)}
    </div>
    ${d.dirs.length ? html`<div class="nas_dirs">${d.dirs.map((x) => dirRow(x))}</div>` : ''}
    ${d.truncated ? html`<p class="muted nas_hint">Показано перші ${d.dirs.length} папок.</p>` : ''}`);
}

/**
 * Диск хоче логін: форма замість списку; retry(логін, кнопка) — що зробити з ним (відкрити, додати).
 * user — логін, з яким щойно не пустило: лишається в полі, переписати треба лише пароль.
 */
function nasLogin(dev, message, retry, user = '') {
  dev.nasRetry = retry;
  const box = $('.nas_shares', dev);
  box.innerHTML = String(html`<form class="nas_login" data-form="nas-login">
      <p class="muted">${message}</p>
      <input name="user" value="${user}" placeholder="Логін на NAS" aria-label="Логін на ${dev.dataset.name}" required autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
      <input name="password" type="password" placeholder="Пароль" aria-label="Пароль на ${dev.dataset.name}" autocomplete="new-password">
      <button class="btn btn_small">Увійти</button>
      ${dev.nasLast ? html`<a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="nas-back">Назад</a>` : ''}
    </form>`);
  $(user ? '[name=password]' : 'input', box).focus();
}

async function openNas(dev, btn, auth) {
  const d = await busy(btn, () => post('/admin/library/nas/shares', { address: dev.dataset.address, ...auth }));
  if (!d) return;
  if (d.login) {
    nasLogin(dev, d.login, (a, b) => openNas(dev, b, a), auth.user);
    return;
  }
  Object.assign(dev, { nasAuth: auth, nasShares: d.shares, nasStack: [], nasLast: { shares: d.shares } });
  nasRender(dev);
}

async function openDir(dev, btn, stack, auth = dev.nasAuth || {}) {
  const d = await busy(btn, () => post('/admin/library/nas/dirs', { url: stack[stack.length - 1].url, ...auth }));
  if (!d) return;
  if (d.login) {
    nasLogin(dev, d.login, (a, b) => openDir(dev, b, stack, a), auth.user);
    return;
  }
  Object.assign(dev, { nasAuth: auth, nasStack: stack, nasLast: { dir: d } });
  nasRender(dev);
}

action('nas-find', async (el) => {
  if (el.classList.contains('busy')) return;
  const box = $('.nas_found');
  box.innerHTML = String(html`<p class="muted nas_none">Шукаємо диски в мережі… Це кілька секунд.</p>`);
  try {
    box.innerHTML = String(nasFound(await busy(el, () => get('/admin/library/nas'))));
  } catch (e) {
    box.innerHTML = '';
    throw e;
  }
});

const devOf = (el) => el.closest('.nas_dev');
action('nas-open', (el) => openNas(devOf(el), el, devOf(el).nasAuth || {}));
action('nas-dir', (el) => {
  const dev = devOf(el);
  const base = dev.nasLast?.dir ? dev.nasStack : [];
  return openDir(dev, el, [...base, { name: el.dataset.name, url: el.dataset.url }]);
});
action('nas-up', (el) => {
  const dev = devOf(el);
  const depth = Number(el.dataset.depth);
  if (depth > 0) return openDir(dev, el, dev.nasStack.slice(0, depth));
  Object.assign(dev, { nasStack: [], nasLast: { shares: dev.nasShares } });
  nasRender(dev);
  return undefined;
});
action('nas-back', (el) => nasRender(devOf(el)));
formHandler('nas-login', (f) => devOf(f).nasRetry?.({ user: f.user.value, password: f.password.value }, $('button', f)));

async function addShare(dev, btn, { kind, name, url }, auth = dev.nasAuth || {}) {
  try {
    if (!(await busy(btn, () => post('/admin/library', { name, path: url, kind, user: auth.user || '', password: auth.password || '' })))) return;
  } catch (e) {
    // NAS показав папку, але гостю (чи цьому логіну) її не відкриває — просимо логін, а потім додаємо
    if (!e.data?.login) throw e;
    nasLogin(dev, `«${name}»: ${e.message}`, (a, b) => addShare(dev, b, { kind, name, url }, a), auth.user);
    return;
  }
  dev.nasAuth = auth;
  nasRender(dev);
  await showLib();
  toast(tr`«${name}» додано — її видно у вкладці «Диск» розділу «${KINDS[kind].section}»`);
}

action('nas-add', (el) => addShare(devOf(el), el, { ...el.dataset }));

action('lib-rescan', async (el) => {
  await busy(el, () => post('/admin/library/rescan'));
  await showLib();
});

/*
 * Папка з самого телефона (застосунок для Android): системне вікно вибору папки, а застосунок перетворює її на шлях,
 * який читає вузол на телефоні (MainActivity.Folders). Спершу Android питає дозвіл читати музику чи відео.
 */
const KIND_WORD = { audio: tr('музику'), video: tr('відео'), photo: tr('фото') };
action('lib-phone', (el) => {
  window.zdFolderPicked = async (r) => {
    window.zdFolderPicked = null;
    if (r.error === 'cancel') return;
    if (r.error === 'denied') {
      modal({
        title: tr('Немає дозволу'),
        body: html`<p>Щоб додати папку з телефона, Здибанці треба дозволити читати ${KIND_WORD[r.kind]} на телефоні: «Налаштування» → «Застосунки» → «Здибанка» → «Дозволи».${r.kind !== 'audio'
          ? tr` Оберіть «Дозволити все»: з обмеженим доступом Здибанка не бачить ${KIND_WORD[r.kind]} в папці.` : ''}</p>`,
        buttons: [{ text: tr('Відкрити налаштування'), primary: true, onClick: () => window.ZdybankaFolders.settings() }, { text: tr('Скасувати') }],
      });
      return;
    }
    if (r.error || !r.path) {
      showError(new Error(tr('Цю папку додати не вийде: оберіть папку в пам’яті телефона чи на SD-картці.')));
      return;
    }
    const added = await busy(el, () => post('/admin/library', { path: r.path, kind: r.kind }));
    if (!added) return;
    await showLib();
    toast(tr`Папку «${added.name}» додано — її видно у вкладці «Диск»`);
  };
  window.ZdybankaFolders.pick(el.dataset.kind);
});

// пароль на NAS змінили — новий у ту саму папку: історія перегляду й додане з неї в «Мої» лишаються
action('lib-login', (el) => {
  const { id, name, user } = el.dataset;
  modal({
    title: tr`Вхід на NAS: ${name}`,
    body: html`<input class="box_input" name="user" value="${user}" placeholder="Логін на NAS" aria-label="Логін на NAS" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false">
      <input class="box_input" name="password" type="password" placeholder="Пароль (без нього — гість)" aria-label="Пароль на NAS" autocomplete="new-password">
      <div class="hint">Якщо на NAS змінили пароль. Історія перегляду й додане з цієї папки лишаються.</div>`,
    buttons: [
      {
        text: tr('Зберегти'),
        primary: true,
        onClick: async (b) => {
          const v = (n) => $(`[name=${n}]`, b.body).value;
          await patch(`/admin/library/${id}`, { user: v('user'), password: v('password') });
          await showLib();
          toast(tr`«${name}» знову відкривається`);
        },
      },
      { text: tr('Скасувати') },
    ],
  });
  // логін уже вписано — одразу пароль
  if (user) setTimeout(() => $('.box_layer:last-child [name=password]')?.focus(), 60);
});

// диск під’єднувала система (Finder) — далі Здибанка підключається до нього сама
action('lib-direct', (el) => connectDirect(el.dataset.id, showLib));

action('lib-remove', async (el) => {
  if (!(await confirmBox(tr`Прибрати папку «${el.dataset.name}»? Файли на диску залишаться як є.`, { ok: tr('Прибрати') }))) return;
  await del(`/admin/library/${el.dataset.id}`);
  await showLib();
});

/* ---------- Новини з Telegram ---------- */

function tgBlock(d) {
  const present = new Set(d.items.map((c) => c.username.toLowerCase()));
  const picks = (d.entertainment || []).filter((c) => !present.has(c.username.toLowerCase()));
  const status = !d.enabled ? html`<span class="danger">Вимкнено на сервері (TELEGRAM=0).</span>`
    : d.running ? html`<b>Оновлюємо канали…</b>`
    : html`${d.waiting === 'wifi' ? html`<b>Чекаємо на Wi‑Fi.</b> ` : d.waiting === 'photos' ? html`<b>Фото докачаються через Wi‑Fi.</b> ` : ''}Оновлення кожні ${d.interval_min} хв · пости зберігаються ${d.keep_days} дн., поширені — назавжди${d.last_run ? html` · востаннє ${fdate(d.last_run)}: +${d.last_added}, прибрано ${d.last_removed}` : ''}`;
  // на телефоні: Telegram — лише через Wi‑Fi, якщо не дозволено мобільний інтернет
  const net = { wifi: tr('Зараз телефон у Wi‑Fi.'), mobile: tr('Зараз телефон у мобільному інтернеті.'), none: tr('Зараз телефон без мережі.') }[d.network];
  const mobile = !d.enabled || !d.network ? '' : html`
    <label class="check_row tg_mobile"><input type="checkbox" class="tg_mobile_on" ${d.mobile !== 'off' ? 'checked' : ''}>
      <span>Завантажувати й через мобільний інтернет<small>Без цього новини оновлюються лише через Wi‑Fi. ${net}</small></span></label>
    ${d.mobile === 'off' ? '' : html`<div class="tg_mobile_q" role="radiogroup" aria-label="Через мобільний інтернет">
      <label class="check_row"><input type="radio" name="tg_q" class="tg_q" value="full" ${d.mobile === 'full' ? 'checked' : ''}><span>Повністю, з фото</span></label>
      <label class="check_row"><input type="radio" name="tg_q" class="tg_q" value="text" ${d.mobile === 'text' ? 'checked' : ''}><span>Лише текст<small>Фото до цих дописів докачаються, коли буде Wi‑Fi.</small></span></label>
    </div>`}`;
  return html`
    <div class="sub_head">${icon('send', 18)} Новини з Telegram
      ${d.enabled ? html`<a role="button" tabindex="0" class="btn btn_small btn_gray admin_add${d.running ? ' busy' : ''}" data-act="tg-refresh">${icon('repeat', 16)}Оновити зараз</a>` : ''}</div>
    <p class="tg_status muted">Публічні канали без акаунта: сервер читає їхні веб-сторінки t.me/s/… ${status}</p>
    <form class="tg_add" data-form="tg-add">
      <input name="username" placeholder="@канал або посилання t.me/…" aria-label="Telegram-канал" autocapitalize="off" required>
      <button class="btn">Додати канал</button>
    </form>
    ${picks.length ? html`<div class="tg_picks">
      <div><b>Гумор, кіно та ігри</b><div class="muted">${picks.map((c) => c.title).join(' · ')}</div></div>
      <button type="button" class="btn btn_small btn_outline" data-act="tg-entertainment">${icon('plus', 16)}Додати розважальні</button>
    </div>` : ''}${mobile}
    <div class="person_list tg_list">${d.items.map((c) => html`
      <div class="person_row tg_row${c.enabled ? '' : ' off'}">
        <a ${c.community_id ? html`href="#/news?channel=${c.community_id}"` : ''} class="ava ava_s is_group"><img src="${groupAvatarUrl(c)}" alt=""></a>
        <div class="person_info">
          <div class="person_name">${c.community_id ? html`<a href="#/news?channel=${c.community_id}">${c.title || c.username}</a>` : c.title || `@${c.username}`}</div>
          <div class="person_sub">@${c.username} · ${pl(c.posts, 'допис', 'дописи', 'дописів')}${c.checked_at ? tr` · перевірено ${fdate(c.checked_at)}` : tr(' · ще не перевірявся')}${c.enabled ? '' : tr(' · призупинено')}</div>
          ${c.last_error ? html`<div class="person_sub danger">${c.last_error}</div>` : ''}
        </div>
        <a role="button" tabindex="0" class="icon_btn" data-act="tg-menu" data-u="${c.username}" data-c="${c.community_id || ''}" data-on="${c.enabled ? 1 : ''}" title="Дії з каналом" aria-label="Дії з каналом @${c.username}">${icon('more', 18)}</a>
      </div>`)}</div>`;
}

let tgPoll = 0;
function showTg(d) {
  const box = $('.tg_block');
  if (!box) return;
  box.innerHTML = String(tgBlock(d));
  clearTimeout(tgPoll);
  // поки сервер оновлює канали — підтягуємо стан кожні 3 с
  if (d.running) tgPoll = setTimeout(() => get('/admin/telegram').then(showTg).catch(() => {}), 3000);
}

action('tg-entertainment', async (el) => {
  const d = await busy(el, () => post('/admin/telegram/entertainment', {}));
  showTg(d);
  emit('server_info_stale');
  toast(tr('Додано ') + pl(d.added, 'канал', 'канали', 'каналів'));
  setTimeout(() => get('/admin/telegram').then(showTg).catch(() => {}), 8000);
});

formHandler('tg-add', async (f) => {
  const d = await busy($('button', f), () => post('/admin/telegram', { username: f.username.value }));
  f.reset();
  showTg(d);
  emit('server_info_stale'); // з першим каналом у меню з’являються «Новини»
  toast(tr('Канал додано — перші пости з’являться за хвилину'));
  setTimeout(() => get('/admin/telegram').then(showTg).catch(() => {}), 8000);
});

// галка «через мобільний інтернет» і вибір «повністю / лише текст»
document.addEventListener('change', async (e) => {
  const el = e.target;
  if (!el.matches?.('.tg_mobile_on, .tg_q')) return;
  const box = el.closest('.tg_block');
  const on = $('.tg_mobile_on', box).checked;
  const mode = !on ? 'off' : el.classList.contains('tg_q') ? el.value : 'full';
  try {
    showTg(await patch('/admin/telegram', { mobile: mode }));
    toast({ off: tr('Новини з Telegram — лише через Wi‑Fi'), full: tr('Через мобільний інтернет — повністю, з фото'), text: tr('Через мобільний інтернет — лише текст') }[mode]);
  } catch (err) {
    showError(err);
    get('/admin/telegram').then(showTg).catch(() => {});
  }
});

action('tg-refresh', async (el) => {
  showTg(await busy(el, () => post('/admin/telegram/refresh')));
});

action('tg-menu', (el) => {
  const u = el.dataset.u;
  popover(el, [
    { text: tr('Відкрити в Telegram'), icon: 'send', href: `https://t.me/${u}` },
    el.dataset.c ? { text: tr('Новини каналу'), icon: 'globe', href: `#/news?channel=${el.dataset.c}` } : null,
    { text: el.dataset.on ? tr('Призупинити') : tr('Відновити оновлення'), icon: el.dataset.on ? 'pause' : 'play',
      onClick: async () => {
        showTg(await patch(`/admin/telegram/${u}`, { enabled: !el.dataset.on }));
        emit('server_info_stale');
      } },
    'sep',
    { text: tr('Видалити канал'), icon: 'trash', danger: true, onClick: async () => {
      if (!(await confirmBox(tr`Прибрати @${u} разом з його дописами? Дописи, якими хтось поділився, залишаться.`, { ok: tr('Видалити') }))) return;
      showTg(await del(`/admin/telegram/${u}`));
      emit('server_info_stale');
    } },
  ]);
});
