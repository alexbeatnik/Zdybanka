// Вбудований плеєр для відео з диска. Тег <video> зі звичайними кнопками, але файл приходить потоком із сервера
// (server/src/stream.js): у будь-якому форматі — MKV, AVI, H.265, AC3… — і в повному розмірі, без копії.
// Перемотали туди, чого ще немає, — сервер починає потік з нового місця; мітки часу в потоці справжні,
// тож шкала, історія перегляду й субтитри не плутаються. Наперед тримаємо хвилину — не більше.
//
// Відео в буфері можна вирізати лише цілими групами кадрів (до наступного ключового), тож:
// позаду лишаємо запас (BEHIND), а новий потік починаємо з чистого місця — інакше обрізаний шматок
// виявився б посеред перегляду: картинка застигла б, а звук ішов би далі.
import { media } from './api.js';
import { tr } from './i18n.js';

const AHEAD = 60; // скільки секунд тримати наперед
const BEHIND = 30; // скільки лишати позаду, коли місця в буфері немає
const MS = window.MediaSource;

/** Що вміє цей браузер — сервер вирішує, що віддати як є, а що перекодувати. */
export function streamCaps() {
  if (!MS?.isTypeSupported) return { mse: false };
  const ok = (c) => {
    try {
      return MS.isTypeSupported(`video/mp4; codecs="${c}"`);
    } catch {
      return false;
    }
  };
  // H.265 колись не вдалося відтворити — далі просимо перекодовувати
  const noHevc = localStorage.getItem('zd_no_hevc') === '1';
  return {
    mse: ok('avc1.640028, mp4a.40.2'),
    hevc: !noHevc && ok('hvc1.1.6.L120.90'),
    hevc10: !noHevc && ok('hvc1.2.4.L120.90'),
    vp9: ok('vp09.00.40.08'),
    av1: ok('av01.0.08M.08'),
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const join = (url, params) => url + (url.includes('?') ? '&' : '?') + new URLSearchParams(params);

/** Потік через Media Source з секунди start. */
function mseMode(v, plan, audio, start, onFail) {
  const ms = new MS();
  v.src = URL.createObjectURL(ms);
  let sb = null;
  let gen = 0;
  let ac = null;
  let from = start;
  let reach = start;
  let loading = false;
  let dead = false;
  let fails = 0;
  let eofAt = null; // потік дійшов до кінця файлу: далі цієї секунди вантажити нічого

  const idle = () => (sb?.updating ? new Promise((r) => sb.addEventListener('updateend', r, { once: true })) : Promise.resolve());
  const ranges = () => {
    const out = [];
    try {
      for (let i = 0; i < sb.buffered.length; i++) out.push([sb.buffered.start(i), sb.buffered.end(i)]);
    } catch {}
    return out;
  };
  const rangeAt = (t) => ranges().find(([s, e]) => t >= s - 0.2 && t < e - 0.05);
  const ahead = () => {
    const r = rangeAt(v.currentTime);
    return r ? r[1] - v.currentTime : 0;
  };
  // зупинилися перед маленькою щілиною (перший кадр трохи пізніше, ніж просили) — переступити
  const nudge = () => {
    if (rangeAt(v.currentTime)) return;
    const next = ranges().find(([s]) => s > v.currentTime && s - v.currentTime < 2);
    if (next) v.currentTime = next[0] + 0.01;
  };

  async function append(chunk, my) {
    for (let i = 0; ; i++) {
      await idle();
      if (my !== gen) return;
      try {
        sb.appendBuffer(chunk);
        await idle();
        return;
      } catch (e) {
        if (e.name !== 'QuotaExceededError' || i > 60) throw e;
        // місця немає: звільнити те, що вже позаду, або почекати, поки додивляться
        const behind = v.currentTime - BEHIND;
        const first = ranges()[0];
        if (first && first[0] < behind) {
          sb.remove(0, behind);
          await idle();
        } else await wait(1000);
      }
    }
  }

  /** Усе завантажене від секунди t і далі — геть, щоб новий потік ліг на чисте. */
  async function clearFrom(t) {
    const last = ranges().at(-1);
    if (!last || last[1] <= t + 0.05) return;
    try {
      sb.remove(Math.max(0, t), Infinity);
      await idle();
    } catch {}
  }

  async function load(t) {
    const my = ++gen;
    ac?.abort();
    ac = new AbortController();
    from = t;
    reach = t;
    loading = true;
    eofAt = null;
    try {
      await idle();
      if (my !== gen) return;
      if (ms.readyState === 'open') sb.abort(); // недочитаний шматок попереднього потоку — геть
      await clearFrom(t);
      if (my !== gen) return;
      const res = await fetch(join(media(plan.url), { t: t.toFixed(2), a: audio }), { signal: ac.signal });
      if (!res.ok) throw Object.assign(new Error((await res.text().catch(() => '')) || tr`Сервер відповів ${res.status}`), { http: res.status });
      const reader = res.body.getReader();
      for (;;) {
        const { done, value } = await reader.read();
        if (my !== gen) {
          reader.cancel().catch(() => {});
          return;
        }
        if (done) break;
        await append(value, my);
        if (my !== gen) return;
        fails = 0;
        const r = ranges().find(([s, e]) => s <= from + 1 && e >= from - 30);
        if (r) reach = Math.max(reach, r[1]);
        nudge();
        // наперед досить — чекаємо, поки людина додивиться (сервер тим часом теж чекає)
        while (my === gen && ahead() > AHEAD) {
          await wait(500);
          if (!v.isConnected) return stop();
        }
      }
      if (my !== gen) return;
      loading = false;
      if (reach < (plan.duration || 0) - 10 && fails < 2 && reach > from + 1) {
        // потік обірвався раніше кінця файлу — продовжити звідти
        fails++;
        return load(reach - 0.5);
      }
      await idle();
      if (my !== gen) return;
      eofAt = reach;
      if (ms.readyState === 'open') ms.endOfStream();
    } catch (e) {
      if (my !== gen || e.name === 'AbortError' || dead) return;
      loading = false;
      if (!e.http && ++fails <= 4) {
        // зв’язок зник на мить — спробувати ще, з того місця, де зупинилися
        await wait(800 * fails);
        if (my === gen && !dead) load(Math.max(v.currentTime, Math.min(reach, from + 1)));
        return;
      }
      onFail(e.message || tr('Не вдалося завантажити відео'), e.name === 'NotSupportedError' ? 'codec' : 'net');
    }
  }

  const onSeeking = () => {
    if (!sb) return;
    const t = v.currentTime;
    if (rangeAt(t)) return;
    if (loading && t >= from - 0.5 && t <= reach + 15) return; // потік от-от туди дійде
    load(t);
  };
  // Дивляться не там, куди зараз іде потік (повернулися назад у вже завантажене, а попереду — пропуск до
  // місця, куди перемотували раніше): коли завантажене під ногами закінчується — вантажити далі звідси.
  const refill = () => {
    if (!sb || dead || v.seeking) return;
    const t = v.currentTime;
    const r = rangeAt(t);
    const end = r ? r[1] : t;
    if (eofAt != null && end >= eofAt - 1) return; // далі кінець файлу
    if (loading && from <= end + 1 && reach >= end - 1) return; // потік саме це й продовжує
    if (r && end - t > AHEAD / 2) return; // наперед ще досить
    load(end);
  };
  const onWaiting = () => {
    nudge();
    refill();
  };
  // Раз на півсекунди: чи не стали. Дані вже прийшли, а відео стоїть (браузер не рушив сам після паузи
  // на завантаження) чи час іде, а нових кадрів немає (застигла картинка при звуці) — штовхнути на місці.
  let lastT = -1;
  let lastFrames = -1;
  let still = 0;
  let frozen = 0;
  const frames = () => v.getVideoPlaybackQuality?.().totalVideoFrames ?? -1;
  const kick = () => {
    still = frozen = 0;
    v.currentTime = v.currentTime; // перемотати на те саме місце: браузер наново бере кадри з буфера
  };
  const watchdog = setInterval(() => {
    if (!v.isConnected) return stop();
    const t = v.currentTime;
    const f = frames();
    if (v.paused || v.seeking || !sb) {
      still = frozen = 0;
    } else if (Math.abs(t - lastT) < 0.01) {
      // стоїть: переступити щілину, довантажити, а якщо попереду вже є що грати — штовхнути
      nudge();
      refill();
      if (++still >= 3 && ahead() > 1) kick();
    } else {
      still = 0;
      refill();
      // у фоновій вкладці браузер сам не малює кадрів — це не застигання
      const shown = !document.hidden || document.pictureInPictureElement === v;
      frozen = shown && f >= 0 && f === lastFrames && v.videoWidth > 0 && rangeAt(t) ? frozen + 1 : 0;
      if (frozen >= 4) kick();
    }
    lastT = t;
    lastFrames = f;
  }, 500);

  function stop() {
    if (dead) return;
    dead = true;
    gen++;
    ac?.abort();
    clearInterval(watchdog);
    v.removeEventListener('seeking', onSeeking);
    v.removeEventListener('waiting', onWaiting);
  }

  ms.addEventListener('sourceopen', () => {
    if (dead) return;
    URL.revokeObjectURL(v.src);
    try {
      if (plan.duration > 0) ms.duration = plan.duration;
      sb = ms.addSourceBuffer(plan.mime);
    } catch (e) {
      onFail(e.message, 'codec');
      return;
    }
    v.addEventListener('seeking', onSeeking);
    v.addEventListener('waiting', onWaiting);
    load(start);
  }, { once: true });
  if (start > 0) {
    v.addEventListener('loadedmetadata', () => {
      if (!dead && v.currentTime < start - 0.5) v.currentTime = start;
    }, { once: true });
  }
  return { stop };
}

/** Файл, який браузер відтворює і сам (MP4 з H.264) — просто посилання. */
function fileMode(v, url, start) {
  v.src = media(url);
  if (start > 0) {
    v.addEventListener('loadedmetadata', () => {
      if (v.currentTime < start - 0.5) v.currentTime = start;
    }, { once: true });
  }
  return { stop() {} };
}

/**
 * Запустити відео: plan — відповідь сервера (mode: stream), start — з якої секунди, audio — номер звукової доріжки.
 * Повертає { audio, setAudio(i), stop() }. Не вдалося відтворити H.265 як є — сам переходить на перекодування.
 */
export function playStream(v, plan, { start = 0, audio = plan.audioDefault || 0, onError } = {}) {
  let cur = { ...plan };
  let ctl = null;
  let track = audio;
  let triedDirect = false;
  const fallback = () => {
    // браузер не впорався з тим, що віддали як є: перекодувати (з того самого місця)
    if (!cur.intact && !cur.useDirect) return false;
    const t = v.currentTime;
    const playing = !v.paused;
    if (cur.useDirect) triedDirect = true;
    else {
      if (cur.codec === 'hevc') localStorage.setItem('zd_no_hevc', '1');
      cur = { ...cur, intact: false, url: cur.url.replace(/([?&]v=)copy/, '$1enc'), mime: `video/mp4; codecs="${cur.audio.length ? 'avc1.640028, mp4a.40.2' : 'avc1.640028'}"` };
    }
    go(t, playing);
    return true;
  };
  // codec — браузер не впорався з форматом (тоді перекодувати), net — сервер чи мережа
  const fail = (msg, kind = 'codec') => {
    if (kind === 'codec' && fallback()) return;
    onError?.(msg, kind);
  };
  function go(t, playing = false) {
    ctl?.stop();
    cur.useDirect = !!cur.direct && !triedDirect && track === 0 && (cur.audioDefault || 0) === 0;
    ctl = cur.useDirect ? fileMode(v, cur.direct, t) : mseMode(v, cur, track, t, fail);
    if (playing) v.play().catch(() => {});
  }
  v.addEventListener('error', () => {
    if (!v.error || v.error.code === 1) return;
    // мережа: текст браузера («PIPELINE_ERROR_READ…») людині нічого не каже
    if (v.error.code === 2) fail(tr('Зв’язок обірвався посеред відео: диск чи сервер не відповідає'), 'net');
    else fail(v.error.message || tr('Браузер не зміг відтворити це відео'), 'codec');
  });
  go(start);
  return {
    get audio() {
      return track;
    },
    setAudio(i) {
      if (i === track) return;
      track = i;
      go(v.currentTime, !v.paused);
    },
    stop: () => ctl?.stop(),
  };
}

/* ---------- Субтитри ---------- */

/** Розібрати шматок WebVTT: [{ start, end, text }] із завершених реплік; rest — початок наступної. */
function parseVtt(text) {
  const blocks = text.replace(/\r\n?/g, '\n').split(/\n\n+/);
  const rest = blocks.pop();
  const cues = [];
  const time = (s) => {
    const p = s.trim().split(':').map(Number);
    return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
  };
  for (const b of blocks) {
    const lines = b.split('\n');
    const i = lines.findIndex((l) => l.includes('-->'));
    if (i < 0) continue;
    const [a, z] = lines[i].split('-->');
    const start = time(a);
    const end = time(z.trim().split(/\s+/)[0]);
    const body = lines.slice(i + 1).join('\n').trim();
    if (Number.isFinite(start) && Number.isFinite(end) && body) cues.push({ start, end, text: body });
  }
  return { cues, rest };
}

const tracksOf = new WeakMap(); // відео → { id: TextTrack }

/**
 * Показати субтитри sub ({ id, url, label, lang }) або вимкнути (sub = null). Субтитри з файлу поруч
 * приходять цілком, з самого відео — з місця перегляду й далі, репліка за реплікою.
 * Повертає stop().
 */
export function showSubs(v, sub) {
  const own = tracksOf.get(v) || {};
  tracksOf.set(v, own);
  for (const t of Object.values(own)) t.mode = 'disabled';
  if (!sub) return () => {};
  let tt = own[sub.id];
  if (!tt) {
    tt = v.addTextTrack('subtitles', sub.label, sub.lang || '');
    tt.ft = { seen: new Set(), from: Infinity, last: -1, full: false };
    own[sub.id] = tt;
  }
  tt.mode = 'showing';
  const st = tt.ft;
  let ac = null;
  let dead = false;
  const add = (c) => {
    const key = `${c.start.toFixed(2)}|${c.text}`;
    if (st.seen.has(key)) return;
    st.seen.add(key);
    try {
      tt.addCue(new VTTCue(c.start, c.end, c.text));
    } catch {}
    st.last = Math.max(st.last, c.start);
  };
  async function load(t) {
    ac?.abort();
    ac = new AbortController();
    const whole = sub.id.startsWith('x:');
    st.from = whole ? 0 : Math.min(st.from, t);
    try {
      const res = await fetch(whole ? media(sub.url) : join(media(sub.url), { t: t.toFixed(1) }), { signal: ac.signal });
      if (!res.ok) return;
      const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
      let buf = '';
      for (;;) {
        const { done, value } = await reader.read();
        if (dead) return reader.cancel().catch(() => {});
        if (done) break;
        const { cues, rest } = parseVtt(buf + value);
        buf = rest;
        cues.forEach(add);
      }
      parseVtt(`${buf}\n\n`).cues.forEach(add);
      if (whole || t <= 1) st.full = true;
    } catch {}
  }
  const onSeeking = () => {
    if (st.full || sub.id.startsWith('x:')) return;
    const t = v.currentTime;
    // назад, звідки ще не брали, чи далеко вперед — почати звідти
    if (t < st.from - 1 || t > st.last + 120) load(Math.max(0, t - 5));
  };
  const stop = () => {
    dead = true;
    ac?.abort();
    clearInterval(watchdog);
    v.removeEventListener('seeking', onSeeking);
  };
  // відео прибрали зі сторінки (і не у вікні в кутку) — більше не читати
  const watchdog = setInterval(() => {
    if (!v.isConnected) stop();
  }, 2000);
  if (!st.full) load(sub.id.startsWith('x:') ? 0 : Math.max(0, v.currentTime - 5));
  v.addEventListener('seeking', onSeeking);
  return stop;
}
