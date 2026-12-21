// «Збережене»: відео й музика, збережені на цьому комп’ютері (лише в застосунку для комп’ютера).
// Сторінка не звертається до сервера, тож працює й тоді, коли він недоступний.
import { bindVideoPlayer } from '../components/video-player.js';
import { on } from '../api.js';
import { html, $, $$, action, setTitle, pageHead, crumbs, tabs, fsize, fdur, fdate, pl, confirmBox, toast, debounce } from '../ui.js';
import { icon } from '../icons.js';
import * as player from '../player.js';
import { desktop } from '../desktop.js';
import * as off from '../offline.js';
import { tr } from '../i18n.js';

const LIMITS = [[1, tr('1 ГБ')], [2, tr('2 ГБ')], [5, tr('5 ГБ')], [10, tr('10 ГБ')], [20, tr('20 ГБ')], [50, tr('50 ГБ')], [0, tr('Без обмежень')]];
const VIDEO_Q = [['360', tr('360p — найменше')], ['480', '480p'], ['720', '720p'], ['1080', '1080p'], ['orig', tr('Оригінал')]];
const AUDIO_Q = [['64', tr('64 кбіт/с — найменше')], ['96', tr('96 кбіт/с')], ['128', tr('128 кбіт/с')], ['192', tr('192 кбіт/с')], ['orig', tr('Оригінал')]];
const AGES = [[0, tr('Ніколи')], [7, tr('Через 7 днів')], [30, tr('Через 30 днів')], [90, tr('Через 90 днів')], [365, tr('Через рік')]];

const tracksWord = (n) => pl(n, 'трек', 'треки', 'треків');
const videosWord = (n) => pl(n, 'відео', 'відео', 'відео');

/** Збережена пісня як трек для плеєра (id — той самий, що й на сервері). */
const asTrack = (it) => ({
  id: off.trackId(it.key), offline_id: it.id, title: it.title, artist: it.artist, album: it.album,
  duration: it.duration, url: off.localUrl(it), ver: off.fromHere(it) ? it.source?.at : undefined,
});

function usageLine() {
  const s = off.getSettings();
  const used = off.getUsage();
  const limit = s.limit_gb * 1024 ** 3;
  const pct = limit ? Math.min(100, (used / limit) * 100) : 0;
  return html`<div class="off_usage">
    <span>${limit ? html`Зайнято <b>${fsize(used)}</b> з ${s.limit_gb} ГБ` : html`Зайнято <b>${fsize(used)}</b>`}</span>
    ${limit ? html`<div class="off_bar"><div style="width:${pct}%"></div></div>` : ''}
  </div>`;
}

function jobsBlock() {
  const list = off.jobList();
  if (!list.length) return '';
  return html`<div class="off_jobs">
    <div class="sub_head">${icon('download', 18)} Зберігається</div>
    ${list.map((j) => html`
      <div class="off_job${j.phase === 'failed' ? ' failed' : ''}">
        ${icon(j.meta.kind === 'video' ? 'video' : 'music', 20)}
        <div class="off_job_info">
          <b>${j.meta.artist ? `${j.meta.artist} – ` : ''}${j.meta.title}</b>
          <small>${off.qualityName(j.meta.kind, j.quality)} · ${off.jobText(j)}</small>
          ${j.phase === 'failed' ? '' : html`<div class="off_bar"><div style="width:${Math.round(off.jobProgress(j) * 100)}%"></div></div>`}
        </div>
        ${j.phase === 'failed' ? html`<a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="offline-retry" data-okey="${j.key}">Ще раз</a>` : ''}
        <a role="button" tabindex="0" class="icon_btn small" data-act="offline-cancel" data-okey="${j.key}" title="Скасувати" aria-label="Скасувати">${icon('x', 18)}</a>
      </div>`)}
  </div>`;
}

let listKey = '';

