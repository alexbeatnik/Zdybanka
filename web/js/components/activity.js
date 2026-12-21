import { get, post, patch, on } from '../api.js';
import { html, $, action, busy, fsize, fdate, pl, avatarUrl, toast } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { tr } from '../i18n.js';

const delivery = { wait: tr('чекає на зв’язок'), carry: tr('передає спільний друг'), failed: tr('не вдалося надіслати') };
const label = { held: tr('бракує місця'), failed: tr('не вдалося отримати'), waiting: tr('чекає на зв’язок'), loading: tr('завантажується') };

function fileRow(f, paused) {
  const pct = f.size ? Math.min(100, Math.floor(f.loaded / f.size * 100)) : 0;
  const seconds = f.speed && f.size > f.loaded ? Math.ceil((f.size - f.loaded) / f.speed) : 0;
  const eta = seconds > 60 ? Math.ceil(seconds / 60) + tr(' хв') : seconds + tr(' с');
  const state = paused ? tr('на паузі') : [label[f.state], f.device].filter(Boolean).join(' · ');
  const canFetch = !paused && f.state !== 'loading' && (!f.priority || f.state === 'failed');
  return html`<div class="sync_line">
    <span class="near_device_ico">${icon(f.kind === 'video' ? 'video' : 'music', 20)}</span>
    <div class="sync_info"><b>${f.title}</b>
      <small>${state}${f.priority ? tr(' · у пріоритеті') : ''}</small>
      ${f.size ? html`<div class="off_bar" role="progressbar" aria-label="${f.title}" aria-valuenow="${pct}"><div style="width:${pct}%"></div></div>` : ''}
      <small>${fsize(f.loaded)}${f.size ? tr` з ${fsize(f.size)} · ${pct}%` : ''}${f.speed ? tr` · ${fsize(f.speed)}/с` : ''}${seconds ? tr(' · ще ≈ ') + eta : ''}</small>
    </div>
    ${canFetch ? html`<button class="btn btn_gray btn_small" data-act="sync-first" data-kind="${f.kind}" data-id="${f.id}">${f.state === 'failed' ? tr('Повторити') : tr('Першим')}</button>` : ''}
  </div>`;
}

function panel(d) {
  const pending = d.waiting.reduce((sum, m) => sum + m.count, 0);
  const loading = d.files.some((f) => f.state === 'loading');
  const blocked = d.files.some((f) => ['held', 'failed'].includes(f.state));
  const status = d.paused ? tr('Медіа на паузі') : loading ? tr('Завантажуємо медіа')
    : blocked ? tr('Деякі файли недоступні') : d.syncing ? tr('Перевіряємо оновлення')
      : d.total ? tr('Очікуємо з’єднання') : tr('Черга медіа порожня');
  return html`<div class="page_block near_page">
    <div class="sync_head"><h2>Обмін</h2>
      ${d.can_pause ? html`<button class="btn btn_gray btn_small" data-act="sync-pause" data-paused="${Number(d.paused)}">
        ${icon(d.paused ? 'play' : 'pause', 15)}${d.paused ? tr('Відновити медіа') : tr('Призупинити медіа')}</button>` : ''}
    </div>
    <div class="sync_summary${blocked && !d.paused ? ' sync_error' : ''}">
      <b>${icon(d.paused ? 'pause' : loading ? 'download' : blocked ? 'info' : d.syncing ? 'repeat' : d.total ? 'clock' : 'check', 18)}${status}</b>
      <span>Файлів у черзі · ${d.total}</span><span>Недоставлених повідомлень · ${pending}</span>
    </div>
    ${d.paused ? html`<p class="hint">Відео й музика на паузі для всіх на цьому пристрої. Повідомлення та фото надходять далі.</p>` : ''}
    ${d.files.map((f) => fileRow(f, d.paused))}
    ${d.total > d.files.length ? html`<small>Показано перші ${d.files.length} з ${d.total}</small>` : ''}
    ${d.waiting.length ? html`<h3>Ваші повідомлення</h3>${d.waiting.map((m) => html`<a class="sync_line" href="#/chat/${m.peer.id}">
      <img src="${avatarUrl(m.peer)}" alt=""><div class="sync_info"><b>${m.peer.name}</b><small>${delivery[m.delivery]} · ${m.count}</small></div>${icon('chevron-right', 16)}</a>`)}` : ''}
    ${d.recent.length ? html`<h3>Отримано за останню добу</h3>${d.recent.map((p) => html`<a class="sync_line" href="#/post/${p.id}">
      ${icon(p.photos ? 'image' : 'comment', 18)}<div class="sync_info"><b>${p.first_name} ${p.last_name}</b>
      <small>${p.photos ? tr`Допис · ${p.photos} фото` : tr('Допис')} · ${fdate(p.received_at)}</small></div>${icon('chevron-right', 16)}</a>`)}` : ''}
  </div>`;
}

