import { $, html, action, fileButton, modal, toast, uploadHandler } from '../ui.js';
import { icon } from '../icons.js';
import { tr } from '../i18n.js';

// У коді лише адреса. Людину або пристрій вибирають після підключення.
export function qrButtons(addresses) {
  return html`<div class="near_manual">
    ${addresses.map((addr) => html`<button class="btn btn_gray btn_small" data-act="near-qr" data-address="${addr}">${icon('qr', 18)}Мій QR${addresses.length > 1 ? ' · ' + addr : ''}</button>`)}
    ${fileButton(html`${icon('camera', 18)}Зчитати QR з фото`, 'near-scan', { accept: 'image/*', cls: 'btn btn_gray btn_small' })}
  </div>`;
}

action('near-qr', async (el) => {
  const { qrcode } = await import('../vendor/qrcode.js');
  if (!el.isConnected) return;
  const address = el.dataset.address;
  const qr = qrcode(0, 'M');
  qr.addData('zdybanka:' + address);
  qr.make();
  const dialog = modal({ title: tr('Підключення в одній мережі'), body: html`
    <canvas class="near_qr" aria-label="QR-код для ${address}"></canvas>
    <p><b>${address}</b></p>
    <p>На іншому пристрої відкрийте «Поруч» і зчитайте цей код із фото. Підключіться, виберіть «Познайомитися» або «Це я» та звірте цифри на обох пристроях.</p>` });
  const canvas = $('canvas', dialog.body);
  const n = qr.getModuleCount();
  canvas.width = canvas.height = (n + 8) * 9;
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = 'white';
  ctx.fillRect(0, 0, canvas.width, canvas.height);
  ctx.fillStyle = '#002f31';
  for (let y = 0; y < n; y++) for (let x = 0; x < n; x++) {
    if (qr.isDark(y, x)) ctx.fillRect((x + 4) * 9, (y + 4) * 9, 9, 9);
  }
});

uploadHandler('near-scan', async ([file], el) => {
  const input = $('.near_form input', el.closest('.near_page'));
  await import('../vendor/jsQR.js');
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, 1600 / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const qr = window.jsQR(pixels.data, pixels.width, pixels.height);
  const match = /^zdybanka:((?:\d{1,3}\.){3}\d{1,3}):(\d{1,5})$/.exec(qr?.data);
  if (!match || match[1].split('.').some((n) => Number(n) > 255) || !Number(match[2]) || Number(match[2]) > 65535) {
    return toast(tr('Не вдалося прочитати адресу Здибанки. Спробуйте інше фото.'));
  }
  if (!input.isConnected) return;
  input.value = match[1] + ':' + match[2];
  input.focus();
  toast(tr('Перевірте адресу й натисніть «Підключитися»'));
});
