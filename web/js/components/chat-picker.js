import { $, $$, html, busy, showError, toast } from '../ui.js';
import { icon } from '../icons.js';
import { tr } from '../i18n.js';

const emojiGroups = [
  [tr('Настрій'), '😀 😃 😄 😁 😆 🥹 😅 😂 🤣 😊 😇 🙂 🙃 😉 😌 😍 🥰 😘 😋 😛 🤪 🤭 🫣 🤔 🫠 😎 🤓 🥳 🤩 🥲 🥺 😭 😢 😤 😡 🤯 😳 😮 😱 😴 🤗 🫡 🤫 🫶 🤝 🙌 👍 👎 👋 👌 ✌️ 🤞 💪 👏 🙏 🤦'],
  [tr('Серця й знаки'), '❤️ 🧡 💛 💚 🩵 💙 💜 🩷 🖤 🤍 🤎 💔 ❤️‍🔥 💕 💖 💘 💌 💋 🔥 ✨ ⭐ 🌟 💫 🎉 🎊 🎁 🎈 🎂 🏆 🥇 💯 ✅ ❌ ❗ ❓ 💡 📌 ⏰ 🔔 🇺🇦'],
  [tr('Природа'), '🐱 😻 😸 🙀 😿 🐾 🐶 🐻 🦊 🐰 🦔 🐼 🐸 🐣 🐝 🦋 🦉 🐬 🐳 🦄 🌻 🌷 🌹 🌸 🌿 🍀 🌲 🍂 🌈 ☀️ 🌙 ☁️ 🌧️ ❄️ 🌊 🏔️ 🏕️ 🌅 🌍 🪐'],
  [tr('Їжа та напої'), '☕ 🍵 🧋 🥤 🍹 🍺 🥂 🍷 🍕 🍔 🍟 🥪 🌮 🍣 🍲 🥗 🥟 🥐 🍞 🧀 🥓 🍳 🍎 🍒 🍓 🍉 🍋 🍑 🍌 🥑 🌶️ 🍄 🍦 🍩 🍰 🥞 🍫 🍪 🍯 🍿'],
  [tr('Захоплення'), '⚽ 🏀 🎾 🏓 🛹 🚴 🏃 🏊 ⛷️ 🏂 🏋️ 🧘 🎯 🎮 🎲 🧩 📸 🎬 🎤 🎧 🎸 🎹 🎵 🎶 🎨 📚 ✏️ 💻 📱 🛠️ 🚲 🚗 🚂 ✈️ 🚀 🛶 ⛵ 🧳 🗺️ 🏡'],
];
const moods = [
  ['hello', tr('Привіт!'), true], ['hugs', tr('Обіймаю'), true], ['thanks', tr('Дякую!')],
  ['yay', tr('Ура!'), true], ['haha', tr('Ха-ха!'), true], ['ok', tr('Гаразд')],
  ['miss', tr('Сумую'), true], ['coffee', tr('Кави?')], ['sleep', tr('Солодких снів'), true],
];

export function pickerButton() {
  return html`<button type="button" class="icon_btn im_smile" title="Емодзі" aria-label="Емодзі" aria-expanded="false">${icon('smile', 22)}</button>`;
}

function collection(tab) {
  if (tab === 'emoji') return html`${emojiGroups.map(([label, symbols]) => html`<section>
    <h4>${label}</h4><div class="im_symbols">${symbols.split(' ').map((emoji) => html`<button type="button" data-symbol="${emoji}">${emoji}</button>`)}</div>
  </section>`)}`;
  const gif = tab === 'gif';
  return html`<div class="im_mood_grid">${moods.map(([key, name, animated]) => {
    if (gif && !animated) return '';
    const src = `img/moods/${key}.${gif ? 'gif' : 'png'}`;
    const still = gif && matchMedia('(prefers-reduced-motion: reduce)').matches;
    return html`<button type="button" data-src="${src}" aria-label="${name}" title="${name}">
      <img src="${still ? 'img/moods/' + key + '.png' : src}" alt=""></button>`;
  })}</div>
  ${gif ? html`<label class="im_gif_file">${icon('upload', 16)}GIF із пристрою<input type="file" class="file_input" accept="image/gif,.gif"></label>` : ''}`;
}