function musicTab(items) {
  if (!items.length) {
    return html`<div class="empty empty_big">${icon('music', 44)}<b>Збереженої музики ще немає</b>Натисніть ${icon('download', 15)} біля пісні або «Зберегти на комп’ютер» над списком — пісня гратиме навіть без зв’язку з сервером.</div>`;
  }
  const tracks = items.map(asTrack);
  listKey = player.registerList(tracks);
  return html`
    <div class="audio_toolbar">
      <input type="search" class="off_filter" placeholder="Пошук у збереженому" aria-label="Пошук у збереженій музиці">
      <a role="button" tabindex="0" class="btn btn_small" data-act="play" data-pl="${listKey}" data-idx="0">${icon('play', 15)}Слухати все</a>
      <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="offline-shuffle">${icon('shuffle', 15)}Перемішати</a>
    </div>
    <div class="list_count">${tracksWord(items.length)} · ${fsize(items.reduce((s, it) => s + it.size, 0))}</div>
    <div class="audio_list audio_list_big off_tracks">${tracks.map((t, i) => player.audioRow(t, { pl: listKey, idx: i, disk: true }))}</div>`;
}

function videoTab(items) {
  if (!items.length) {
    return html`<div class="empty empty_big">${icon('video', 44)}<b>Збережених відео ще немає</b>Відкрийте відео й натисніть «Зберегти на комп’ютер» — його можна буде дивитися навіть без зв’язку з сервером.</div>`;
  }
  return html`<div class="list_count">${videosWord(items.length)} · ${fsize(items.reduce((s, it) => s + it.size, 0))}</div>
    <div class="video_grid off_videos">${items.map((it) => html`
    <a class="video_card" href="#/offline/video?id=${encodeURIComponent(it.id)}">
      <span class="vc_thumb">${it.thumb ? html`<img src="${off.localThumb(it)}" alt="" loading="lazy">` : html`<span class="no_thumb"></span>`}
        <span class="play_ico"></span>${it.duration ? html`<span class="video_dur">${fdur(it.duration)}</span>` : ''}
        <span class="video_badge">${off.qualityName('video', it.quality)}</span></span>
      <span class="vc_title">${it.title}</span>
      <span class="vc_meta">${fsize(it.size)} · збережено ${fdate(Math.floor(it.saved_at / 1000))}</span>
    </a>`)}</div>`;
}

const select = (name, opts, cur) => html`<select name="${name}" class="off_setting">${opts.map(([v, t]) => html`<option value="${v}" ${String(v) === String(cur) ? 'selected' : ''}>${t}</option>`)}</select>`;

function settingsTab() {
  const s = off.getSettings();
  return html`<div class="off_settings">
    ${usageLine()}
    <label class="form_row"><span class="form_label">Місце для збереженого</span><span class="form_input">${select('limit_gb', LIMITS, s.limit_gb)}
      <span class="hint" style="display:block">Коли місця забракне, спершу видаляється те, що найдовше не відкривали.</span></span></label>
    <label class="form_row"><span class="form_label">Видаляти, якщо не відкривали</span><span class="form_input">${select('max_age_days', AGES, s.max_age_days)}</span></label>
    <label class="form_row"><span class="form_label">Якість відео</span><span class="form_input">${select('video_quality', VIDEO_Q, s.video_quality)}
      <span class="hint" style="display:block">Пропонується першою, коли зберігаєте відео.</span></span></label>
    <label class="form_row"><span class="form_label">Якість музики</span><span class="form_input">${select('audio_quality', AUDIO_Q, s.audio_quality)}
      <span class="hint" style="display:block">З нею зберігаються пісні кнопкою «Зберегти на комп’ютер» у рядку пісні.</span></span></label>
    <div class="form_row"><span class="form_label"></span><span class="form_input off_buttons">
      <a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="offline-folder">${icon('folder', 15)}Відкрити теку</a>
      <a role="button" tabindex="0" class="btn btn_small btn_outline btn_danger" data-act="offline-clear">${icon('trash', 15)}Видалити все збережене</a>
    </span></div>
  </div>`;
}

