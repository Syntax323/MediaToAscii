const { contextBridge, ipcRenderer, webUtils } = require('electron');

contextBridge.exposeInMainWorld('m2a', {
  openDialog: () => ipcRenderer.invoke('open-dialog'),
  describe: (file) => ipcRenderer.invoke('describe', typeof file === 'string' ? file : webUtils.getPathForFile(file)),
  makeProxy: (path, kind) => ipcRenderer.invoke('make-proxy', path, kind),
  chooseSave: (name, kind) => ipcRenderer.invoke('choose-save', name, kind),
  writeFile: (path, data) => ipcRenderer.invoke('write-file', path, data),
  exportStart: (o) => ipcRenderer.invoke('export-start', o),
  exportNext: () => ipcRenderer.invoke('export-next'),
  exportWrite: (px) => ipcRenderer.invoke('export-write', px),
  exportFinish: () => ipcRenderer.invoke('export-finish'),
  exportCancel: () => ipcRenderer.invoke('export-cancel'),
  reveal: (p) => ipcRenderer.send('reveal', p),
  onOpenFile: (cb) => ipcRenderer.on('open-file', (_e, i) => cb(i)),
  onOpenError: (cb) => ipcRenderer.on('open-error', (_e, m) => cb(m)),
  onProxyProgress: (cb) => ipcRenderer.on('proxy-progress', (_e, p) => cb(p)),
});
