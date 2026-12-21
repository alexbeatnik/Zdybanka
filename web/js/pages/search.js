import { get } from '../api.js';
import { html, $, emptyState, formHandler, setTitle, pageHead, tabs, fdate, busy, showError } from '../ui.js';
import { icon } from '../icons.js';
import { personRow, personActions } from './friends.js';
import { registerList, audioRow, markRows } from '../player.js';
import { videoCard } from './videos.js';
import { go } from '../router.js';
import { tr } from '../i18n.js';

const sections = [
  ['posts', tr('Дописи'), 'edit'], ['messages', tr('Розмови'), 'chat'], ['news', tr('Новини'), 'newspaper'],
];
function searchUrl(q, key) {
  if (key === 'audio' || key === 'video') return `#/${key === 'audio' ? 'audio' : 'videos'}?tab=all&q=${encodeURIComponent(q)}`;
  const params = new URLSearchParams({ q });
  if (key === 'people') params.set('people', '1');
  else if (key && key !== 'all') params.set('section', key);
  return '#/search?' + params;
}
const categories = [['all', tr('Усе')], ['people', tr('Люди')], ...sections, ['audio', tr('Музика')], ['video', tr('Відео')]];

function highlight(text, query) {
  const start = text.toLowerCase().indexOf(query.toLowerCase());
  if (start < 0) return text;
  return html`${text.slice(0, start)}<mark>${text.slice(start, start + query.length)}</mark>${text.slice(start + query.length)}`;
}

function hits(items, q) {
  return html`${items.map((r) => html`
    <a class="search_hit" href="${r.peer_id ? `#/chat/${r.peer_id}?message=${r.id}` : `#/post/${r.id}`}">
      <b>${r.name}</b> · ${fdate(r.created_at)}<span>${highlight(r.text, q)}</span>
    </a>`)}`;
}

function tracks(title, items, disk = false) {
  if (!items.length) return '';
  const key = registerList(items);
  return html`<section class="search_group"><h3>${icon('music', 19)}${title}</h3>
    ${items.map((a, idx) => audioRow(a, { pl: key, idx, disk, diskAdd: disk }))}</section>`;
}

const peopleCards = (items) => html`${items.map((u) => personRow(u, personActions(u)))}`;

export async function searchPage(ctx) {
  const q = (ctx.query.q || '').trim().slice(0, 100);
  const key = ctx.query.people ? 'people' : sections.some(([k]) => k === ctx.query.section) ? ctx.query.section : 'all';
  const combined = key === 'all' && !!q;
  const textOnly = key !== 'all' && key !== 'people';
  const limit = combined ? 4 : 24;
  const params = { q, limit: 6 };
  setTitle(q ? tr`Пошук · ${q}` : tr('Пошук'));
  const [data, content, audio, video, disk] = await Promise.all([
    textOnly ? null : get('/users', { q, limit }),
    q && key !== 'people' ? get('/search/content', { q, limit, section: textOnly ? key : '' }) : null,
    combined ? get('/audio/search', params) : null,
    combined ? get('/videos', params) : null,
    combined ? get('/library/tracks', params).catch(() => null) : null,
  ]);
  if (!ctx.alive()) return;
  const more = (kind) => html`<button class="show_more" type="button" data-kind="${kind}">Показати ще</button>`;
  const allLink = (kind) => html`<a href="${searchUrl(q, kind)}">Усі ${icon('chevron-right', 16)}</a>`;
  const found = data?.count || sections.some(([k]) => content?.[k].length)
    || audio?.items.length || video?.items.length || disk?.items.length;
  ctx.render(html`
    <div class="people_page search_page">
      <div class="page_block people_head">
        ${pageHead(tr('Пошук'))}
        <form class="search_form" data-form="people-search" data-section="${key}">
          <div class="search_box">${icon('search', 19)}<input type="search" name="q" maxlength="100" value="${q}"
            placeholder="${key === 'people' ? tr('Ім’я, логін або місто') : textOnly ? tr('Введіть текст') : tr('Люди, дописи, чати…')}" aria-label="Пошук людей і матеріалів"></div>
          <button type="submit" class="btn" aria-label="Знайти">${icon('search', 19)}<span>Знайти</span></button>
        </form>
        ${tabs(categories.map(([id, text]) => ({ key: id, text, href: searchUrl(q, id) })), key)}
      </div>
      ${data?.items.length ? html`<section class="search_people">
        <h3>${icon('users', 19)}Люди <span class="head_cnt">${data.count}</span>${combined && data.count > limit ? allLink('people') : ''}</h3>
        <div class="person_list">${peopleCards(data.items)}</div>
        ${!combined && data.count > limit ? more('people') : ''}
      </section>` : ''}
      ${sections.map(([id, title, glyph]) => content?.[id].length ? html`
        <section class="search_group">
          <h3>${icon(glyph, 19)}${title}${combined && content.more?.[id] ? allLink(id) : ''}</h3>
          <div class="search_hits">${hits(content[id], q)}</div>
          ${!combined && content.more?.[id] ? more(id) : ''}
        </section>` : '')}
      ${tracks(tr('Музика'), audio?.items || [])}
      ${tracks(tr('Музика з диска'), disk?.items || [], true)}
      ${video?.items.length ? html`<section class="search_group"><h3>${icon('video', 19)}Відео</h3>
        <div class="video_grid">${video.items.map((v) => videoCard(v, true))}</div></section>` : ''}
      ${found ? '' : emptyState('search', q ? tr('Нічого не знайдено') : tr('Що шукаємо?'), {
        text: q ? tr('Перевірте написання або спробуйте коротшу фразу.')
          : key === 'messages' ? tr('Згадайте кілька слів із повідомлення, щоб знайти розмову.')
            : key === 'news' ? tr('Знайдіть новину за словом із заголовка або тексту.')
              : key === 'posts' ? tr('Знайдіть допис за словом або частиною фрази.') : tr('Введіть ім’я, логін або місто.'),
        actions: html`<button type="button" class="btn" data-edit-search>${icon('edit', 16)}${q ? tr('Змінити запит') : tr('Ввести запит')}</button>
          ${q ? html`<a class="btn btn_gray" href="${searchUrl('', key)}">Очистити пошук</a>` : ''}`,
      })}
    </div>`);
  markRows(ctx.el);
  const input = $('input[name=q]', ctx.el);
  $('[data-edit-search]', ctx.el)?.addEventListener('click', () => {
    input.focus();
    input.select();
  });
  const links = ctx.el.querySelectorAll('.people_head .tab');
  input.oninput = () => {
    links.forEach((link, i) => { link.href = searchUrl(input.value.trim(), categories[i][0]); });
  };
  if (!q && !matchMedia('(pointer: coarse)').matches) input.focus();
  const next = $('.show_more[data-kind]', ctx.el);
  if (next) next.onclick = () => busy(next, async () => {
    const list = next.previousElementSibling;
    const offset = list.children.length;
    const people = key === 'people' || key === 'all';
    const result = people ? await get('/users', { q, limit, offset })
      : await get('/search/content', { q, limit, offset, section: key });
    if (!ctx.alive()) return;
    list.insertAdjacentHTML('beforeend', String(people ? peopleCards(result.items) : hits(result[key], q)));
    next.hidden = people ? list.children.length >= result.count : !result.more[key];
  }).catch(showError);
}

formHandler('people-search', (f) => go(searchUrl(f.q.value.trim(), f.dataset.section).slice(1)));
