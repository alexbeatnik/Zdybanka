// Збереження відео й музики на комп’ютер, як кеш у Telegram. Працює лише в застосунку для комп’ютера.
//
// Людина вибирає, що зберегти й у якій якості. Сервер готує копію (стискає відео до 360p/480p…,
// музику — до потрібного бітрейту; див. server/src/offline.js), застосунок завантажує її у свою теку,
// а далі плеєр і сторінки відео беруть збережене звідти — навіть коли сервер недоступний.
// Скільки місця віддати під збережене і що видаляти першим, налаштовується на сторінці «Збережене».
//
// Ключі збереженого: v<id> — відео з розділу «Відео», a<id> — пісня з розділу «Музика»,
// l<папка>:<шлях> — трек з диска (так само, як id треку), dv<папка>:<шлях> — відео з диска.
// У застосунку ключ ще й з адресою сервера (<сервер>|<ключ>): «відео 5» різних серверів — різні відео.
// На сторінках сервера видно збережене саме з нього, а в «Збереженому» — усе.
import { post, media, emit, getServer } from './api.js';
import { html, $$, action, modal, confirmBox, popover, toast, fsize, fdur, pl } from './ui.js';
import { icon } from './icons.js';
import { desktop } from './desktop.js';
import { tr } from './i18n.js';

export const offlineOn = !!desktop;

const QUEUE = 'zd_offline_queue';
const PARALLEL = 2;
const saved = new Map(); // ключ → запис зі списку збереженого (лише з поточного сервера)
let all = []; // усе збережене, з усіх серверів
const jobs = new Map(); // ключ → { key, src, quality, meta, phase: queued | preparing | downloading | failed, … }
let otherJobs = []; // незавершене для інших серверів — чекає, поки застосунок знову до них підключиться
let settings = { limit_gb: 10, video_quality: '480', audio_quality: '192', max_age_days: 0 };
let usage = 0;
let running = 0;
let online = false;
let started = false;

/* ---------- Ключі й адреси ---------- */

const SEP = '|';
const scope = () => getServer();
/** Ключ у сховищі застосунку: <сервер>|<ключ>. */
const storeKey = (key) => `${scope()}${SEP}${key}`;
function splitKey(k) {
  const i = k.indexOf(SEP);
  return i < 0 ? ['', k] : [k.slice(0, i), k.slice(i + 1)];
}

export const videoKey = (id) => `v${id}`;
export const diskVideoKey = (fid, p) => `dv${fid}:${p}`;
/** Пісні з розділу «Музика» мають числовий id, треки з диска — рядок l<папка>:<шлях>. */
export const trackKey = (t) => (typeof t.id === 'string' ? t.id : `a${t.id}`);
/** id треку для плеєра (щоб збережена пісня підсвічувалась і в інших списках). */
export const trackId = (key) => (/^a\d+$/.test(key) ? Number(key.slice(1)) : key);

/** Що просити в сервера для цього ключа. */
export function sourceOf(key) {
  let m = /^([va])(\d+)$/.exec(key);
  if (m) return m[1] === 'v' ? { video: Number(m[2]) } : { audio: Number(m[2]) };
  m = /^(?:l|dv)(\d+):([\s\S]+)$/.exec(key);
  return m ? { folder: Number(m[1]), path: m[2] } : null;
}

/** Сторінка оригіналу на сервері. */
export function sourceHref(key) {
  const s = sourceOf(key);
  if (!s) return '';
  if (s.video) return `#/video/${s.video}`;
  if (key.startsWith('dv')) return `#/disk/video?f=${s.folder}&path=${encodeURIComponent(s.path)}`;
  return '';
}

const fileUrl = (name) => `${location.origin}/offline/${name}`;
export const localUrl = (it) => fileUrl(it.file);
export const localThumb = (it) => (it.thumb ? fileUrl(it.thumb) : '');

export const savedItem = (key) => saved.get(key) || null;
/**
 * Збережене для відео чи пісні з розділу — лише якщо це саме вони. Видалили відео 5, і сервер може віддати
 * номер 5 новому: тоді збережене лишилося від старого. at — коли створено на сервері (created_at, секунди):
 * його записуємо, зберігаючи, а в давніше збереженого порівнюємо, коли збережено.
 */
