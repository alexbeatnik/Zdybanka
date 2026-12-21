import { upload } from '../api.js';
import { me } from '../state.js';
import { html, $, $$, fileButton, uploadHandler, dropZone, avatarUrl, autosize, confirmBox, busy, formHandler, showError, toast } from '../ui.js';
import { icon } from '../icons.js';
import { prepareImage } from '../media.js';
import { pickMyVideo, pickMyAudio } from './pickers.js';
import { postDraft, DraftConflict } from './post-drafts.js';
import { tr } from '../i18n.js';

export function postForm({ placeholder, ownerId, ownerName }) {
  return html`<form class="post_form" data-form="new-post" aria-busy="true" inert
    ${dropZone(tr('Відпустіть, щоб прикріпити фото'), { upload: 'post-photo', multiple: true, accept: 'image/*' })}>
    <img class="post_form_ava" src="${avatarUrl(me())}" alt="">
    <div class="post_editor_head">
      <div><b>${me().name}</b><small>${ownerId === me().id ? tr('Моя сторінка') : tr`На сторінці · ${ownerName}`}</small></div>
      <button type="button" class="draft_view" title="Перегляд" aria-pressed="false">${icon('eye', 17)}Перегляд</button>
      <button type="button" class="icon_btn draft_clear" title="Видалити чернетку" aria-label="Видалити чернетку">${icon('trash', 18)}</button>
    </div>
    <div class="post_input">
      <textarea name="text" maxlength="10000" rows="1" placeholder="${placeholder}" aria-label="${placeholder}"></textarea>
      <button type="button" class="icon_btn" data-act="text-emoji" title="Емодзі" aria-label="Емодзі для допису" aria-haspopup="menu">${icon('smile', 21)}</button>
    </div>
    <div class="post_form_atts"></div>
    <div class="draft_preview"></div>
    <div class="draft_meta"><span role="status" title="Чернетка на цьому пристрої до виходу з акаунта"></span><span class="draft_count"></span></div>
    <div class="post_form_bar">
      ${fileButton(html`${icon('image', 18)}<span>Додати фото</span>`, 'post-photo', { multiple: true, accept: 'image/*', cls: 'attach_btn' })}
      <button type="button" class="attach_btn" data-pick="video">${icon('video', 18)}<span>Відео</span></button>
      <button type="button" class="attach_btn" data-pick="audio">${icon('music', 18)}<span>Музика</span></button>
      <button type="submit" class="btn" title="Опублікувати (Ctrl / ⌘ + Enter)">${icon('send', 16)}Опублікувати</button>
    </div>
  </form>`;
}

const editors = new WeakMap();
const publishing = new Map();
uploadHandler('post-photo', (files, el) => editors.get(el.closest('form'))?.addPhotos(files));
formHandler('new-post', (form) => editors.get(form)?.publish());

