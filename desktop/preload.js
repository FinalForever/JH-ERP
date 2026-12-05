const { contextBridge, ipcRenderer } = require('electron');

contextBridge.exposeInMainWorld('erpDesktop', {
  isDesktop: true,
  getServerUrl: () => ipcRenderer.invoke('get-server-url'),
  returnToServer: () => ipcRenderer.invoke('return-to-server'),
  saveServerUrl: (url) => ipcRenderer.invoke('save-server-url', url),
  quitApp: () => ipcRenderer.invoke('quit-app'),
  getPrinters: () => ipcRenderer.invoke('get-printers'),
  savePrinterMappings: (mappings) => ipcRenderer.invoke('save-printer-mappings', mappings),
  getPrintOptions: () => ipcRenderer.invoke('get-print-options'),
  savePrintOptions: (options) => ipcRenderer.invoke('save-print-options', options),
  printHtml: (payload) => ipcRenderer.invoke('print-html', payload),
  printNative: (payload) => ipcRenderer.invoke('print-native', payload),
  exportPdf: (payload) => ipcRenderer.invoke('export-pdf', payload),
  copyImagePng: (dataUrl) => ipcRenderer.invoke('copy-image-png', dataUrl),
  saveImagePng: (payload) => ipcRenderer.invoke('save-image-png', payload),
});
