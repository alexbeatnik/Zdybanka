import { get } from '../api.js';
import { $, debounce, toNode, html, pl, showError } from '../ui.js';
import { audioRow, listOf, markRows, registerList, setListRest, updateProgress } from '../player.js';
import { me } from '../state.js';
import { tr } from '../i18n.js';

const batch = 40;
// з сервера — спершу FIRST_PAGE треків, а далі сторінками по pageSize, коли людина догортає до кінця завантаженого:
// на телефоні 1500 пісень одним запитом помітно пригальмовували перехід на «Музику»
export const FIRST_PAGE = 100;
const pageSize = 200;
const collections = new WeakMap();

// Відтворення всього списку та збереження на комп’ютер потребують іще не показаних сторінок.
export async function completeList(key) {
  const tracks = listOf(key);
  const source = collections.get(tracks);
  while (source?.hasMore()) await source.next();
  return listOf(key);
}

// Для швидкого запуску альбому, плейлиста або виконавця без переходу на його сторінку.
export async function collectionTracks(params, alive) {
  const source = collection(alive, [], Infinity, '/audio/library', params);
  while (source.hasMore()) await source.next();
  return source.items;
}

function collection(alive, items, count, path, params) {
  let offset = items.length;
  let pending;
  const seen = new Set(items.map((a) => a.id));
  const hasMore = () => alive() && offset < count;
  async function load() {
    const page = await get(path, { ...params, offset, limit: pageSize });
    if (!alive()) return;
    offset += page.items.length;
    count = page.items.length ? (page.matched ?? page.count) : offset;
    // Нові треки на початку списку можуть зсунути межу між сторінками.
    for (const track of page.items) {
      if (seen.has(track.id)) continue;
      items.push(track);
      seen.add(track.id);
    }
  }
  return {
    items, hasMore,
    next() {
      if (!pending) pending = load().finally(() => { pending = null; });
      return pending;
    },
  };
}

export function mountTrackList(ctx, key, { own, editable = false, count, userId, q, library }) {
  const root = $('.audio_list_big', ctx.el);
  if (!root) return;
  const tracks = listOf(key);
  const path = library ? '/audio/library' : userId ? '/audio' : '/audio/search';
  const base = library || (userId ? { user_id: userId } : { q });
  const catalog = collection(ctx.alive, tracks, count, path, base);
  collections.set(tracks, catalog);
  if (catalog.hasMore()) setListRest(tracks, () => completeList(key));
  const filter = $('.audio_filter', ctx.el);
  const status = $('.audio_results', ctx.el);
  const more = toNode(html`<button type="button" class="show_more">Показати ще</button>`);
  root.after(more);
  const rows = new Map();
  const results = [];
  const resultKey = filter && catalog.hasMore() ? registerList(results, ctx) : null;
  let source = catalog;
  let matches = null;
  let shown = 0;
  let revision = 0;
  const observer = 'IntersectionObserver' in window ? new IntersectionObserver((entries) => {
    if (entries.at(-1).isIntersecting && !more.hidden && !more.matches(':focus')) append();
  }, { rootMargin: '450px' }) : null;
  ctx.onLeave(() => observer?.disconnect());

  async function append() {
    if (!ctx.alive() || more.disabled) return;
    const version = revision;
    const focused = more.matches(':focus');
    observer?.unobserve(more);
    if (!matches && shown >= source.items.length && source.hasMore()) {
      more.disabled = true;
      more.textContent = tr('Завантажуємо…');
      try {
        await source.next();
      } catch (error) {
        if (ctx.alive() && version === revision) {
          more.disabled = false;
          more.textContent = tr('Спробувати ще раз');
          showError(error);
        }
        return;
      }
      if (!ctx.alive() || version !== revision) return;
      more.disabled = false;
      more.textContent = tr('Показати ще');
    }
    const fragment = document.createDocumentFragment();
    const length = matches ? matches.length : source.items.length;
    const end = Math.min(length, shown + batch);
    const playlist = source === catalog ? key : resultKey;
    for (; shown < end; shown++) {
      const i = matches ? matches[shown] : shown;
      const a = source.items[i];
      if (!rows.has(i)) rows.set(i, toNode(audioRow(a, {
        pl: playlist, idx: i, own, library: true, editable: editable && (a.owner_id === me().id || me().is_admin) && !a.remote,
      })));
      fragment.append(rows.get(i));
    }
    const first = fragment.querySelector('.ar_play[tabindex]');
    markRows(fragment, false);
    const playing = fragment.querySelector('.playing');
    root.append(fragment);
    if (playing) updateProgress();
    more.hidden = shown >= length && !source.hasMore();
    if (!more.hidden) observer?.observe(more);
    if (focused && (more.matches(':focus') || document.activeElement === document.body)) first?.focus({ preventScroll: true });
  }

  more.onclick = append;
  append();
  if (!filter) return;

  const search = debounce(async (version) => {
    if (!ctx.alive() || version !== revision) return;
    const query = filter.value.trim().toLowerCase();
    let total = 0;
    if (source !== catalog) rows.clear();
    source = catalog;
    matches = null;
    if (query && catalog.hasMore()) {
      status.textContent = tr('Шукаємо…');
      root.replaceChildren();
      try {
        const params = { ...base, q: query };
        const page = await get(path, { ...params, limit: pageSize });
        if (!ctx.alive() || version !== revision) return;
        results.splice(0, results.length, ...page.items);
        total = page.matched ?? results.length;
        source = collection(() => ctx.alive() && version === revision, results, total, path, params);
        rows.clear();
      } catch {
        if (ctx.alive() && version === revision) {
          status.textContent = tr('Не вдалося виконати пошук');
          more.hidden = false;
          more.textContent = tr('Спробувати ще раз');
          more.onclick = () => filter.oninput();
        }
        return;
      }
    } else if (query) {
      // У локальному пошуку зберігаємо початкові індекси черги.
      matches = [];
      tracks.forEach(({ title, artist, album = '' }, i) => {
        if (`${artist} ${title} ${album}`.toLowerCase().includes(query)) matches.push(i);
      });
      total = matches.length;
    }
    status.textContent = !query ? '' : total ? pl(total, 'трек', 'треки', 'треків') : tr('Нічого не знайдено');
    root.replaceChildren();
    shown = 0;
    append();
  }, 150);
  filter.oninput = () => {
    observer?.disconnect();
    more.hidden = true;
    more.disabled = false;
    more.textContent = tr('Показати ще');
    more.onclick = append;
    search(++revision);
  };
}
