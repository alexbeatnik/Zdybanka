const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('zdybankaVoice', {
  begin: (fn) => ipcRenderer.once('voice:begin', (_event, dark) => fn(dark)),
  finish: (result) => ipcRenderer.send('voice:finish', result),
});
