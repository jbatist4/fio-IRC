const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('irc', {
  info: ipcRenderer.sendSync('app:info'),
  connect: (o) => ipcRenderer.send('irc:connect', o),
  send: (id, line) => ipcRenderer.send('irc:send', id, line),
  disconnect: (id) => ipcRenderer.send('irc:disconnect', id),
  onLine: (cb) => ipcRenderer.on('irc:line', (_e, id, line) => cb(id, line)),
  onStatus: (cb) => ipcRenderer.on('irc:status', (_e, id, st, msg) => cb(id, st, msg)),
  // app: sem parâmetros de URL — o main só abre a constante validada
  openIncognito: () => ipcRenderer.send('app:open-incognito'),
  closeWindow: () => ipcRenderer.send('app:close-window'),
  openSupport: () => ipcRenderer.send('app:open-support'),
  onAbout: (cb) => ipcRenderer.on('ui:about', () => cb()),
});