export function bindPostEditor(form, { ownerId, published, postPreview, onLeave }) {
  const storage = postDraft(ownerId);
  const ta = $('textarea', form);
  const box = $('.post_form_atts', form);
  const preview = $('.draft_preview', form);
  const toggle = $('.draft_view', form);
  const clear = $('.draft_clear', form);
  const status = $('[role=status]', form);
  const submit = $('[type=submit]', form);
  const draft = { text: '', photos: [] };
  let left = false;
  let preparing = false;
  let selected = 0;
  let change = 0;
  let photosDirty = false;
  const hasContent = () => !!(draft.text || draft.photos.length || draft.video || draft.audio);
  const revoke = (ph) => URL.revokeObjectURL(ph.url);
  onLeave(() => {
    left = true;
    editors.delete(form);
    draft.photos.forEach(revoke);
  });

  function sync() {
    const active = hasContent() || preparing;
    form.classList.toggle('editing', active);
    toggle.disabled = clear.disabled = preparing || !active;
    $('.draft_count', form).textContent = `${ta.value.length} / ${ta.maxLength}`;
  }
  function showStatus(text, failed = false) {
    if (status.textContent !== text) status.textContent = text;
    status.classList.toggle('unsaved', failed);
  }
  async function save(withPhotos = false) {
    sync();
    const version = ++change;
    photosDirty ||= withPhotos;
    if (photosDirty) showStatus(tr('Зберігаю…'));
    try {
      await storage.write(hasContent() ? draft : null, photosDirty);
      if (change !== version) return;
      photosDirty = false;
      showStatus(hasContent() ? tr('Чернетку збережено') : '');
    } catch (err) {
      if (change !== version) return;
      const message = err instanceof DraftConflict
        ? tr('Зміни не збережено. Інша вкладка оновила чернетку')
        : tr('Не вдалося зберегти чернетку');
      showStatus(message, true);
      if (!hasContent() && !left && storage.hasSavedDraft) toast(tr('Не вдалося очистити збережену чернетку'));
    }
  }

  function showPreview(show) {
    form.classList.toggle('previewing', show);
    toggle.setAttribute('aria-pressed', String(show));
    toggle.title = show ? tr('Редагувати') : tr('Перегляд');
    toggle.innerHTML = String(show ? html`${icon('edit', 17)}Редагувати` : html`${icon('eye', 17)}Перегляд`);
    preview.innerHTML = show ? String(postPreview(draft)) : '';
  }
  toggle.onclick = () => showPreview(!form.classList.contains('previewing'));

  function renderAttachments() {
    const { photos, video, audio } = draft;
    const count = photos.length;
    selected = Math.max(0, Math.min(selected, count - 1));
    const attachment = (kind, label) => html`<div class="draft_file">${icon(kind === 'video' ? 'video' : 'music', 18)}
      <span>${label}</span><button class="icon_btn" type="button" data-remove="${kind}" aria-label="Прибрати ${kind === 'video' ? tr('відео') : tr('музику')}">${icon('x', 16)}</button></div>`;
    box.innerHTML = String(html`${count ? html`
      <div class="draft_photos">
        ${photos.map((ph, i) => html`<div class="draft_tile" data-index="${i}">
          <button type="button" data-photo="${i}" aria-label="Фото ${i + 1} з ${count}" title="${ph.name}" aria-pressed="${String(selected === i)}">
            <img draggable="false" src="${ph.url}" alt=""><span>${i + 1}</span>
          </button>
          <button type="button" data-remove="${i}" aria-label="Прибрати фото ${i + 1}">${icon('x', 15)}</button>
        </div>`)}
      </div>
      <div class="draft_sort"><b>Фото · ${count}/9</b>
        ${count > 1 ? html`<span>Перетягніть або виберіть фото</span>
          <button type="button" class="icon_btn" data-step="-1" aria-label="Перемістити фото раніше">${icon('chevron-left', 19)}</button>
          <button type="button" class="icon_btn" data-step="1" aria-label="Перемістити фото далі">${icon('chevron-right', 19)}</button>` : ''}
      </div>` : ''}
      ${video ? attachment('video', video.title) : ''}
      ${audio ? attachment('audio', `${audio.artist} – ${audio.title}`) : ''}`);
    selectPhoto(selected);
  }

  function selectPhoto(index) {
    selected = index;
    for (const b of $$('[data-photo]', box)) b.setAttribute('aria-pressed', String(Number(b.dataset.photo) === index));
    for (const b of $$('[data-step]', box)) b.disabled = index + Number(b.dataset.step) < 0 || index + Number(b.dataset.step) >= draft.photos.length;
  }

  function move(from, to, keyboard) {
    if (from === to || to < 0 || to >= draft.photos.length) return;
    draft.photos.splice(to, 0, draft.photos.splice(from, 1)[0]);
    selected = to;
    renderAttachments();
    if (keyboard) $(`[data-photo="${to}"]`, box).focus({ preventScroll: true });
    save(true);
  }
  bindPhotoDrag(box, move);
  box.onkeydown = (e) => {
    if (!e.target.matches('[data-photo]') || !['ArrowLeft', 'ArrowRight'].includes(e.key)) return;
    e.preventDefault();
    const index = Number(e.target.dataset.photo);
    move(index, index + (e.key === 'ArrowLeft' ? -1 : 1), true);
  };
  box.onclick = (e) => {
    const button = e.target.closest('button');
    if (!button) return;
    const { photo, step, remove } = button.dataset;
    if (photo != null) return selectPhoto(Number(photo));
    if (step) return move(selected, selected + Number(step), e.detail === 0);
    const isFile = remove === 'video' || remove === 'audio';
    if (isFile) delete draft[remove];
    else {
      revoke(draft.photos.splice(Number(remove), 1)[0]);
      if (selected > Number(remove)) selected--;
    }
    renderAttachments();
    save(!isFile);
  };

  async function addPhotos(files) {
    if (preparing) return toast(tr('Зачекайте, фото ще готуються'));
    if (draft.photos.length + files.length > 9) return toast(tr('До допису можна додати до 9 фото'));
    preparing = true;
    sync();
    showStatus(tr('Готую фото…'));
    showPreview(false);
    try {
      for (const file of files) {
        const ph = await prepareImage(file);
        if (left) return;
        photosDirty = true;
        draft.photos.push({ ...ph, url: URL.createObjectURL(ph.blob) });
        renderAttachments();
      }
    } finally {
      preparing = false;
      if (!left) save(true);
    }
  }
  for (const button of $$('[data-pick]', form)) button.onclick = async () => {
    const kind = button.dataset.pick;
    const media = await (kind === 'video' ? pickMyVideo() : pickMyAudio()).catch(showError);
    if (!left && media) {
      draft[kind] = media;
      renderAttachments();
      save();
    }
  };

  function resetSent({ text, photos, video, audio }) {
    if (draft.text === text) draft.text = '';
    draft.photos = draft.photos.filter((photo) => {
      if (!photos.includes(photo)) return true;
      revoke(photo);
      return false;
    });
    if (draft.video === video) delete draft.video;
    if (draft.audio === audio) delete draft.audio;
    if (!left) {
      showPreview(false);
      ta.value = draft.text;
      sync();
      ta.dispatchEvent(new Event('input'));
      renderAttachments();
    }
    return save(true);
  }

  clear.onclick = async () => {
    if (preparing) return toast(tr('Зачекайте, фото ще готуються'));
    if (await confirmBox(tr('Видалити текст і всі вкладення чернетки?'), { ok: tr('Видалити') }) && !left) {
      await resetSent({ ...draft });
      ta.focus();
    }
  };

  async function publish() {
    if (preparing) return toast(tr('Зачекайте, фото ще готуються'));
    if (publishing.has(storage.key)) return;
    const { text, video, audio } = draft;
    const photos = [...draft.photos];
    if (!text.trim() && !photos.length && !video && !audio) {
      showPreview(false);
      return ta.focus();
    }
    const fd = new FormData();
    fd.append('owner_id', ownerId);
    fd.append('text', text.trim());
    if (video) fd.append('video_id', video.id);
    if (audio) fd.append('audio_id', audio.id);
    for (const photo of photos) {
      fd.append('width', photo.width || 0);
      fd.append('height', photo.height || 0);
      fd.append('photo', photo.blob, photo.name);
    }
    const task = busy(submit, async () => {
      const result = await upload('/wall', fd);
      // Під час завантаження автор уже міг почати наступний допис.
      await resetSent({ text, photos, video, audio });
      if (!left) await published(result);
    });
    publishing.set(storage.key, task);
    try { await task; } finally { publishing.delete(storage.key); }
  }

  async function restore() {
    // На час повернення зі стіни в стрічку попередній запит ще може виконуватись.
    await publishing.get(storage.key)?.catch(() => {});
    try {
      const saved = await storage.read();
      if (left) return;
      if (saved.revision) {
        draft.text = saved.text;
        draft.video = saved.video;
        draft.audio = saved.audio;
        draft.photos = saved.photos.map((ph) => ({ ...ph, url: URL.createObjectURL(ph.blob) }));
        ta.value = draft.text;
        showStatus(tr('Чернетку відновлено'));
        renderAttachments();
      }
    } catch {
      showStatus(tr('Автозбереження недоступне'), true);
    }
    if (left) return;
    sync();
    ta.addEventListener('input', () => {
      if (ta.value === draft.text || left) return;
      draft.text = ta.value;
      save();
    });
    autosize(ta);
    editors.set(form, { publish, addPhotos });
    form.inert = false;
    form.removeAttribute('aria-busy');
  }
  restore().catch(showError);
}

