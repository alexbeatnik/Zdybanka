// Місце на диску під відео й музику з інших пристроїв і чи завантажувати відео й музику друзів самому, без прохання.
// Показується в «Налаштуваннях»; змінює власник пристрою (на своєму ноутбуці чи телефоні — сама людина).
import { patch } from '../api.js';
import { html, fsize, pl, toast, showError } from '../ui.js';
import { icon } from '../icons.js';
import { reload } from '../router.js';
import { tr } from '../i18n.js';

const SPACE_GB = [1, 2, 5, 10, 20, 50, 100, 200];

/** Скільки зайнято з межі (коротко, для «Поруч»). */
export function spaceUsage(s) {
  if (!s) return '';
  const pct = s.limit ? Math.min(100, (s.used / s.limit) * 100) : 0;
  return html`
    <div class="off_usage">
      <span>Зайнято <b>${fsize(s.used)}</b>${s.limit ? html` з ${fsize(s.limit)}` : ''}</span>
      ${s.limit ? html`<div class="off_bar"><div style="width:${pct}%"></div></div>` : ''}
    </div>`;
}

/** Блок налаштувань: межа місця й автоматичне завантаження відео й музики друзів. */
export function spaceSettings(s) {
  if (!s) return '';
  const mb = Math.round((s.limit / 1024 ** 2) * 100) / 100;
  const opts = [...SPACE_GB.map((gb) => [gb * 1024, tr`${gb} ГБ`]), [0, tr('Без межі')]];
  if (!opts.some(([v]) => v === mb)) opts.unshift([mb, fsize(s.limit)]);
  return html`
    <div class="settings_block space_settings">
      <div class="sub_head">${icon('download', 18)} Місце на диску</div>
      <p>Скільки місця на цьому пристрої можуть займати відео й музика з інших пристроїв — друзів і ваші з інших ваших пристроїв.</p>
      <div class="near_space">
        ${spaceUsage(s)}
        ${s.can_edit ? html`<label class="near_space_set">Межа
          <select class="near_space_select" aria-label="Межа місця під відео й музику з інших пристроїв">
            ${opts.map(([v, t]) => html`<option value="${v}" ${v === mb ? 'selected' : ''}>${t}</option>`)}
          </select></label>` : html`<span class="near_space_set">Межу змінює власник пристрою</span>`}
      </div>
      <label class="check_row"><input type="checkbox" class="near_auto_toggle" ${s.auto ? 'checked' : ''} ${s.can_edit ? '' : 'disabled'}>
        Самі завантажувати відео й музику друзів</label>
      <p class="hint">${s.auto
        ? tr`Відео й музика друзів завантажуються сюди самі, коли ви поруч${s.limit ? tr(', поки вміщаються в межу. Коли місця бракує, новіше витісняє те, що опубліковано давно й давно не відкривалося') : ''}.`
        : tr('Відео й музика друзів завантажуються лише тоді, коли ви самі натиснете «Завантажити» біля них. Своє з інших ваших пристроїв і треки, які ви додали собі в музику, завантажуються самі.')}
        Завантажене на цьому пристрої лишається завжди. Налаштування своє в кожного пристрою.</p>
      ${s.held ? html`<p class="hint">Не вмістилося й чекає: ${pl(s.held, 'файл', 'файли', 'файлів')}. Щоб завантажити якийсь першим, натисніть «Завантажити» біля нього.</p>` : ''}
    </div>`;
}

async function save(body, text) {
  try {
    const r = await patch('/p2p/space', body);
    toast(text(r));
  } catch (err) {
    showError(err);
  }
  reload();
}

document.addEventListener('change', (e) => {
  if (e.target.matches?.('.near_space_select')) {
    save({ limit_mb: Number(e.target.value) }, (r) => (r.limit
      ? tr`Місце під відео й музику з інших пристроїв — ${fsize(r.limit)}`
      : tr('Місце під відео й музику з інших пристроїв — без межі')));
  } else if (e.target.matches?.('.near_auto_toggle')) {
    save({ auto: e.target.checked }, (r) => (r.auto
      ? tr('Відео й музика друзів завантажуватимуться самі')
      : tr('Відео й музика друзів завантажуватимуться лише на ваше прохання')));
  }
});
