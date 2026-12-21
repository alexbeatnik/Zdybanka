import { html, $, $$, toNode, action } from '../ui.js';
import { icon } from '../icons.js';
import { flushRows } from '../rows.js';
import { tr } from '../i18n.js';

// Один горизонтальний жест — одне фото. Не заважаємо гортати сторінку чи масштабувати двома пальцями.
export function swipePhotos(stage, step) {
  let start;
  stage.addEventListener('touchstart', (e) => {
    start = e.touches.length === 1 ? e.touches[0] : null;
  }, { passive: true });
  stage.addEventListener('touchcancel', () => { start = null; });
  stage.addEventListener('touchend', (e) => {
    if (!start || e.touches.length) return;
    const dx = e.changedTouches[0].clientX - start.clientX;
    const dy = e.changedTouches[0].clientY - start.clientY;
    start = null;
    if (Math.abs(dx) > 50 && Math.abs(dx) > Math.abs(dy) * 1.5) step(dx > 0 ? -1 : 1);
  }, { passive: true });
}

action('photo-zoom', (trigger) => {
  const group = trigger.closest('.post_gallery, [data-photo-group]');
  if (group) flushRows(group); // папка з диска малюється частинами — перегляд має бачити всі її фото
  const photos = group ? $$('[data-act="photo-zoom"]', group) : [trigger];
  const multiple = photos.length > 1;
  const src = (el) => el.dataset.src || $('img', el).src;
  let index = photos.indexOf(trigger);
  const layer = toNode(html`
    <dialog class="lightbox" aria-label="Перегляд фото">
      <div class="lb_bar">
        <span class="lb_count" aria-live="polite"></span>
        <a class="lb_details" hidden>До фото ${icon('chevron-right', 16)}</a>
        ${trigger.dataset.link ? html`<a class="lb_btn" href="${trigger.dataset.link}" target="_blank" rel="noopener" title="Відкрити в Telegram" aria-label="Відкрити в Telegram">${icon('send', 20)}</a>` : ''}
        ${trigger.dataset.orig ? html`<a class="lb_btn lb_orig" download title="Завантажити оригінал" aria-label="Завантажити оригінал">${icon('download', 20)}</a>` : ''}
        <button class="lb_btn lb_zoom" aria-label="Збільшити" title="Збільшити" aria-pressed="false">${icon('zoom', 21)}</button>
        <button class="lb_btn lb_x" title="Закрити (Esc)" aria-label="Закрити" autofocus>${icon('x', 24)}</button>
      </div>
      <div class="lb_stage">
        <div class="lb_canvas"><img class="lb_img" alt="" draggable="false"></div>
        ${multiple ? html`<button class="lb_btn lb_prev" aria-label="Попереднє фото">${icon('chevron-left', 25)}</button>
          <button class="lb_btn lb_next" aria-label="Наступне фото">${icon('chevron-right', 25)}</button>` : ''}
      </div>
      <div class="lb_caption"></div>
      ${multiple ? html`<div class="lb_strip">${photos.map((el, i) => html`<button aria-label="Фото ${i + 1} з ${photos.length}">
        <img src="${$('img', el)?.src || src(el)}" alt="" loading="lazy"></button>`)}</div>` : ''}
    </dialog>`);
  const canvas = $('.lb_canvas', layer);
  const img = $('.lb_img', layer);
  const zoom = $('.lb_zoom', layer);
  const details = $('.lb_details', layer);
  const thumbs = $$('.lb_strip button', layer);
  function setZoom(on) {
    canvas.classList.toggle('zoomed', on);
    zoom.setAttribute('aria-pressed', String(on));
    zoom.title = on ? tr('Зменшити') : tr('Збільшити');
    zoom.setAttribute('aria-label', zoom.title);
    zoom.innerHTML = String(icon(on ? 'shrink' : 'zoom', 21));
    canvas.scrollLeft = (canvas.scrollWidth - canvas.clientWidth) / 2;
    canvas.scrollTop = (canvas.scrollHeight - canvas.clientHeight) / 2;
  }
  function show(i) {
    index = (i + photos.length) % photos.length;
    const el = photos[index];
    const href = el.getAttribute('href');
    const caption = el.dataset.caption || '';
    img.src = src(el);
    img.alt = caption || tr('Фото');
    const orig = $('.lb_orig', layer);
    if (orig) {
      orig.href = el.dataset.orig || src(el);
      orig.setAttribute('download', caption || '');
    }
    details.hidden = !href?.startsWith('#/photo/');
    if (!details.hidden) details.href = href;
    $('.lb_caption', layer).textContent = caption;
    $('.lb_count', layer).textContent = multiple ? tr`${index + 1} з ${photos.length}` : tr('Фото');
    setZoom(false);
    thumbs.forEach((b, n) => b.setAttribute('aria-current', String(n === index)));
    const thumb = thumbs[index];
    if (thumb) thumb.parentElement.scrollLeft = thumb.offsetLeft - (thumb.parentElement.clientWidth - thumb.offsetWidth) / 2;
  }
  function close(navigating = false) {
    if (!layer.open) return;
    window.removeEventListener('popstate', leave);
    window.removeEventListener('hashchange', leave);
    document.body.classList.remove('lb_open');
    layer.close();
    layer.remove();
    if (!navigating && history.state?.lightbox) history.back();
  }
  const leave = () => close(true);
  const toggle = () => setZoom(!canvas.classList.contains('zoomed'));
  zoom.onclick = toggle;
  img.onclick = (e) => {
    // object-fit: contain залишає порожні поля навколо зображення.
    if (!canvas.classList.contains('zoomed') && img.naturalWidth) {
      const scale = Math.min(img.clientWidth / img.naturalWidth, img.clientHeight / img.naturalHeight);
      if (Math.abs(e.offsetX - img.clientWidth / 2) > img.naturalWidth * scale / 2 ||
          Math.abs(e.offsetY - img.clientHeight / 2) > img.naturalHeight * scale / 2) {
        close();
        return;
      }
    }
    toggle();
  };
  canvas.onclick = (e) => { if (e.target === canvas) close(); };
  $('.lb_x', layer).onclick = () => close();
  details.onclick = (e) => {
    if (e.ctrlKey || e.metaKey || e.shiftKey) return;
    e.preventDefault();
    leave();
    location.replace(details.href);
  };
  if (multiple) {
    $('.lb_prev', layer).onclick = () => show(index - 1);
    $('.lb_next', layer).onclick = () => show(index + 1);
    thumbs.forEach((button, i) => { button.onclick = () => show(i); });
    swipePhotos(canvas, (delta) => { if (!canvas.classList.contains('zoomed')) show(index + delta); });
  }
  layer.onkeydown = (e) => {
    if (e.key === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      close();
    } else if (multiple && ['ArrowLeft', 'ArrowRight'].includes(e.key)) {
      e.preventDefault();
      e.stopPropagation();
      show(index + (e.key === 'ArrowLeft' ? -1 : 1));
    }
  };
  layer.oncancel = (e) => { e.preventDefault(); close(); };
  history.pushState({ lightbox: true }, '', location.href);
  window.addEventListener('popstate', leave);
  window.addEventListener('hashchange', leave);
  document.body.appendChild(layer);
  document.body.classList.add('lb_open');
  layer.showModal();
  show(index);
});