export function bindPicker(ctx, form, attach) {
  const toggle = $('.im_smile', form);
  const ta = $('textarea', form);
  const panel = document.createElement('div');
  panel.className = 'im_palette';
  panel.hidden = true;
  panel.innerHTML = String(html`<div class="im_palette_head">
    <button type="button" data-tab="emoji">Емодзі</button>
    ${attach ? html`<button type="button" data-tab="stickers">Стікери</button><button type="button" data-tab="gif">GIF</button>` : ''}
    <button type="button" class="icon_btn" aria-label="Закрити панель">${icon('x', 17)}</button>
  </div><div class="im_palette_body"></div>`);
  form.append(panel);
  const body = $('.im_palette_body', panel);
  let tab = 'emoji';
  const pane = form.closest('.chat_pane');
  const fit = () => {
    const room = form.getBoundingClientRect().top - pane.getBoundingClientRect().top - 12;
    panel.style.setProperty('--palette-room', Math.max(100, room) + 'px');
  };
  const observer = window.ResizeObserver ? new ResizeObserver(fit) : null;
  function select(next) {
    tab = next;
    for (const b of $$('[data-tab]', panel)) b.setAttribute('aria-pressed', String(b.dataset.tab === tab));
    body.innerHTML = String(collection(tab));
    body.scrollTop = 0;
    const input = $('input', body);
    if (input) input.onchange = () => {
      const file = input.files[0];
      if (!file) return;
      input.value = '';
      if (file.type !== 'image/gif') return toast(tr('Виберіть файл GIF'));
      try { attach(file, 'GIF'); close(); } catch (e) { showError(e); }
    };
  }
  function close() {
    observer?.disconnect();
    panel.hidden = true;
    body.replaceChildren();
    toggle.setAttribute('aria-expanded', 'false');
  }
  toggle.onclick = () => {
    if (!panel.hidden) return close();
    select(tab);
    fit();
    observer?.observe(form);
    observer?.observe(pane);
    panel.hidden = false;
    toggle.setAttribute('aria-expanded', 'true');
    if (toggle.matches(':focus-visible')) $('[data-tab][aria-pressed=true]', panel).focus();
  };
  $('.icon_btn', panel).onclick = () => { close(); toggle.focus(); };
  panel.onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const { symbol, src, tab: next } = button.dataset;
    if (next) return select(next);
    if (symbol) {
      const size = ta.value.length - ta.selectionEnd + ta.selectionStart + symbol.length;
      if (ta.maxLength >= 0 && size > ta.maxLength) return toast(tr('Повідомлення надто довге'));
      ta.setRangeText(symbol, ta.selectionStart, ta.selectionEnd, 'end');
      ta.dispatchEvent(new Event('input', { bubbles: true }));
      if (!matchMedia('(pointer: coarse)').matches) ta.focus({ preventScroll: true });
    }
    if (src) busy(button, async () => {
      const response = await fetch(src);
      const blob = await response.blob();
      if (!response.ok || !['image/png', 'image/gif'].includes(blob.type)) throw Error(tr('Не вдалося відкрити зображення'));
      if (!ctx.alive() || !button.isConnected) return;
      const gif = blob.type === 'image/gif';
      attach(new File([blob], src.split('/').pop(), { type: blob.type }), gif ? 'GIF' : tr('Стікер'));
      close();
    }).catch(showError);
  };
  const outside = (e) => {
    if (!panel.hidden && !panel.contains(e.target) && !toggle.contains(e.target)) close();
  };
  const escape = (e) => {
    if (!panel.hidden && e.key === 'Escape') { e.stopPropagation(); close(); toggle.focus(); }
  };
  form.addEventListener('submit', close);
  document.addEventListener('pointerdown', outside, true);
  document.addEventListener('keydown', escape, true);
  ctx.onLeave(() => {
    observer?.disconnect();
    document.removeEventListener('pointerdown', outside, true);
    document.removeEventListener('keydown', escape, true);
  });
}
