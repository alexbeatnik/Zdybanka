import { get, on } from '../api.js';
import { $, html, setTitle, blockHead } from '../ui.js';
import { me } from '../state.js';
import { icon } from '../icons.js';
import { bindResume } from './audio.js';
import { continueRow } from './library.js';
import { videoCard } from './videos.js';
import * as player from '../player.js';
import { tr } from '../i18n.js';

export async function mediaPage(ctx) {
  setTitle(tr('Медіа'));
  const [audio, videos, resume] = await Promise.all([
    get('/audio', { limit: 8 }), get('/videos', { user_id: me().id, limit: 6 }), continueRow(),
  ]);
  if (!ctx.alive()) return;
  const pl = player.registerList(audio.items, ctx);
  ctx.render(html`<div class="media_hub">
    <h1 class="feed_title">Медіа</h1>
    <nav class="media_links">
      <a href="#/audio">${icon('music', 21)}Музика</a>
      <a href="#/videos">${icon('video', 21)}Відео</a>
      <a href="#/albums/${me().id}">${icon('image', 21)}Фото</a>
      <a href="#/videos?tab=together">${icon('users', 21)}Дивитися разом</a>
    </nav>
    ${resume}
    <div class="music_resume" hidden></div>
    <div class="media_queue"></div>
    <section class="card">
      ${blockHead(tr('Моя музика'), { right: html`<a href="#/audio">Уся музика</a>` })}
      <nav class="media_shortcuts" aria-label="Моя музика">
        <a href="#/audio?view=playlists">${icon('playlist', 16)}Плейлисти</a>
        <a href="#/audio?view=favorites">${icon('heart', 16)}Улюблені</a>
        <a href="#/audio?view=history">${icon('clock', 16)}Історія</a>
        ${window.SERVER_INFO?.podcasts ? html`<a href="#/podcasts">${icon('mic', 16)}Подкасти</a>` : ''}
      </nav>
      <div class="audio_list_big">${audio.items.length ? audio.items.map((a, idx) => player.audioRow(a, { pl, idx, library: true }))
        : html`<a class="media_add" href="#/audio">${icon('plus', 20)}Додати перший трек</a>`}</div>
    </section>
    <section class="card">
      ${blockHead(tr('Мої відео'), { right: html`<a href="#/videos">Усі відео</a>` })}
      ${videos.items.length ? html`<div class="video_grid">${videos.items.map((v) => videoCard(v))}</div>` : html`<a class="media_add" href="#/videos">${icon('plus', 20)}Додати перше відео</a>`}
    </section>
  </div>`);
  bindResume(ctx, $('.music_resume', ctx.el));
  const queue = $('.media_queue', ctx.el);
  let limit = 20;
  function updateQueue({ queueChanged = true } = {}) {
    if (!ctx.alive() || !queueChanged) return;
    queue.innerHTML = String(player.queueView(limit));
    const more = $('.queue_more', queue);
    if (more) more.onclick = () => {
      const firstNew = limit;
      limit += 20;
      updateQueue();
      queue.querySelectorAll('.queue_track')[firstNew]?.focus({ preventScroll: true });
    };
    player.updateUI();
  }
  updateQueue();
  player.markRows(ctx.el);
  ctx.onLeave(on('player', updateQueue));
}