export function savedFor(key, at) {
  const it = saved.get(key);
  if (!it || !at) return it || null;
  if (/^[va]\d+$/.test(key)) {
    if (it.source?.at) return it.source.at === at ? it : null;
    return it.saved_at >= at * 1000 - 60_000 ? it : null; // хвилина — на розбіжність годинників сервера й комп’ютера
  }
  // файл з диска (dv… — відео, l… — пісня): at — версія «<папку підключено>:<файл змінено>:<розмір>» (ver у списку
  // папки). Номер папки після її видалення може дістатися іншій — тоді й шлях той самий, а файл інший
  if (/^(dv|l)\d+:/.test(key) && typeof at === 'string') {
    if (it.source?.at) return it.source.at === at ? it : null;
    // збережене до цієї перевірки: годиться, лише якщо збережене вже після того, як папку підключили й файл змінили
    const [made, mtime] = at.split(':').map(Number);
    return it.saved_at >= Math.max(made || 0, mtime || 0) * 1000 - 60_000 ? it : null;
  }
  return it;
}

/** Чим звіряти збережене для пісні: для пісні з розділу — коли створено, для пісні з диска — версія файлу. */
const atOf = (t) => (typeof t.id === 'string' ? t.ver : t.created_at);
/** Запис за ключем сховища (id) — з будь-якого сервера. */
export const savedById = (id) => all.find((it) => it.id === id) || null;
/** Усе збережене: { id, key, server, kind, title, … }; fromHere — з поточного сервера. */
export const allSaved = () => all;
export const fromHere = (it) => it.server === scope();
export const jobList = () => [...jobs.values()];
export const getSettings = () => ({ ...settings });
export const getUsage = () => usage;
export const hasSaved = () => all.length > 0;

/** Відкрили збережене — воно видалятиметься останнім. */
export function touch(id) {
  if (savedById(id)) desktop.touch(id);
}

/** Адреса для плеєра: збережена копія, якщо є, інакше — з сервера. */
export function playUrl(t) {
  if (!desktop || !t) return t?.url;
  const it = savedFor(trackKey(t), atOf(t));
  if (!it) return t.url;
  desktop.touch(it.id);
  return localUrl(it);
}

export const qualityName = (kind, q) => (q === 'orig' || !q ? tr('оригінал') : kind === 'video' ? `${q}p` : tr`${q} кбіт/с`);

/* ---------- Стан ---------- */

function apply(l) {
  saved.clear();
  all = l.items.map((it) => {
    const [server, key] = splitKey(it.key);
    return { ...it, id: it.key, key, server };
  });
  for (const it of all) if (fromHere(it)) saved.set(it.key, it);
  settings = l.settings;
  usage = l.usage;
  for (const d of l.downloads) {
    const [server, key] = splitKey(d.key);
    const j = server === scope() && jobs.get(key);
    if (j && j.phase === 'downloading') Object.assign(j, { loaded: d.loaded, total: d.total || j.total });
  }
  paintAll();
  emit('offline', { saved: true });
}

function persist() {
  const here = [...jobs.values()].filter((j) => j.phase !== 'failed').map(({ key, quality, meta }) => ({ server: scope(), key, quality, meta }));
  const keep = [...otherJobs, ...here];
  try {
    if (keep.length) localStorage.setItem(QUEUE, JSON.stringify(keep));
    else localStorage.removeItem(QUEUE);
  } catch {}
}

let paintTimer = 0;
function jobChanged(key) {
  paint(key);
  // сторінку «Збережене» оновлюємо не частіше ніж 4 рази на секунду
  if (!paintTimer) {
    paintTimer = setTimeout(() => {
      paintTimer = 0;
      emit('offline', { jobs: true });
    }, 250);
  }
}

