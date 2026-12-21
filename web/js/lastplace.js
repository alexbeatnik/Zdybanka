// Розділи «Відео» й «Музика» пам’ятають, де людина була на «Диску»: пішла в стрічку чи на іншу вкладку, а повернулася —
// і вона в тій самій папці, а не на початку. Відео, що грає у вікні в кутку, і так повертає до себе (videodock.js).
// Пункт меню розділу (і обкладинка в плеєрі для музики), у якому людина зараз, веде на його початок — як завжди.
import { on, getServer } from './api.js';
import { me } from './state.js';

// localStorage: { video: { onDisk, disk }, audio: { … } } — окремо для кожної людини й сервера: папки в кожного свої
const key = () => `zd_last_place|${getServer()}|${me()?.id || 0}`;
try {
  localStorage.removeItem('zd_last_place'); // давній спільний ключ
} catch {}
const HOME = { video: '#/videos', audio: '#/audio' };
const DISK = { video: '#/videos?tab=disk', audio: '#/audio?tab=disk' };
const MENU = { video: 'videos', audio: 'audio' };

function read() {
  try {
    return JSON.parse(localStorage.getItem(key())) || {};
  } catch {
    return {};
  }
}

function save(kind, patch) {
  const all = read();
  all[kind] = { ...all[kind], ...patch };
  try {
    localStorage.setItem(key(), JSON.stringify(all));
  } catch {}
}

const diskHref = (kind, { view, f, path }) => `${DISK[kind]}${view ? `&view=${encodeURIComponent(view)}` : ''}${f ? `&f=${encodeURIComponent(f)}` : ''}${path ? `&path=${encodeURIComponent(path)}` : ''}`;

/** Вкладка «Диск»: папка, де людина була там востаннє, або початок «Диска». */
export const diskTabHref = (kind) => read()[kind]?.disk || DISK[kind];

/** Пункт меню розділу: були на «Диску» — туди ж; інакше — початок розділу. */
export function sectionHref(kind) {
  const p = read()[kind];
  return (p?.onDisk && p.disk) || HOME[kind];
}

/** Папки, яку пам’ятаємо, вже немає (прибрали, перейменували) — далі з початку «Диска». */
export const forgetDiskPlace = (kind) => save(kind, { onDisk: false, disk: '' });

const sectionOf = (path) => (path === '/videos' || path === '/disk/video' ? 'video' : path === '/audio' ? 'audio' : '');
/** Куди веде «Відео» чи «Музика»: з іншого розділу — туди, де були; з цього ж — на початок. */
const menuHref = (kind, here) => (kind === here ? HOME[kind] : sectionHref(kind));

// обкладинка в плеєрі («Музика») веде так само, як пункт меню
document.addEventListener('click', (e) => {
  const a = e.target.closest?.('a.pl_cover');
  if (a && !document.body.classList.contains('in_session')) a.setAttribute('href', menuHref('audio', sectionOf(location.hash.slice(1).split('?')[0])));
}, true);

on('route', ({ path, query }) => {
  const here = sectionOf(path);
  if (path === '/disk/video' && query.f) {
    // сторінка відео — пам’ятаємо папку, у якій воно лежить
    save('video', { onDisk: true, disk: diskHref('video', { f: query.f, path: (query.path || '').split('/').slice(0, -1).join('/') }) });
  } else if (here && query.tab === 'disk') {
    save(here, { onDisk: true, disk: diskHref(here, query) });
  } else if (here && (!query.id || Number(query.id) === me()?.id)) {
    save(here, { onDisk: false }); // «Мої» чи «Уся мережа»; чужі відео й музика нічого не міняють
  }
  for (const kind of ['video', 'audio']) {
    const href = menuHref(kind, here);
    for (const a of document.querySelectorAll(`a[data-menu="${MENU[kind]}"]`)) a.setAttribute('href', href);
  }
});