export async function offlinePage(ctx) {
  setTitle(tr('Збережене'));
  if (!desktop) {
    ctx.render(html`<div class="page_block">${pageHead(tr('Збережене'))}<div class="empty empty_big">${icon('download', 44)}<b>Збереження на комп’ютер є в застосунку «Здибанка» для комп’ютера</b></div></div>`);
    return;
  }
  const draw = () => {
    const items = off.allSaved();
    const music = items.filter((it) => it.kind === 'audio');
    const video = items.filter((it) => it.kind === 'video');
    const tab = ['music', 'video', 'settings'].includes(ctx.query.tab) ? ctx.query.tab : (!music.length && video.length ? 'video' : 'music');
    const q = $('.off_filter', ctx.el)?.value || '';
    ctx.render(html`
      <div class="page_block off_page">
        ${pageHead(tr('Збережене'), html`<span class="muted off_head_usage">${fsize(off.getUsage())}</span>`)}
        <div class="off_jobs_box">${jobsBlock()}</div>
        ${tabs([
          { key: 'music', text: tr('Музика'), href: '#/offline?tab=music', count: music.length || '' },
          { key: 'video', text: tr('Відео'), href: '#/offline?tab=video', count: video.length || '' },
          { key: 'settings', text: tr('Місце й якість'), href: '#/offline?tab=settings' },
        ], tab)}
        ${tab === 'music' ? musicTab(music) : tab === 'video' ? videoTab(video) : settingsTab()}
      </div>`);
    player.markRows();
    const filter = $('.off_filter', ctx.el);
    if (filter) {
      filter.value = q;
      const apply = () => {
        const s = filter.value.trim().toLowerCase();
        for (const row of $$('.audio_row', ctx.el)) row.style.display = !s || row.textContent.toLowerCase().includes(s) ? '' : 'none';
      };
      filter.oninput = debounce(apply, 100);
      if (q) apply();
    }
  };
  draw();
  // збережене змінилось — перемалювати; поступ завантажень — лише блок зверху
  const stop = on('offline', (e) => {
    if (e?.saved) return draw();
    const box = $('.off_jobs_box', ctx.el);
    if (box) box.innerHTML = String(jobsBlock());
    return undefined;
  });
  ctx.onLeave(stop);
}

document.addEventListener('change', async (e) => {
  if (!e.target.matches?.('.off_setting')) return;
  const r = await desktop.settings({ [e.target.name]: e.target.value });
  if (r.removed) toast(tr`Видалено ${pl(r.removed, 'файл', 'файли', 'файлів')}, щоб звільнити місце`);
});

action('offline-shuffle', () => {
  const tracks = player.listOf(listKey);
  if (tracks.length) player.playList(tracks.slice().sort(() => Math.random() - 0.5), 0);
});

action('offline-folder', () => desktop.openFolder());

action('offline-clear', async () => {
  if (!(await confirmBox(tr('Видалити з комп’ютера все збережене? На сервері нічого не зміниться.'), { ok: tr('Видалити все') }))) return;
  await desktop.clear();
  toast(tr('Збережене видалено'));
});

/* ---------- Перегляд збереженого відео ---------- */

export async function offlineVideoPage(ctx) {
  const it = off.savedById(ctx.query.id || '');
  const back = [['#/offline?tab=video', tr('Збережене')]];
  if (!it) {
    setTitle(tr('Збережене'));
    ctx.render(html`<div class="page_block">${pageHead(crumbs(back))}<div class="empty empty_big">${icon('video', 44)}<b>Цього відео вже немає в збереженому</b>Можливо, його видалили, щоб звільнити місце.</div></div>`);
    return;
  }
  setTitle(it.title);
  off.touch(it.id);
  const orig = !window.FT_OFFLINE && off.fromHere(it) && off.sourceHref(it.key);
  ctx.render(html`
    <div class="page_block video_page">
      ${pageHead(crumbs(back))}
      <div class="vp_player"><video src="${off.localUrl(it)}" ${it.thumb ? html`poster="${off.localThumb(it)}"` : ''} controls preload="metadata" playsinline></video></div>
      <div class="vp_cols">
        <div class="vp_main">
          <h3 class="vp_title">${it.title}</h3>
          <div class="vp_meta">Збережено на комп’ютері ${fdate(Math.floor(it.saved_at / 1000))} · ${off.savedText(it)}</div>
        </div>
        <div class="vp_side">
          ${orig ? html`<a class="side_link" href="${orig}">${icon('globe', 18)}Відкрити на сервері</a>` : ''}
          <a role="button" tabindex="0" class="side_link danger" data-act="offline-remove" data-sid="${it.id}">${icon('trash', 18)}Видалити з комп’ютера</a>
        </div>
      </div>
    </div>`);
  bindVideoPlayer(ctx, $('.vp_player video', ctx.el));
  const stop = on('offline', (e) => {
    if (e?.saved && !off.savedById(it.id)) location.hash = '#/offline?tab=video';
  });
  ctx.onLeave(() => {
    stop();
    $('video', ctx.el)?.pause();
  });
}