/** Під час запуску застосунку (коли вже відомо, до якого сервера підключаємось): збережене й незавершене з минулого разу. */
export async function initOffline() {
  if (!desktop || started) return;
  started = true;
  apply(await desktop.list());
  desktop.onChange(apply);
  desktop.onProgress(({ key: id, loaded, total }) => {
    const [server, key] = splitKey(id);
    const j = server === scope() && jobs.get(key);
    if (!j) return;
    Object.assign(j, { phase: 'downloading', loaded, total: total || j.total });
    jobChanged(key);
  });
  try {
    for (const j of JSON.parse(localStorage.getItem(QUEUE)) || []) {
      if (!j?.key || !sourceOf(j.key)) continue;
      if (j.server !== scope()) otherJobs.push(j);
      else if (!jobs.has(j.key)) jobs.set(j.key, { ...j, src: sourceOf(j.key), phase: 'queued' });
    }
  } catch {}
}

/** Сервер доступний — продовжити незавершене. */
export function resumeOffline() {
  online = true;
  pump();
}

/* ---------- Черга ---------- */

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function pump() {
  if (!online) return;
  for (const j of jobs.values()) {
    if (running >= PARALLEL) break;
    if (j.phase !== 'queued') continue;
    running++;
    run(j).finally(() => {
      running--;
      pump();
    });
  }
}

async function run(j) {
  j.phase = 'preparing';
  j.progress = 0;
  jobChanged(j.key);
  try {
    let r;
    for (;;) {
      if (jobs.get(j.key) !== j) return; // скасували
      r = await post('/offline/prepare', { ...j.src, quality: j.quality });
      if (r.status !== 'converting') break;
      Object.assign(j, { progress: r.progress || 0, queued: !!r.queued });
      jobChanged(j.key);
      await sleep(1500);
    }
    if (jobs.get(j.key) !== j) return;
    if (r.status === 'failed') throw new Error(r.error || tr('Сервер не зміг підготувати копію'));
    Object.assign(j, { phase: 'downloading', loaded: 0, total: r.size || 0 });
    jobChanged(j.key);
    const meta = { ...j.meta, quality: r.quality || j.quality, duration: j.meta.duration || r.duration || 0, source: j.meta.at ? { ...j.src, at: j.meta.at } : j.src };
    const res = await desktop.download({ key: storeKey(j.key), url: media(r.url), ext: r.ext, meta, thumb_url: j.meta.thumb ? media(j.meta.thumb) : '' });
    if (jobs.get(j.key) !== j) return;
    if (!res.ok) throw new Error(res.error);
    jobs.delete(j.key);
    persist();
    jobChanged(j.key);
  } catch (e) {
    if (jobs.get(j.key) !== j) return;
    Object.assign(j, { phase: 'failed', error: e.status === 0 ? tr('немає зв’язку з сервером') : e.message });
    persist();
    jobChanged(j.key);
  }
}

/** Зберегти: quality — 360 | 480 | 720 | 1080 | 64 | 96 | 128 | 192 | orig. */
export function save(key, quality, meta = {}) {
  if (!desktop) return;
  const src = sourceOf(key);
  if (!src) return;
  const old = jobs.get(key);
  if (old && old.phase !== 'failed') return;
  jobs.set(key, { key, src, quality: String(quality), meta, phase: 'queued' });
  persist();
  jobChanged(key);
  pump();
}

export function cancel(key) {
  const j = jobs.get(key);
  if (!j) return;
  jobs.delete(key);
  if (j.phase === 'downloading') desktop.cancel(storeKey(key));
  persist();
  jobChanged(key);
}

export function retry(key) {
  const j = jobs.get(key);
  if (!j || j.phase !== 'failed') return;
  Object.assign(j, { phase: 'queued', error: '' });
  persist();
  jobChanged(key);
  pump();
}

/** Видалити збережене з поточного сервера за ключем. */
export async function remove(key) {
  await desktop.remove(storeKey(key));
}

/* ---------- Як показати стан ---------- */

export function stateOf(key, at) {
  const j = jobs.get(key);
  if (j) return j.phase === 'failed' ? 'failed' : 'busy';
  return savedFor(key, at) ? 'saved' : '';
}

/** Частка готового (0…1) і текст для завантаження. */
export function jobProgress(j) {
  if (j.phase === 'downloading') return j.total ? j.loaded / j.total : 0;
  if (j.phase === 'preparing') return j.progress || 0;
  return 0;
}

