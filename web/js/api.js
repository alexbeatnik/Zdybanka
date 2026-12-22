// Клієнт API Здибанки. Працює і в браузері (той самий сервер), і в мобільному застосунку (адреса сервера задається користувачем).

import { lang, tr } from './i18n.js';

const cfg = window.ZDYBANKA_CONFIG || {};
// Сторінку від сервера (і від вузла на самому телефоні) відкрито з app: false — тоді адреса сервера та сама
export const isApp = !!(cfg.app ?? window.Capacitor);

const LS_SERVER = 'zd_server';
const LS_TOKEN = 'zd_token';

let base = normalizeServer(localStorage.getItem(LS_SERVER) || (isApp ? '' : cfg.apiBase || ''));
let token = localStorage.getItem(LS_TOKEN) || null;

export function normalizeServer(s) {
  s = String(s || '').trim().replace(/\/+$/, '');
  if (s && !/^https?:\/\//i.test(s)) s = `http://${s}`;
  return s;
}

export const getServer = () => base;
export function setServer(url) {
  base = normalizeServer(url);
  if (base) localStorage.setItem(LS_SERVER, base);
  else localStorage.removeItem(LS_SERVER);
}
/** Застосунку потрібна адреса сервера; у браузері вона збігається з адресою сторінки. */
export const needsServer = () => isApp && !base;

export const getToken = () => token;
export function setToken(t) {
  token = t || null;
  if (token) localStorage.setItem(LS_TOKEN, token);
  else localStorage.removeItem(LS_TOKEN);
}

/** Повна адреса медіафайлу. */
export function media(path) {
  if (!path) return '';
  if (/^(https?:|blob:|data:|zdybanka:)/.test(path)) return path; // zdybanka: — збережене в застосунку для комп’ютера
  return base + path;
}

export class ApiError extends Error {
  /** data — уся відповідь сервера з помилкою: крім error, у ній бувають підказки (login: true тощо). */
  constructor(message, status, data = {}) {
    super(message);
    this.status = status;
    this.data = data;
  }
}

let unauthorizedHandler = () => {};
export const onUnauthorized = (fn) => {
  unauthorizedHandler = fn;
};

function buildUrl(path, query, server = base) {
  let url = `${server}/api${path}`;
  if (query) {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null && v !== '') qs.set(k, v);
    const s = qs.toString();
    if (s) url += `?${s}`;
  }
  return url;
}

// Android зупиняє локальний сервер, коли вікно приховане. Після повернення
// чекаємо один раз для всіх запитів, зокрема відповіді системного вибору файлу.
const localNode = !!window.ZdybankaNode && location.hostname === '127.0.0.1';
let starting;
function waitForNode() {
  if (!starting) starting = (async () => {
    for (let attempt = 0; attempt < 75; attempt++) {
      if (document.hidden) return;
      try {
        const res = await fetch('/api/server-info', { cache: 'no-store', signal: AbortSignal.timeout?.(1800) });
        if (res.ok && (await res.json()).app === 'zdybanka') return;
      } catch {}
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
    throw new ApiError(tr('Не вдалося запустити сервер на телефоні'), 0);
  })().finally(() => { starting = null; });
  return starting;
}

export async function api(path, { method = 'GET', body, query, raw = false, server = base, keepalive = false } = {}) {
  if (localNode && !server && starting) await starting;
  const headers = { 'Accept-Language': lang }; // цією мовою сервер напише про помилку
  const requestToken = server === base && path !== '/server-info' ? token : null;
  if (requestToken) headers.Authorization = `Bearer ${requestToken}`;
  let payload;
  if (body instanceof FormData) payload = body;
  else if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
    payload = JSON.stringify(body);
  }
  let res;
  try {
    res = await fetch(buildUrl(path, query, server), { method, headers, body: payload, keepalive });
  } catch {
    // Перше відкриття могло перерватися посеред завантаження. Повторюємо лише читання.
    if (!localNode || server || method !== 'GET') throw new ApiError(tr('Немає зв’язку з сервером'), 0);
    if (document.hidden) await new Promise((resolve) => document.addEventListener('visibilitychange', resolve, { once: true }));
    await waitForNode();
    try {
      res = await fetch(buildUrl(path, query, server), { headers });
    } catch {
      throw new ApiError(tr('Немає зв’язку з сервером'), 0);
    }
  }
  if (raw) return res;
  let data = {};
  try {
    data = await res.json();
  } catch {}
  if (!res.ok) {
    if (res.status === 401 && requestToken && requestToken === token && !path.startsWith('/auth/')) unauthorizedHandler();
    throw new ApiError(data.error || tr`Помилка ${res.status}`, res.status, data);
  }
  return data;
}

