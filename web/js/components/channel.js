// Telegram-канал в особистих повідомленнях: «Поділитися каналом» і картка каналу в чаті.
//
// Повідомлення — звичайний текст «Telegram-канал «Назва»\nhttps://t.me/<канал>»: так його зрозуміє й друг
// зі старішою версією чи з іншого вузла (там це просто посилання), а нова версія показує картку з кнопкою «Відкрити».
import { get, post } from '../api.js';
import { html, $, modal, toast, notifier, action, avatarUrl, confirmBox, busy, showError } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { go } from '../router.js';
import { tr } from '../i18n.js';

const RE = /^Telegram-канал «([^\n]{1,200})»\nhttps:\/\/t\.me\/([A-Za-z][A-Za-z0-9_]{3,63})$/;

export const channelText = (name, username) => `Telegram-канал «${name}»\nhttps://t.me/${username}`; // i18n-skip

/** Текст повідомлення → { name, username }, якщо це поширений канал. */
export function parseChannelText(text) {
  const m = RE.exec(text || '');
  return m ? { name: m[1], username: m[2] } : null;
}

/** Картка каналу в бульбашці повідомлення. */
export function channelCard({ name, username }) {
  return html`<span class="im_channel">
    <span class="im_channel_ico" aria-hidden="true">${icon('send', 20)}</span>
    <span class="im_channel_info"><b>${name}</b><small>Telegram-канал · <a href="https://t.me/${username}" target="_blank" rel="noopener">@${username}</a></small></span>
    <a role="button" tabindex="0" class="btn btn_small" data-act="channel-open" data-name="${name}" data-username="${username}">Відкрити</a>
  </span>`;
}

/** Вікно «Поділитися каналом»: співрозмовники й друзі, кожному — повідомлення з каналом. */
export async function shareChannel({ name, username }) {
  const [dialogs, friends] = await Promise.all([
    get('/dialogs'),
    get(`/users/${me().id}/friends`, { limit: 500 }),
  ]);
  const people = new Map();
  for (const d of dialogs.items) if (d.peer?.id > 0) people.set(d.peer.id, d.peer);
  for (const f of friends.items) if (f.id > 0 && !people.has(f.id)) people.set(f.id, f);
  people.delete(me().id);
  if (!people.size) {
    toast(tr('Поки нема кому надіслати: додайте друзів чи почніть із кимось розмову'));
    return;
  }
  const list = [...people.values()];
  const sent = new Set();
  const row = (u) => html`
    <div class="share_row" data-uid="${u.id}" data-q="${u.name.toLowerCase()}">
      <img class="ava_img" src="${avatarUrl(u)}" alt="">
      <span class="share_name">${u.name}</span>
      ${sent.has(u.id)
        ? html`<span class="share_done">${icon('check', 16)}Надіслано</span>`
        : html`<button type="button" class="btn btn_small" data-send="${u.id}">Надіслати</button>`}
    </div>`;
  const box = modal({
    title: tr('Поділитися каналом'),
    width: 480,
    body: html`
      <div class="share_channel">${icon('send', 18)}<span><b>${name}</b> <span class="muted">@${username}</span></span></div>
      ${list.length > 6 ? html`<input class="box_input share_search" type="search" placeholder="Пошук серед друзів і розмов" aria-label="Пошук">` : ''}
      <div class="share_list">${list.map(row)}</div>`,
  });
  const search = $('.share_search', box.body);
  if (search) {
    search.oninput = () => {
      const s = search.value.trim().toLowerCase();
      for (const el of box.body.querySelectorAll('.share_row')) el.hidden = !!s && !el.dataset.q.includes(s);
    };
  }
  box.body.onclick = (e) => {
    const btn = e.target.closest('[data-send]');
    if (!btn) return;
    const u = people.get(Number(btn.dataset.send));
    busy(btn, async () => {
      await post(`/messages/${u.id}`, { text: channelText(name, username) });
      sent.add(u.id);
      btn.closest('.share_row').outerHTML = String(row(u));
      notifier({ text: tr`Канал надіслано: ${u.name}`, href: `#/chat/${u.id}`, timeout: 3000 });
    }).catch(showError);
  };
}

action('channel-share', (el) => shareChannel({ name: el.dataset.name, username: el.dataset.username }));

/** «Відкрити» в картці: канал у «Новинах»; якщо його тут немає — власник пристрою може додати, решта — у Telegram. */
action('channel-open', async (el) => {
  const { name, username } = el.dataset;
  const { channels = [] } = await busy(el, () => get('/news', { limit: 1 }));
  const ch = channels.find((c) => c.username.toLowerCase() === username.toLowerCase());
  if (ch) return go(`/news?channel=${ch.id}`);
  if (me().is_owner) {
    if (!(await confirmBox(tr`Каналу «${name}» ще немає в «Новинах» на цьому пристрої. Додати його?`, { title: tr('Telegram-канал'), ok: tr('Додати') }))) return;
    try {
      await post('/device/telegram', { username });
      toast(tr('Канал додано — його новини з’являться за хвилину'));
    } catch (e) {
      if (e.status !== 409) throw e; // уже в списку, просто ще вантажиться
    }
    return go('/news');
  }
  window.open(`https://t.me/${username}`, '_blank', 'noopener');
});
