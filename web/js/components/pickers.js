// Вибір власного відео чи треку — для дописів на стіні та особистих повідомлень.
import { get, media } from '../api.js';
import { html, modal, toast } from '../ui.js';
import { me } from '../state.js';
import { tr } from '../i18n.js';

/** Вікно з «Моїми відео». Повертає вибране відео або null. */
export async function pickMyVideo(title = tr('Прикріпити відео')) {
  const data = await get('/videos', { user_id: me().id, limit: 100 });
  if (!data.items.length) {
    toast(tr('У вас ще немає відео. Додайте його в розділі «Відео».'));
    return null;
  }
  return new Promise((resolve) => {
    let picked = null;
    const box = modal({
      title,
      width: 600,
      body: html`<div class="pick_grid">${data.items.map((v) => html`
        <a class="pick_video" data-vid="${v.id}" role="button" tabindex="0">
          <span class="att_video_thumb">${v.thumb ? html`<img src="${media(v.thumb)}" alt="">` : html`<span class="no_thumb"></span>`}</span>
          <span>${v.title}</span>
        </a>`)}</div>`,
      onClose: () => resolve(picked),
    });
    box.body.onclick = (e) => {
      const a = e.target.closest('[data-vid]');
      if (!a) return;
      picked = data.items.find((v) => v.id === Number(a.dataset.vid)) || null;
      box.close();
    };
  });
}

/** Вікно з «Моєю музикою». Повертає вибраний трек або null. */
export async function pickMyAudio(title = tr('Прикріпити трек')) {
  const data = await get('/audio', { user_id: me().id });
  if (!data.items.length) {
    toast(tr('У вашій музиці ще порожньо. Додайте треки в розділі «Музика».'));
    return null;
  }
  return new Promise((resolve) => {
    let picked = null;
    const box = modal({
      title,
      width: 500,
      body: html`<div class="pick_list">${data.items.map((a) => html`<a class="pick_audio" data-aid="${a.id}" role="button" tabindex="0"><b>${a.title}</b> <span class="muted">· ${a.artist}</span></a>`)}</div>`,
      onClose: () => resolve(picked),
    });
    box.body.onclick = (e) => {
      const a = e.target.closest('[data-aid]');
      if (!a) return;
      picked = data.items.find((x) => x.id === Number(a.dataset.aid)) || null;
      box.close();
    };
  });
}