export const get = (path, query) => api(path, { query });
export const post = (path, body) => api(path, { method: 'POST', body: body ?? {} });
export const put = (path, body) => api(path, { method: 'PUT', body: body ?? {} });
export const patch = (path, body) => api(path, { method: 'PATCH', body: body ?? {} });
export const del = (path, body) => api(path, { method: 'DELETE', body });

/** Завантаження файлів з прогресом (fetch не вміє показувати прогрес відправки). */
export async function upload(path, formData, onProgress, method = 'POST') {
  if (localNode && !base && starting) await starting;
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, buildUrl(path));
    const requestToken = token;
    xhr.setRequestHeader('Accept-Language', lang);
    if (requestToken) xhr.setRequestHeader('Authorization', `Bearer ${requestToken}`);
    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) onProgress(e.loaded / e.total);
    };
    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText);
      } catch {}
      if (xhr.status >= 200 && xhr.status < 300) resolve(data);
      else {
        if (xhr.status === 401 && requestToken && requestToken === token) unauthorizedHandler();
        reject(new ApiError(data.error || (xhr.status === 413 ? tr('Файл завеликий') : tr`Помилка ${xhr.status}`), xhr.status, data));
      }
    };
    xhr.onerror = () => reject(new ApiError(tr('Немає зв’язку з сервером'), 0));
    xhr.send(formData);
  });
}

/* ---------- Шина подій + WebSocket ---------- */

const listeners = new Map();
export function on(type, fn) {
  if (!listeners.has(type)) listeners.set(type, new Set());
  listeners.get(type).add(fn);
  return () => listeners.get(type).delete(fn);
}
export function emit(type, data) {
  const set = listeners.get(type);
  if (set) for (const fn of [...set]) {
    try {
      fn(data);
    } catch (e) {
      console.error(e);
    }
  }
}

let ws = null;
let wsWanted = false;
let retry = 0;
let retryTimer = null;

export function connectRealtime() {
  wsWanted = true;
  if (localNode && (document.hidden || starting)) return;
  if (!token || (ws && ws.readyState <= 1)) return;
  const origin = base || location.origin;
  ws = new WebSocket(`${origin.replace(/^http/i, 'ws')}/ws?token=${encodeURIComponent(token)}`);
  ws.onopen = () => {
    retry = 0;
    emit('ws_open');
  };
  ws.onmessage = (e) => {
    try {
      const m = JSON.parse(e.data);
      emit(m.type, m.data);
    } catch {}
  };
  ws.onclose = (e) => {
    ws = null;
    emit('ws_close');
    if (e.code === 4001) return unauthorizedHandler();
    if (wsWanted) {
      clearTimeout(retryTimer);
      retryTimer = setTimeout(connectRealtime, Math.min(30000, 1000 * 2 ** retry++));
    }
  };
}

export function disconnectRealtime() {
  wsWanted = false;
  clearTimeout(retryTimer);
  if (ws) {
    ws.onclose = ws.onmessage = ws.onopen = null;
    ws.close();
  }
  ws = null;
}

export function wsSend(obj) {
  if (ws && ws.readyState === 1) ws.send(JSON.stringify(obj));
}

// Після сну телефона / втрати мережі — одразу перепідключитись
document.addEventListener('visibilitychange', () => {
  if (localNode && !document.hidden) {
    waitForNode().then(() => {
      if (wsWanted && !ws) { retry = 0; connectRealtime(); }
    }).catch(() => { if (wsWanted) connectRealtime(); });
    return;
  }
  if (localNode && document.hidden && wsWanted) {
    disconnectRealtime();
    wsWanted = true;
  }
  if (document.visibilityState === 'visible' && wsWanted && !ws) {
    retry = 0;
    connectRealtime();
  }
});
window.addEventListener('online', () => {
  if (wsWanted && !ws) {
    retry = 0;
    connectRealtime();
  }
});