// Спільне перетягування мишею, пальцем і стилусом. Рух починається лише після порогу.
function bindPhotoDrag(box, move) {
  let drag;
  box.onpointerdown = (e) => {
    const tile = e.target.closest('[data-photo]');
    if (!tile || !e.isPrimary || e.button !== 0 || box.querySelectorAll('[data-photo]').length < 2) return;
    drag = { tile, x: e.clientX, y: e.clientY, id: e.pointerId };
    tile.setPointerCapture(e.pointerId);
  };
  box.onpointermove = (e) => {
    if (!drag || drag.id !== e.pointerId) return;
    const { tile, x, y } = drag;
    const dx = e.clientX - x, dy = e.clientY - y;
    if (!drag.moving && Math.hypot(dx, dy) < 6) return;
    drag.moving = true;
    tile.classList.add('dragging');
    tile.style.transform = `translate(${dx}px, ${dy}px) scale(.94)`;
    drag.target?.classList.remove('drop_here');
    drag.target = document.elementFromPoint(e.clientX, e.clientY)?.closest('.draft_tile');
    drag.target?.classList.add('drop_here');
  };
  function finish(e) {
    if (!drag || drag.id !== e.pointerId) return;
    const { tile, target, moving } = drag;
    drag = null;
    tile.classList.remove('dragging');
    tile.style.transform = '';
    target?.classList.remove('drop_here');
    if (moving && e.type === 'pointerup' && target && box.contains(tile) && box.contains(target)) {
      move(Number(tile.dataset.photo), Number(target.dataset.index), false);
    }
  }
  box.onpointerup = box.onpointercancel = box.onlostpointercapture = finish;
}