export function jobText(j) {
  if (j.phase === 'queued') return online ? tr('У черзі') : tr('Чекає на зв’язок із сервером');
  if (j.phase === 'preparing') {
    if (j.queued) return tr('Сервер зараз готує інше — чекає в черзі');
    return j.progress ? tr`Сервер стискає: ${Math.round(j.progress * 100)}%` : tr('Сервер готує копію…');
  }
  if (j.phase === 'downloading') return j.total ? tr`Завантажується: ${fsize(j.loaded || 0)} з ${fsize(j.total)}` : tr`Завантажується: ${fsize(j.loaded || 0)}`;
  return tr`Не вдалося: ${j.error}`;
}

export const savedText = (it) => [qualityName(it.kind, it.quality), fsize(it.size), it.duration ? fdur(it.duration) : ''].filter(Boolean).join(' · ');

const ring = (p) => html`<span class="off_ring" style="--p:${Math.round(p * 100)}"></span>`;

function iconInner(key, at) {
  const st = stateOf(key, at);
  if (st === 'saved') return html`${icon('check', 16)}`;
  if (st === 'busy') return ring(jobProgress(jobs.get(key)));
  if (st === 'failed') return html`${icon('info', 16)}`;
  return html`${icon('download', 16)}`;
}

function iconTitle(key, at) {
  const st = stateOf(key, at);
  if (st === 'saved') return tr`Збережено на комп’ютері: ${savedText(saved.get(key))}. Натисніть, щоб видалити`;
  if (st === 'busy') return tr`${jobText(jobs.get(key))}. Натисніть, щоб скасувати`;
  if (st === 'failed') return tr`${jobText(jobs.get(key))}. Натисніть, щоб спробувати ще раз`;
  return tr('Зберегти на комп’ютер');
}

function linkInner(key, at) {
  const st = stateOf(key, at);
  const j = jobs.get(key);
  if (st === 'saved') return html`${icon('check', 18)}<span>Збережено на комп’ютері<small>${savedText(saved.get(key))}</small></span>`;
  if (st === 'busy') return html`${ring(jobProgress(j))}<span>Зберігається…<small>${jobText(j)}</small></span>`;
  if (st === 'failed') return html`${icon('info', 18)}<span>Не вдалося зберегти<small>${j.error}</small></span>`;
  return html`${icon('download', 18)}<span>Зберегти на комп’ютер</span>`;
}

function paintEl(el) {
  const key = el.dataset.okey;
  const { at } = readMeta(el);
  const st = stateOf(key, at);
  for (const s of ['saved', 'busy', 'failed']) el.classList.toggle(`off_${s}`, st === s);
  if (el.classList.contains('off_link')) el.innerHTML = String(linkInner(key, at));
  else {
    el.innerHTML = String(iconInner(key, at));
    el.title = iconTitle(key, at);
    el.setAttribute('aria-label', iconTitle(key, at));
  }
}

function paint(key) {
  for (const el of $$(`[data-okey="${CSS.escape(key)}"]`)) paintEl(el);
}
function paintAll() {
  for (const el of $$('[data-okey]')) paintEl(el);
}

const metaAttr = (m) => JSON.stringify(m);
const trackMeta = (t) => ({ kind: 'audio', title: t.title, artist: t.artist, album: t.album || '', duration: t.duration || 0, ...(atOf(t) ? { at: atOf(t) } : {}) });
const readMeta = (el) => {
  try {
    return JSON.parse(el.dataset.meta || '{}');
  } catch {
    return {};
  }
};

/** Кнопка-значок у рядку треку. На сторінці «Збережене» (t.offline_id) — лише «видалити з комп’ютера». */
export function trackButton(t) {
  if (!desktop) return '';
  if (t.offline_id) {
    const it = savedById(t.offline_id);
    const title = it ? tr`Збережено на комп’ютері: ${savedText(it)}. Натисніть, щоб видалити` : '';
    return html`<a role="button" tabindex="0" class="ar_act off_icon off_saved" data-act="offline-remove" data-sid="${t.offline_id}" title="${title}" aria-label="${title}">${icon('check', 16)}</a>`;
  }
  const key = trackKey(t);
  const meta = trackMeta(t);
  const st = stateOf(key, meta.at);
  return html`<a role="button" tabindex="0" class="ar_act off_icon${st ? ` off_${st}` : ''}" data-act="offline-track" data-okey="${key}" data-meta="${metaAttr(meta)}" title="${iconTitle(key, meta.at)}" aria-label="${iconTitle(key, meta.at)}">${iconInner(key, meta.at)}</a>`;
}

