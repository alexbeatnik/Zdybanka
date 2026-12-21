// «Про застосунок» у налаштуваннях: версія, автор, ліцензія, код на GitHub і перевірка оновлень
import { html } from '../ui.js';
import { icon } from '../icons.js';
import { HOME } from '../update-check.js';
import { updateSettings } from './updates.js';

const link = (href, text) => html`<a href="${href}" target="_blank" rel="noopener noreferrer">${text}</a>`;

export function aboutBlock() {
  // у застосунку для комп’ютера — його версія, навіть коли сервер на іншому пристрої має свою
  const version = window.ZDYBANKA_CONFIG?.version || window.SERVER_INFO?.version;
  const onPhone = !!window.ZdybankaNode;
  return html`<section class="settings_block about_block" id="pref-about">
    <div class="sub_head">${icon('info', 18)}Про застосунок</div>
    <div class="about_app"><img src="img/icon.svg" alt="" width="48" height="48">
      <div><b>Здибанка</b><span>Версія ${version}</span></div></div>
    <p>Соціальна мережа для дому й друзів поруч. Дані лежать на ваших пристроях, а не в хмарі.</p>
    <dl class="about_facts">
      <dt>Автор</dt><dd>Oleksii Poliakov</dd>
      <dt>Ліцензія</dt><dd>${link(`${HOME}/blob/main/LICENSE`, 'Apache 2.0')}</dd>
      <dt>Код</dt><dd>${link(HOME, HOME.replace('https://', ''))}</dd>
      ${onPhone ? html`<dt>Відео й музика</dt><dd>${link('https://ffmpeg.org', 'ffmpeg')} (GPL 2.0+)</dd>` : ''}
    </dl>
    <p>${link(`${HOME}/issues`, html`Повідомити про помилку`)}</p>
    ${updateSettings()}
  </section>`;
}
