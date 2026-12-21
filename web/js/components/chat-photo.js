import { $, html } from '../ui.js';
import { icon } from '../icons.js';
import { chatModal } from './chat-tools.js';
import { tr } from '../i18n.js';

// Координати центра кадру відносні. Повторне кадрування завжди починається з першого фото.
export function editPhoto(attachment, apply) {
  const original = attachment.original || { blob: attachment.blob, name: attachment.name };
  const url = URL.createObjectURL(original.blob);
  const img = new Image();
  const box = chatModal({
    title: tr('Кадрування фото'), width: 560, autofocus: false,
    body: html`<div class="crop_stage"><canvas tabindex="0" aria-label="Перемістіть фото пальцем, мишею або стрілками"></canvas></div>
      <div class="crop_controls">${icon('zoom', 20)}
        <input type="range" aria-label="Масштаб фото" min="100" max="400" step="1">
        <output></output>
        <button type="button" class="icon_btn" title="Скинути масштаб" aria-label="Скинути масштаб">${icon('refresh', 18)}</button>
      </div><p class="crop_note">Збільште фото й перетягніть його, щоб вибрати кадр.</p>`,
    buttons: [{ text: tr('Скасувати') }, { text: tr('Застосувати'), primary: true, disabled: true, onClick: save }],
    onClose: () => URL.revokeObjectURL(url),
  });
  const canvas = $('canvas', box.body);
  const range = $('input', box.body);
  const label = $('output', box.body);
  const ctx = canvas.getContext('2d');
  let { scale = 1, x = .5, y = .5 } = attachment.crop || {};
  const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
  function draw() {
    const half = .5 / scale;
    x = clamp(x, half, 1 - half);
    y = clamp(y, half, 1 - half);
    range.value = Math.round(scale * 100);
    label.value = range.value + '%';
    if (!img.naturalWidth) return;
    const w = img.naturalWidth, h = img.naturalHeight;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, (x - half) * w, (y - half) * h, w / scale, h / scale, 0, 0, canvas.width, canvas.height);
  }
  img.onload = () => {
    const ratio = Math.min(1, 2048 / Math.max(img.naturalWidth, img.naturalHeight));
    canvas.width = Math.max(1, Math.round(img.naturalWidth * ratio));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * ratio));
    draw();
    box.buttons[1].disabled = false;
  };
  img.onerror = () => { box.body.textContent = tr('Це фото неможливо відкрити для кадрування.'); };
  draw();
  img.src = url;
  range.oninput = () => { scale = Number(range.value) / 100; draw(); };
  $('button', box.body).onclick = () => { scale = 1; draw(); };
  const points = new Map();
  function gesture() {
    const [a, b = a] = points.values();
    return { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2, size: Math.hypot(a.x - b.x, a.y - b.y) };
  }
  canvas.onpointerdown = (e) => {
    if (e.button !== 0) return;
    canvas.setPointerCapture(e.pointerId);
    points.set(e.pointerId, e);
  };
  canvas.onlostpointercapture = (e) => points.delete(e.pointerId);
  canvas.onpointermove = (e) => {
    if (!points.has(e.pointerId)) return;
    const prev = gesture();
    points.set(e.pointerId, e);
    const next = gesture();
    const rect = canvas.getBoundingClientRect();
    const old = scale;
    if (prev.size > 0) scale = clamp(scale * next.size / prev.size, 1, 4);
    x += ((prev.x - rect.left) / rect.width - .5) / old - ((next.x - rect.left) / rect.width - .5) / scale;
    y += ((prev.y - rect.top) / rect.height - .5) / old - ((next.y - rect.top) / rect.height - .5) / scale;
    draw();
  };
  canvas.onkeydown = (e) => {
    const step = .06 / scale;
    if (e.key === 'ArrowLeft') x += step;
    else if (e.key === 'ArrowRight') x -= step;
    else if (e.key === 'ArrowUp') y += step;
    else if (e.key === 'ArrowDown') y -= step;
    else return;
    e.preventDefault();
    draw();
  };
  async function save() {
    if (scale === 1) return apply(original);
    const crop = { x, y, scale };
    const blob = await new Promise((resolve) => canvas.toBlob(resolve, 'image/webp', .92));
    if (!blob) throw Error(tr('Не вдалося підготувати фото'));
    if (box.el.isConnected) apply({ blob, name: blob.type === 'image/webp' ? 'photo.webp' : 'photo.png', original, crop });
  }
}