/** Пункт «Зберегти на комп’ютер» біля відео. meta: { title, duration, thumb, at — created_at відео з розділу }. */
export function videoLink(key, meta) {
  if (!desktop) return '';
  const st = stateOf(key, meta.at);
  return html`<a role="button" tabindex="0" class="side_link off_link${st ? ` off_${st}` : ''}" data-act="offline-video" data-okey="${key}" data-meta="${metaAttr({ kind: 'video', ...meta })}">${linkInner(key, meta.at)}</a>`;
}

/** Кнопка «Зберегти на комп’ютер» для цілого списку (папка, моя музика). plKey — ключ списку плеєра. */
export function listButton(plKey) {
  if (!desktop) return '';
  return html`<a role="button" tabindex="0" class="btn btn_gray btn_small" data-act="offline-many" data-pl="${plKey}">${icon('download', 15)}Зберегти на комп’ютер</a>`;
}

/* ---------- Вибір якості ---------- */

function defaultQuality(kind, options) {
  const want = kind === 'video' ? settings.video_quality : settings.audio_quality;
  const list = options.map((o) => o.quality);
  if (list.includes(want)) return want;
  if (want === 'orig') return 'orig';
  // потрібної якості немає (файл і так менший) — найкраща з нижчих, інакше оригінал
  const lower = list.filter((q) => q !== 'orig' && Number(q) < Number(want));
  return lower.at(-1) || 'orig';
}

/** Вікно вибору якості для одного файлу. */
export async function chooseQuality(key, meta) {
  const o = await post('/offline/options', sourceOf(key));
  const def = defaultQuality(o.kind, o.options);
  const orig = o.kind === 'video'
    ? [o.width ? `${o.width}×${o.height}` : '', fsize(o.size)]
    : [o.ext.toUpperCase(), o.bitrate ? tr`${o.bitrate} кбіт/с` : '', fsize(o.size)];
  if (o.duration) orig.push(fdur(o.duration));
  modal({
    title: tr('Зберегти на комп’ютер'),
    width: 460,
    body: html`
      <div class="off_choose">
        <div class="off_name">${meta.title || o.name}</div>
        <div class="muted">Оригінал: ${orig.filter(Boolean).join(' · ')}</div>
        <div class="off_opts" role="radiogroup" aria-label="Якість">
          ${o.options.map((opt) => html`
            <label class="off_opt"><input type="radio" name="off_q" value="${opt.quality}" ${opt.quality === def ? 'checked' : ''}>
              <b>${opt.quality === 'orig' ? tr('Оригінал') : qualityName(o.kind, opt.quality)}</b>
              <span>${opt.quality === 'orig' ? fsize(opt.est) : `≈ ${fsize(opt.est)}`}</span></label>`)}
        </div>
        <p class="hint">${o.kind === 'video' && o.options.length > 1
          ? tr('Менша якість — менший файл. Копію стискає сервер, для фільму це може тривати кілька хвилин. ')
          : ''}Збережене відкривається навіть без зв’язку з сервером.</p>
      </div>`,
    buttons: [
      {
        text: tr('Зберегти'),
        primary: true,
        onClick: (b) => {
          const q = b.body.querySelector('input[name=off_q]:checked')?.value || def;
          save(key, q, { ...meta, title: meta.title || o.name, duration: meta.duration || o.duration });
        },
      },
      { text: tr('Скасувати') },
    ],
  });
}

const AUDIO_Q = ['64', '96', '128', '192', 'orig'];

