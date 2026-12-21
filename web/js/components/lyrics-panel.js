import { getServer, get, put, on } from '../api.js';
import { $, html, fdur } from '../ui.js';
import { icon } from '../icons.js';
import { me } from '../state.js';
import { activeLine, maxSize, parseLyrics, stamp, unmarked } from '../lyrics.js';
import { tr } from '../i18n.js';

function cueTime(ms) {
  const seconds = fdur(Math.floor(ms / 1000));
  return ms % 1000 ? seconds + '.' + String(ms % 1000).padStart(3, '0').replace(/0+$/, '') : seconds;
}

function lyricsKey(track) {
  return 'zd_lyrics/' + JSON.stringify([getServer(), me()?.id, track.id, track.ver ?? track.created_at ?? track.offline_id]);
}

export function bindLyrics(panel, { current, position, seekTo, canSeek }) {
  const root = $('.fp_lyrics', panel);
  const drafts = new Map();
  let key, cues = [], active = -1, source = '', editor;
  let followTimer;
  function resumeFollow() {
    clearTimeout(followTimer);
    followTimer = null;
    const button = $('.ly_follow', root);
    if (button) button.hidden = true;
    sync(true);
  }
  let endpoint, rev, generation = 0, saving = false, localCopy = '';
  const localOnly = () => !endpoint || rev == null;
  const hint = () => localOnly() ? tr('Текст зберігається лише на цьому пристрої.')
    : source && !rev ? tr('Цей текст є лише на пристрої. Збережіть, щоб синхронізувати.')
    : tr('Приватний текст для ваших пристроїв.');
  function cache(text, version) {
    if (text) localStorage.setItem(key, text);
    else localStorage.removeItem(key);
    if (version) localStorage.setItem(key + '/rev', version);
    else localStorage.removeItem(key + '/rev');
  }
  async function commit(value, parsed) {
    if (saving) return;
    for (const button of root.querySelectorAll('button:not([data-ms])')) button.disabled = true;
    if (editor) editor.readOnly = true;
    const request = ++generation;
    saving = true;
    try {
      if (!localOnly()) {
        const result = await put(endpoint, { text: value, rev });
        if (request !== generation) return;
        rev = result.rev;
      }
      try { cache(value, rev); } catch {
        if (localOnly()) return error(tr('Бракує місця для тексту на пристрої.'));
      }
      source = value;
      localCopy = '';
      cues = parsed;
      display();
    } catch (e) {
      if (request !== generation) return;
      if (e.status === 409 && !editor) {
        await load(true);
      } else if (e.status === 409) {
        error(tr('Текст уже змінився. Скопіюйте свої правки й натисніть «Скасувати», щоб відкрити нову версію.'));
      } else error(e.message);
    } finally {
      if (request === generation) {
        saving = false;
        if (editor) editor.readOnly = false;
        for (const b of root.querySelectorAll('button:not([data-ms])')) b.disabled = false;
        if (editor) $('.ly_stamp', root).disabled = !unmarked(editor.value);
      }
    }
  }
  function sync(force = false) {
    if (root.hidden || editor || !cues.length) return;
    const list = $('.ly_lines', root);
    const i = activeLine(cues, position());
    if (!force && i === active) return;
    list.children[active]?.removeAttribute('aria-current');
    active = i;
    const line = list.children[i];
    if (line) line.setAttribute('aria-current', 'true');
    if (followTimer) return;
    const top = line ? line.offsetTop - (list.clientHeight - line.offsetHeight) / 2 : 0;
    list.scrollTo({ top, behavior: !force && !matchMedia('(prefers-reduced-motion: reduce)').matches ? 'smooth' : 'auto' });
  }
  function error(message) {
    $('.ly_error', root).textContent = message;
  }
  function display() {
    editor = null;
    active = -1;
    clearTimeout(followTimer);
    followTimer = null;
    root.innerHTML = String(html`<div class="fp_heading"><h2>Текст пісні</h2>
      <button class="ly_edit">${icon('edit', 16)} ${source ? tr('Змінити') : tr('Вставити')}</button></div>
      ${cues.length ? html`<div class="ly_lines">${cues.map((cue) => html`<button data-ms="${cue.time}" ${canSeek() ? '' : 'disabled'}><time>${cueTime(cue.time)}</time><span>${cue.text || '♪'}</span></button>`)}</div>
          <button class="ly_follow" hidden>${icon('lyrics', 16)}До поточного рядка</button>`
        : html`<div class="ly_empty">${icon('lyrics', 42)}<strong>Додайте слова до треку</strong>
          <p>Відкрийте LRC із часовими мітками або вставте текст і позначте початок кожного рядка під музику.</p></div>`}
      <div class="ly_actions">
        <button class="ly_import">${icon('upload', 16)} Відкрити LRC</button>
        <input type="file" accept=".lrc,.txt" hidden>
        ${source ? html`<button class="ly_remove">Прибрати</button>` : ''}
      </div>
      <small>${hint()}</small>
      ${localCopy ? html`<button class="ly_local">Відкрити локальну версію</button>` : ''}
      ${source && !rev && endpoint && rev != null ? html`<button class="ly_publish">Синхронізувати текст</button>` : ''}
      <p class="ly_error" role="alert"></p>`);
    $('.ly_edit', root).onclick = () => edit(source);
    const local = $('.ly_local', root);
    if (local) local.onclick = () => edit(localCopy);
    const publish = $('.ly_publish', root);
    if (publish) publish.onclick = () => commit(source, cues);
    const list = $('.ly_lines', root);
    if (list) {
      list.onclick = (e) => {
        const line = e.target.closest('[data-ms]');
        if (!line || !canSeek()) return;
        seekTo(Number(line.dataset.ms) / 1000);
        resumeFollow();
      };
      const follow = $('.ly_follow', root);
      follow.onclick = resumeFollow;
      list.onwheel = list.ontouchmove = () => {
        clearTimeout(followTimer);
        follow.hidden = false;
        followTimer = setTimeout(resumeFollow, 5000);
      };
    }
    const file = $('input', root);
    $('.ly_import', root).onclick = () => file.click();
    file.onchange = async () => {
      const item = file.files[0];
      if (!item) return;
      file.value = '';
      if (item.size > maxSize) return error(tr('Файл має бути до 128 КБ.'));
      try {
        const text = new TextDecoder('utf-8', { fatal: true }).decode(await item.arrayBuffer());
        if (file.isConnected) edit(text);
      } catch {
        if (file.isConnected) error(tr('Не вдалося прочитати файл. Перевірте кодування UTF-8.'));
      }
    };
    const remove = $('.ly_remove', root);
    if (remove) remove.onclick = () => {
      if (!confirm(rev ? tr('Прибрати текст пісні з усіх ваших пристроїв?') : tr('Прибрати текст пісні з пристрою?'))) return;
      if (!rev && endpoint) {
        cache('', null);
        load(true);
      } else commit('', []);
    };
    sync(true);
  }

  function edit(text) {
    root.innerHTML = String(html`<div class="fp_heading"><h2>Час рядків</h2><button class="ly_cancel">Скасувати</button></div>
      <p>Натискайте «Позначити» на початку кожного рядка. Готові мітки LRC можна зберегти одразу.</p>
      <textarea spellcheck="false" aria-label="Текст пісні з часовими мітками" placeholder="Вставте текст пісні…"></textarea>
      <div class="ly_preview"></div>
      <div class="ly_actions">
        <button class="ly_stamp">${icon('clock', 16)} Позначити</button>
        <button class="ly_save">Зберегти</button>
      </div>
      <small>${hint()}</small>
      <p class="ly_error" role="alert"></p>`);
    editor = $('textarea', root);
    editor.value = text;
    const mark = $('.ly_stamp', root);
    const preview = $('.ly_preview', root);
    function previewNext() {
      const next = unmarked(editor.value);
      mark.disabled = !next;
      preview.textContent = next ? tr('Далі · ') + next.text : editor.value.trim() ? tr('Перевірте мітки й збережіть текст') : '';
      error('');
    }
    editor.oninput = previewNext;
    previewNext();
    mark.onclick = () => {
      const next = unmarked(editor.value);
      if (!next) return;
      editor.setRangeText(stamp(position()) + ' ', next.start, next.start, 'end');
      previewNext();
    };
    $('.ly_cancel', root).onclick = () => {
      editor = null;
      load(true);
    };
    $('.ly_save', root).onclick = () => {
      const value = editor.value.trim();
      let parsed;
      try { parsed = parseLyrics(value); } catch (e) { return error(e.message); }
      commit(value, parsed);
    };
    if (!text) editor.focus();
  }

  async function load(force = false) {
    const track = current();
    if (!track || (!force && key === lyricsKey(track))) return;
    if (editor) drafts.set(key, { text: editor.value, rev });
    editor = null;
    const request = ++generation;
    saving = false;
    key = lyricsKey(track);
    source = localStorage.getItem(key) || '';
    localCopy = '';
    rev = null;
    cues = [];
    endpoint = !window.FT_OFFLINE && Number.isSafeInteger(track.id) && track.id > 0 && (!track.offline_id || track.ver)
      ? '/audio/' + track.id + '/lyrics' : null;
    if (endpoint) {
      root.innerHTML = tr('<p role="status">Завантажуємо текст…</p>');
      const remote = await get(endpoint).catch(() => null);
      if (request !== generation || !root.isConnected) return;
      if (remote) {
        rev = remote.rev;
        if (rev) {
          // Не втрачати стару локальну версію, якщо на іншому пристрої вже є своя.
          if (source && source !== remote.text && !localStorage.getItem(key + '/rev')) localCopy = source;
          source = remote.text;
          if (!localCopy) {
            try { cache(source, rev); } catch { /* Серверна версія доступна без кешу. */ }
          }
        }
      }
    }
    try { if (source) cues = parseLyrics(source); } catch { /* Залишаємо текст для виправлення. */ }
    if (drafts.has(key)) {
      const draft = drafts.get(key);
      edit(draft.text);
      if (draft.rev !== rev) error(tr('На іншому пристрої вже є зміни. Збереження замінить їх вашою чернеткою.'));
      drafts.delete(key);
    } else display();
  }
  function show() {
    if (saving && key === lyricsKey(current())) return;
    if (!editor || key !== lyricsKey(current())) load(true);
  }
  const offTrack = on('player', () => { if (!root.hidden) load(); });
  const refresh = ({ id } = {}) => {
    if (!root.hidden && !editor && !saving && (!id || id === current()?.id)) load(true);
  };
  const offLyrics = on('lyrics_changed', refresh);
  const offHello = on('hello', () => refresh());
  const offTime = on('player-time', sync);
  function stop() {
    clearTimeout(followTimer);
    generation++;
    offLyrics();
    offHello();
    offTrack();
    offTime();
  }
  return { show, stop };
}
