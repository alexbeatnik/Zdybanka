// Міст між вікном і застосунком: веб-клієнт бачить window.zdybankaDesktop лише в застосунку для комп’ютера.
// Через нього він зберігає відео й музику на диск (і бере їх звідти, коли сервер недоступний)
// та керує сервером, якщо той працює на цьому ж комп’ютері.
const { contextBridge, ipcRenderer } = require('electron');

const listen = (channel) => (fn) => {
  const h = (_e, data) => fn(data);
  ipcRenderer.on(channel, h);
  return () => ipcRenderer.removeListener(channel, h);
};

contextBridge.exposeInMainWorld('zdybankaDesktop', {
  platform: process.platform,
  setLang: (lang) => ipcRenderer.invoke('lang:set', lang),
  voice: {
    start: (dark) => ipcRenderer.invoke('voice:start', dark),
    cancel: () => ipcRenderer.send('voice:cancel'),
  },
  /** { items, settings, usage, downloads } */
  list: () => ipcRenderer.invoke('offline:list'),
  /** { key, url, ext, meta, thumb_url } → { ok, item } або { ok: false, error, cancelled } */
  download: (job) => ipcRenderer.invoke('offline:download', job),
  cancel: (key) => ipcRenderer.invoke('offline:cancel', key),
  remove: (key) => ipcRenderer.invoke('offline:remove', key),
  clear: () => ipcRenderer.invoke('offline:clear'),
  /** Без аргументу — прочитати, з об’єктом — змінити: { limit_gb, video_quality, audio_quality, max_age_days }. */
  settings: (s) => ipcRenderer.invoke('offline:settings', s),
  openFolder: () => ipcRenderer.invoke('offline:open-folder'),
  touch: (key) => ipcRenderer.send('offline:touch', key),
  onChange: listen('offline:changed'),
  onProgress: listen('offline:progress'),

  /** Сервер на цьому комп’ютері: { mode: local | remote | '', state: off | starting | running | failed, url, addresses, port, data_dir, error }. */
  server: {
    status: () => ipcRenderer.invoke('server:status'),
    ready: () => ipcRenderer.invoke('server:ready'),
    configure: (c) => ipcRenderer.invoke('server:configure', c),
    start: () => ipcRenderer.invoke('server:start'),
    restart: () => ipcRenderer.invoke('server:restart'),
    stop: () => ipcRenderer.invoke('server:stop'),
    log: () => ipcRenderer.invoke('server:log'),
    openData: () => ipcRenderer.invoke('server:open-data'),
    pickDir: () => ipcRenderer.invoke('server:pick-dir'),
    onChange: listen('server:changed'),
  },
});
