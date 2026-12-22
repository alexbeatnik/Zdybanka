/**
 * «Є нова версія»: раз на день застосунок питає GitHub, чи немає новішого релізу, і пропонує його завантажити.
 * Файл відкривається в браузері — сам застосунок нічого не качає й не ставить. Вимикається в налаштуваннях.
 */
import { html, $, action, busy, toNode, toast } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { isApp } from '../api.js';
import { desktop } from '../desktop.js';
import { fileFor, LATEST, newer, parseRelease } from '../update-check.js';
import { tr } from '../i18n.js';

const KEY = 'zd_update'; // { at, found, later: { version, until } }
const AUTO = 'zd_update_auto';
const DAY = 24 * 3600 * 1000;
const cfg = window.ZDYBANKA_CONFIG || {};

const read = () => {
  try {
    return JSON.parse(localStorage.getItem(KEY)) || {};
  } catch {
    return {};
  }
};
const write = (v) => localStorage.setItem(KEY, JSON.stringify({ ...read(), ...v }));
const auto = () => cfg.updates !== false && localStorage.getItem(AUTO) !== 'off';

/** Що оновлювати: цей застосунок — або, у браузері, сам сервер (це справа власника пристрою). null — нічого. */
function target() {
  const version = window.SERVER_INFO?.version;
  if (desktop) return { platform: desktop.platform, arch: cfg.arch, pkg: cfg.pkg, version: cfg.version };
  if (window.ZdybankaNode && location.hostname === '127.0.0.1') return { platform: 'android', arch: 'arm64', version };
  return !isApp && me()?.is_owner ? { platform: 'web', version } : null;
}

const found = (t = target()) => {
  const r = read().found;
  return t && r && newer(r.version, t.version) ? { ...r, url: fileFor(r.files || [], t) || r.page } : null;
};

/** Спитати GitHub. Релізів ще немає (404) — теж відповідь: новішого немає. */
async function ask() {
  const res = await fetch(LATEST, { headers: { Accept: 'application/vnd.github+json' }, signal: AbortSignal.timeout?.(15000), credentials: 'omit', referrerPolicy: 'no-referrer' });
  if (!res.ok && res.status !== 404) throw new Error(tr`GitHub відповів ${res.status}`);
  write({ at: Date.now(), found: res.ok ? parseRelease(await res.json()) : null });
}

function card() {
  const root = document.getElementById('notifiers');
  const r = found();
  const { later } = read();
  if (!root || !r || $('.update_card', root) || (later?.version === r.version && Date.now() < later.until)) return;
  const node = toNode(html`
    <div class="notifier update_card" role="status">
      <div class="notifier_body">
        <div class="notifier_title">${tr`Є нова версія ${r.version}`}</div>
        <div class="notifier_text">${tr`У вас ${target().version}.`} <a href="${r.page}" target="_blank" rel="noopener noreferrer">Що нового</a></div>
        <div class="update_buttons">
          <a class="btn btn_small" href="${r.url}" target="_blank" rel="noopener noreferrer" data-get>${icon('download', 15)}<span>Завантажити</span></a>
          <button type="button" class="btn btn_small btn_gray" data-act="update-later">Пізніше</button>
        </div>
      </div>
    </div>`);
  // посилання відкриє браузер; картку ховаємо до завтра — на випадок, якщо не завантажилося
  $('[data-get]', node).addEventListener('click', () => setTimeout(() => snooze(1)));
  root.appendChild(node);
}

const hide = () => document.querySelector('.update_card')?.remove();
const snooze = (days) => {
  const r = found();
  if (r) write({ later: { version: r.version, until: Date.now() + days * DAY } });
  hide();
};
action('update-later', () => snooze(3));

async function tick() {
  if (!auto() || !target()) return;
  if (Date.now() - (read().at || 0) > DAY) await ask().catch(() => {}); // немає інтернету — спитаємо пізніше
  card();
}

let timer = null;
export function startUpdates() {
  if (timer) return;
  setTimeout(tick, 5000);
  timer = setInterval(tick, 3600 * 1000);
}

/* ---------- Налаштування ---------- */

const state = () => {
  const r = found();
  if (r) return html`<b>${tr`Є нова версія ${r.version}`}</b> · <a href="${r.url}" target="_blank" rel="noopener noreferrer">Завантажити</a> · <a href="${r.page}" target="_blank" rel="noopener noreferrer">Що нового</a>`;
  return read().at ? tr('Це найновіша версія.') : '';
};

/** Частина блоку «Про застосунок» (about.js). */
export function updateSettings() {
  if (!target()) return '';
  return html`<div class="update_block">
    <p class="update_state" role="status">${state()}</p>
    <button class="btn btn_gray btn_small" data-act="update-check">${icon('repeat', 15)}Перевірити оновлення</button>
    ${cfg.updates === false ? '' : html`<label class="check_row"><input type="checkbox" class="update_auto" ${auto() ? 'checked' : ''}> Перевіряти раз на день</label>
    <p class="hint">Здибанка питає GitHub, чи є новіша версія. Нічого про вас вона не надсилає; GitHub бачить лише вашу IP-адресу.</p>`}
  </div>`;
}

export function bindUpdateSettings(root) {
  const box = $('.update_auto', root);
  if (box) box.onchange = () => localStorage.setItem(AUTO, box.checked ? 'on' : 'off');
}

action('update-check', (el) => busy(el, async () => {
  try {
    await ask();
  } catch (e) {
    toast(e.name === 'Error' ? e.message : tr('Немає зв’язку з GitHub — спробуйте пізніше'));
    return;
  }
  const out = $('.update_state', el.closest('.update_block'));
  if (out) out.innerHTML = String(html`${state()}`);
}));
