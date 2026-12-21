// Плаваюча панель для довгих стрічок: коли прогорнули вниз, «Вгору», «Оновити» й інші дії сторінки
// під рукою — не треба гортати на самий початок.
import { html, action } from '../ui.js';
import { icon } from '../icons.js';
import { tr } from '../i18n.js';

const SHOW_AFTER = 400; // пікселів прогорнутого, після яких панель з’являється

/** extra — кнопки сторінки (html`…`), з data-act її дій. */
export function mountFloatTools(ctx, extra = '') {
  const bar = document.createElement('div');
  bar.className = 'float_tools';
  bar.hidden = true;
  bar.setAttribute('role', 'toolbar');
  bar.setAttribute('aria-label', tr('Дії зі стрічкою'));
  bar.innerHTML = String(html`<button type="button" class="float_btn" data-act="float-top" title="На початок стрічки">${icon('chevron-up', 17)}<span>Вгору</span></button>${extra}`);
  ctx.el.append(bar);
  const sync = () => {
    bar.hidden = window.scrollY < SHOW_AFTER;
  };
  window.addEventListener('scroll', sync, { passive: true });
  ctx.onLeave(() => {
    window.removeEventListener('scroll', sync);
    bar.remove();
  });
  sync();
}

action('float-top', () => window.scrollTo({ top: 0, behavior: 'smooth' }));
