// «Підключати напряму»: мережевий диск, який під’єднував Finder, Здибанка далі відкриває сама. Логін вписують раз,
// на всі папки цього диска; історія перегляду й додане з них лишаються (server/src/nasdirect.js).
import { get, post } from '../api.js';
import { html, $, modal, toast } from '../ui.js';
import { icon } from '../icons.js';
import { tr } from '../i18n.js';

const names = (list) => list.map((n) => `«${n}»`).join(', ');

/** Вікно підключення для папки id; done — що зробити, коли папки перейшли на пряме підключення. */
export function connectDirect(id, done) {
  const box = modal({
    title: tr('Підключати диск напряму'),
    width: 480,
    autofocus: false,
    body: html`<div class="direct_state" role="status"><span class="direct_wait">${icon('wifi', 18)} Шукаємо диск у мережі…</span></div>
      <form class="direct_form">
        <label>Адреса NAS<input class="box_input" name="address" placeholder="smb://nas.local/Video" required autocapitalize="off" autocorrect="off" spellcheck="false"></label>
        <div class="direct_found"></div>
        <label>Логін на NAS<input class="box_input" name="user" autocomplete="off" autocapitalize="off" autocorrect="off" spellcheck="false"></label>
        <label>Пароль на NAS<input class="box_input" name="password" type="password" placeholder="Без пароля — вхід гостем" autocomplete="new-password"></label>
        <div class="direct_error danger" role="alert"></div>
        <div class="hint">Логін і пароль потрібні один раз, вони зберігаються на цьому пристрої. Історія перегляду й додане з диска лишаються.</div>
        <button hidden></button><!-- без кнопки у формі Enter не працює -->
      </form>`,
    buttons: [{ text: tr('Підключити'), primary: true, disabled: true, onClick: () => connect() }, { text: tr('Скасувати') }],
  });
  const form = $('.direct_form', box.body);
  const state = $('.direct_state', box.body);
  const error = $('.direct_error', box.body);
  const f = form.elements;
  const ready = () => { box.buttons[0].disabled = !f.address.value.trim(); };
  form.oninput = ready;
  form.onsubmit = (e) => {
    e.preventDefault();
    box.buttons[0].click();
  };

  get(`/device/library/${id}/direct`).then((d) => {
    const place = d.found.length === 1 ? tr` Знайшли його в мережі: ${d.found[0].name}.` : d.found.length ? tr(' У мережі кілька дисків — оберіть свій.')
      : tr(' У мережі його зараз не видно: увімкніть NAS або впишіть адресу самі. Якщо це USB-диск, просто під’єднайте його.');
    state.innerHTML = String(html`Здибанка сама відкриватиме диск <b>«${d.disk}»</b> і після сну чи перезавантаження — у системі (Finder) його під’єднувати не треба.${place}
      ${d.folders.length > 1 ? html`<span class="muted">Разом перейдуть папки ${names(d.folders)}.</span>` : ''}`);
    if (d.found.length > 1) {
      $('.direct_found', form).innerHTML = String(html`${d.found.map((x) => html`<button type="button" class="btn btn_gray btn_small" data-url="${x.url}">${x.name}</button>`)}`);
      for (const b of form.querySelectorAll('.direct_found button')) b.onclick = () => { f.address.value = b.dataset.url; ready(); f.user.focus(); };
    } else if (d.found.length && !f.address.value) f.address.value = d.found[0].url;
    if (d.user && !f.user.value) f.user.value = d.user;
    ready();
    if (box.body.contains(document.activeElement)) return; // людина вже пише
    (!f.address.value ? f.address : f.user.value ? f.password : f.user).focus();
  }).catch((e) => { state.textContent = e.message; });

  async function connect() {
    error.textContent = '';
    let r;
    try {
      r = await post(`/device/library/${id}/direct`, { address: f.address.value, user: f.user.value, password: f.password.value });
    } catch (e) {
      error.textContent = e.message;
      if (e.data?.login) (f.user.value ? f.password : f.user).focus();
      return false;
    }
    if (r.left.length) toast(tr`Не вдалося перевести ${r.left.map((x) => `«${x.name}»: ${x.error}`).join('; ')}`);
    else toast(tr`Тепер Здибанка сама відкриває ${names(r.moved)}`);
    await done?.();
    return true;
  }
}