// Оновлюємо лише блок обміну. Відкриті форми й чернетки залишаються на місці.
export function mountActivity(ctx, compact = false) {
  if (!window.SERVER_INFO?.p2p) return;
  const box = $('.sync_box', ctx.el);
  // новий допис друга показуємо, доки людина його не відкрила чи не сховала, — не цілу добу
  const seenKey = `zd_recent_seen:${me()?.id || 0}`;
  const seen = () => Number(localStorage.getItem(seenKey)) || 0;
  box.addEventListener('click', (ev) => {
    const el = ev.target.closest('[data-seen]');
    if (!el) return;
    localStorage.setItem(seenKey, el.dataset.seen);
    if (el.classList.contains('sync_close')) {
      ev.preventDefault();
      box.innerHTML = '';
    }
  });
  let timer;
  let version = 0;
  const paint = async () => {
    const request = ++version;
    clearTimeout(timer);
    if (!ctx.alive() || document.hidden) return;
    let delay = 15000;
    try {
      const d = await get('/p2p/activity');
      if (!ctx.alive() || request !== version) return;
      if (compact) {
        const badge = $('.sync_badge', ctx.el);
        badge.textContent = d.near ? tr`${d.near} поруч` : tr('Поруч');
        // своє з інших своїх пристроїв — не «новий допис»; відкрите чи сховане — теж
        const p = d.recent.find((x) => !x.own && x.received_at > seen());
        const n = d.waiting.reduce((a, v) => a + v.count, 0);
        const title = p ? tr`Новий допис · ${p.first_name} ${p.last_name}${p.photos ? tr` · ${p.photos} фото` : ''}`
          : n ? tr`До доставки · ${pl(n, 'повідомлення', 'повідомлення', 'повідомлень')}` : d.total ? tr`Медіа в черзі · ${d.total}` : '';
        box.innerHTML = !title ? '' : p
          ? String(html`<div class="sync_banner"><a href="#/post/${p.id}" data-seen="${p.received_at}">${icon('wifi', 17)}<span>${title}</span>${icon('chevron-right', 16)}</a>
              <button type="button" class="icon_btn small sync_close" data-seen="${p.received_at}" title="Сховати" aria-label="Сховати">${icon('x', 16)}</button></div>`)
          : String(html`<a class="sync_banner" href="#/nearby">${icon('wifi', 17)}<span>${title}</span>${icon('chevron-right', 16)}</a>`);
      } else {
        if (!box.contains(document.activeElement) && !box.querySelector('.busy')) box.innerHTML = String(panel(d));
        if (d.total && !d.paused) delay = 1800;
      }
    } catch {
      if (!compact && request === version && !box.children.length) box.textContent = tr('Не вдалося отримати стан обміну');
    } finally {
      if (ctx.alive() && request === version) timer = setTimeout(paint, delay);
    }
  };
  box.refresh = paint;
  const off = on('p2p', paint);
  document.addEventListener('visibilitychange', paint);
  ctx.onLeave(() => {
    version++;
    clearTimeout(timer);
    off();
    document.removeEventListener('visibilitychange', paint);
  });
  paint();
}

action('sync-pause', async (el) => {
  await busy(el, () => patch('/p2p/activity', { paused: el.dataset.paused === '0' }));
  el.blur();
  el.closest('.sync_box')?.refresh();
});
action('sync-first', async (el) => {
  await busy(el, () => post('/p2p/fetch', { [el.dataset.kind]: Number(el.dataset.id) }));
  toast(tr('Додано до пріоритетних завантажень'));
  el.blur();
  el.closest('.sync_box')?.refresh();
});
