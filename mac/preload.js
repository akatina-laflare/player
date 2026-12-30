const { contextBridge, ipcRenderer } = require('electron');
contextBridge.exposeInMainWorld('macApp', {
  share: (name, data) => ipcRenderer.invoke('share', String(name), data)
});
