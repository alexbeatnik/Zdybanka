import { get, patch, del, upload } from '../api.js';
import { html, raw, $, formHandler, action, busy, setTitle, tabs, pageHead, avatarUrl, toast, confirmBox, fileButton, uploadHandler, dropZone } from '../ui.js';
import { icon } from '../icons.js';
import { me, setMe } from '../state.js';
import { prepareImage } from '../media.js';
import { reload } from '../router.js';
import { tr } from '../i18n.js';

const field = (label, input) => html`<label class="form_row"><span class="form_label">${label}</span><span class="form_input">${input}</span></label>`;
// attrs — наші ж атрибути (type="date", maxlength="50"): вставляються як є, інакше html() екранував би лапки,
// і браузер не бачив би ні календаря, ні межі довжини
const text = (name, value, attrs = '') => html`<input name="${name}" value="${value || ''}" ${raw(attrs)}>`;
const area = (name, value, rows = 3) => html`<textarea name="${name}" rows="${rows}">${value || ''}</textarea>`;

export async function editPage(ctx) {
  setTitle(tr('Редагування профілю'));
  const tab = ctx.query.tab || 'main';
  const u = await get(`/users/${me().id}`);

  let body;
  if (tab === 'main') {
    body = html`
      ${field(tr('Ім’я'), text('first_name', u.first_name, 'maxlength="50" required'))}
      ${field(tr('Прізвище'), text('last_name', u.last_name, 'maxlength="50"'))}
      ${field(tr('Стать'), html`<select name="sex">
        <option value="0" ${u.sex === 0 ? 'selected' : ''}>не вказано</option>
        <option value="1" ${u.sex === 1 ? 'selected' : ''}>жіноча</option>
        <option value="2" ${u.sex === 2 ? 'selected' : ''}>чоловіча</option></select>`)}
      ${field(tr('День народження (необов’язково)'), text('birthday', u.birthday, 'type="date"'))}
      ${field(tr('Рідне місто'), text('hometown', u.hometown, 'maxlength="100"'))}`;
  } else if (tab === 'contacts') {
    body = html`
      ${field(tr('Місто'), text('city', u.city, 'maxlength="100"'))}
      ${field(tr('Телефон'), text('phone', u.phone, 'type="tel" maxlength="50"'))}
      ${field(tr('Особистий сайт'), text('site', u.site, 'maxlength="200"'))}`;
  } else if (tab === 'interests') {
    body = html`
      ${field(tr('Діяльність'), area('activities', u.activities))}
      ${field(tr('Інтереси'), area('interests', u.interests))}
      ${field(tr('Улюблена музика'), area('music', u.music))}
      ${field(tr('Улюблені фільми'), area('movies', u.movies))}
      ${field(tr('Улюблені книги'), area('books', u.books))}
      ${field(tr('Улюблені ігри'), area('games', u.games))}
      ${field(tr('Улюблені цитати'), area('quotes', u.quotes))}
      ${field(tr('Про себе'), area('about', u.about, 5))}`;
  } else if (tab === 'education') {
    body = html`
      ${field(tr('Школа'), text('school', u.school, 'maxlength="200"'))}
      ${field(tr('Університет'), text('university', u.university, 'maxlength="200"'))}
      ${field(tr('Місце роботи'), text('job', u.job, 'maxlength="200"'))}`;
  }

  ctx.render(html`
    <div class="page_block">
      ${pageHead(tr('Профіль'), html`<a href="#/u/${u.id}" class="btn btn_small btn_gray">${icon('eye', 16)}Переглянути</a>`)}
      ${tabs([
        { key: 'main', text: tr('Основне'), href: '#/edit' },
        { key: 'contacts', text: tr('Контакти'), href: '#/edit?tab=contacts' },
        { key: 'interests', text: tr('Інтереси'), href: '#/edit?tab=interests' },
        { key: 'education', text: tr('Освіта й робота'), href: '#/edit?tab=education' },
        { key: 'photo', text: tr('Фото'), href: '#/edit?tab=photo' },
      ], tab)}
      ${tab === 'photo'
        ? html`
          <div class="edit_photo"${dropZone(tr('Відпустіть, щоб зробити фото профілю'), { upload: 'avatar', accept: 'image/*' })}>
            <img class="edit_photo_img" src="${avatarUrl(u)}" alt="">
            <div class="edit_photo_side">
              <p>JPG, PNG, GIF або WebP — виберіть файл або перетягніть його сюди. Фото стане обличчям вашого профілю й з’явиться в альбомі «Фото профілю».</p>
              <div class="edit_photo_btns">
                ${fileButton(html`${icon('upload', 18)}Завантажити фото`, 'avatar', { accept: 'image/*' })}
                ${u.avatar ? html`<a role="button" tabindex="0" class="btn btn_gray" data-act="avatar-delete">Прибрати</a>` : ''}
              </div>
            </div>
          </div>`
        : html`
          <form class="edit_form" data-form="profile-edit">
            ${body}
            <div class="form_row"><div class="form_label"></div><div class="form_input"><button class="btn">Зберегти</button></div></div>
          </form>`}
    </div>`);
}

formHandler('profile-edit', async (f) => {
  const data = {};
  for (const el of f.elements) if (el.name) data[el.name] = el.value;
  if ('sex' in data) data.sex = Number(data.sex);
  await busy($('button', f), async () => {
    const r = await patch('/me', data);
    setMe(r.user);
    toast(tr('Зміни збережено'));
  });
});

uploadHandler('avatar', async ([file]) => {
  {
    const img = await prepareImage(file, 2048);
    const fd = new FormData();
    fd.append('width', img.width || 0);
    fd.append('height', img.height || 0);
    fd.append('photo', img.blob, img.name);
    const r = await upload('/me/avatar', fd);
    setMe(r.user);
    toast(tr('Фото профілю оновлено'));
    reload();
  }
});

action('avatar-delete', async () => {
  if (!(await confirmBox(tr('Прибрати фото профілю? Саме фото залишиться в альбомі.'), { ok: tr('Прибрати') }))) return;
  const r = await del('/me/avatar');
  setMe(r.user);
  reload();
});
