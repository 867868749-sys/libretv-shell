// 关闭询问弹窗的 preload：通过 contextBridge 暴露安全的 IPC 能力
const { contextBridge, ipcRenderer } = require('electron')

contextBridge.exposeInMainWorld('closeAction', {
  send: (action, remember) => ipcRenderer.send('close-action-reply', { action, remember: !!remember }),
  cancel: () => ipcRenderer.send('close-action-cancel')
})