/** Зберегти багато треків в одній якості. */
function chooseMany(tracks) {
  const todo = tracks.filter((t) => sourceOf(trackKey(t)) && !savedFor(trackKey(t), atOf(t)) && !jobs.has(trackKey(t)));
  if (!todo.length) {
    toast(tr('Усе з цього списку вже збережено'));
    return;
  }
  const secs = todo.reduce((s, t) => s + (t.duration || 0), 0);
  const def = AUDIO_Q.includes(settings.audio_quality) ? settings.audio_quality : '192';
  modal({
    title: tr('Зберегти на комп’ютер'),
    width: 460,
    body: html`
      <div class="off_choose">
        <div class="off_name">${pl(todo.length, 'трек', 'треки', 'треків')}${secs ? html` <span class="muted">· ${fdur(secs)}</span>` : ''}</div>
        <div class="off_opts" role="radiogroup" aria-label="Якість">
          ${AUDIO_Q.map((q) => html`
            <label class="off_opt"><input type="radio" name="off_q" value="${q}" ${q === def ? 'checked' : ''}>
              <b>${q === 'orig' ? tr('Оригінал') : qualityName('audio', q)}</b>
              <span>${q === 'orig' ? tr('як у файлах') : secs ? `≈ ${fsize((secs * Number(q) * 1000) / 8)}` : ''}</span></label>`)}
        </div>
        <p class="hint">Файли, що й так не більші за вибране, збережуться як є.</p>
      </div>`,
    buttons: [
      {
        text: tr('Зберегти'),
        primary: true,
        onClick: (b) => {
          const q = b.body.querySelector('input[name=off_q]:checked')?.value || def;
          for (const t of todo) save(trackKey(t), q, trackMeta(t));
          toast(tr`Зберігається: ${pl(todo.length, 'трек', 'треки', 'треків')}`);
        },
      },
      { text: tr('Скасувати') },
    ],
  });
}

/* ---------- Дії ---------- */

action('offline-track', async (el) => {
  const key = el.dataset.okey;
  const st = stateOf(key, readMeta(el).at);
  if (st === 'busy') return cancel(key);
  if (st === 'failed') return retry(key);
  if (st === 'saved') {
    const it = saved.get(key);
    if (await confirmBox(tr`Видалити «${it.artist ? `${it.artist} – ` : ''}${it.title}» з комп’ютера?`, { ok: tr('Видалити') })) await remove(key);
    return undefined;
  }
  save(key, settings.audio_quality, readMeta(el));
  return undefined;
});

action('offline-video', (el) => {
  const key = el.dataset.okey;
  const meta = readMeta(el);
  const st = stateOf(key, meta.at);
  if (!st) return chooseQuality(key, meta);
  const items = st === 'saved' ? [
    { text: tr('Дивитися збережене'), icon: 'play', href: `#/offline/video?id=${encodeURIComponent(saved.get(key).id)}` },
    online ? { text: tr('Зберегти в іншій якості'), icon: 'download', onClick: () => chooseQuality(key, meta) } : null,
    'sep',
    { text: tr('Видалити з комп’ютера'), icon: 'trash', danger: true, onClick: () => remove(key) },
  ] : st === 'busy' ? [
    { text: tr('Скасувати збереження'), icon: 'x', danger: true, onClick: () => cancel(key) },
  ] : [
    { text: tr('Спробувати ще раз'), icon: 'download', onClick: () => retry(key) },
    { text: tr('Вибрати іншу якість'), icon: 'settings', onClick: () => { cancel(key); return chooseQuality(key, meta); } },
    { text: tr('Не зберігати'), icon: 'x', danger: true, onClick: () => cancel(key) },
  ];
  popover(el, items, { align: 'left' });
  return undefined;
});

action('offline-many', async (el) => {
  const { completeList } = await import('./components/track-list.js');
  const tracks = await completeList(el.dataset.pl);
  if (el.isConnected && tracks.length) chooseMany(tracks);
});

action('offline-cancel', (el) => cancel(el.dataset.okey));
action('offline-retry', (el) => retry(el.dataset.okey));
action('offline-remove', async (el) => {
  const it = savedById(el.dataset.sid);
  if (it && (await confirmBox(tr`Видалити «${it.artist ? `${it.artist} – ` : ''}${it.title}» з комп’ютера?`, { ok: tr('Видалити') }))) await desktop.remove(it.id);
});

