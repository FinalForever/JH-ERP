const { contextBridge, ipcRenderer } = require('electron');
const { transferZipBytesInChunks } = require('./zip-transfer');

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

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
  copyImagePngBytes: (bytes) => ipcRenderer.invoke('copy-image-png-bytes', bytes),
  saveImagePngBytes: (payload) => ipcRenderer.invoke('save-image-png-bytes', payload),
  saveImageZipBytes: (payload) => ipcRenderer.invoke('save-image-zip-bytes', payload),
  saveImageZipBytesChunked: (payload) => transferZipBytesInChunks(payload, {
    begin: (request) => ipcRenderer.invoke('begin-image-zip-transfer', request),
    append: (request) => ipcRenderer.invoke('append-image-zip-transfer-chunk', request),
    finish: (request) => ipcRenderer.invoke('finish-image-zip-transfer', request),
    abort: (request) => ipcRenderer.invoke('abort-image-zip-transfer', request),
  }),
  getIdleLockStatus: () => ipcRenderer.invoke('desktop-idle-lock-status'),
  onIdleLockState: (callback) => subscribe('desktop-idle-lock-state', callback),
  notifyIdleLockUiReady: () => ipcRenderer.send('desktop-idle-lock-ui-ready'),
  updateIdleLockAuthContext: (context) => ipcRenderer.invoke('desktop-idle-auth-context', context),
  saveIdleLockSettings: (settings) => ipcRenderer.invoke('desktop-idle-lock-save-settings', settings),
  verifyIdleLockAccountPassword: (password) => ipcRenderer.invoke('desktop-idle-lock-verify-password', password),
  setIdleLockPin: (input) => ipcRenderer.invoke('desktop-idle-lock-set-pin', input),
  clearWindowsHello: (password) => ipcRenderer.invoke('desktop-idle-lock-clear-hello', password),
  getWindowsHelloRegistrationOptions: () => ipcRenderer.invoke('desktop-idle-lock-register-hello-options'),
  registerWindowsHello: (input) => ipcRenderer.invoke('desktop-idle-lock-register-hello', input),
  getWindowsHelloAssertionOptions: () => ipcRenderer.invoke('desktop-idle-lock-hello-options'),
  unlockWithPin: (pin) => ipcRenderer.invoke('desktop-idle-lock-unlock-pin', pin),
  unlockWithPassword: (password) => ipcRenderer.invoke('desktop-idle-lock-unlock-password', password),
  unlockWithWindowsHello: (response) => ipcRenderer.invoke('desktop-idle-lock-unlock-hello', response),
});

// The main process owns the timer; this narrow signal only reports real user input.
let lastActivitySentAt = 0;
function reportActivity() {
  const now = Date.now();
  if (now - lastActivitySentAt < 750) return;
  lastActivitySentAt = now;
  ipcRenderer.send('desktop-idle-activity');
}
for (const eventName of ['pointerdown', 'pointermove', 'keydown', 'wheel', 'touchstart']) {
  window.addEventListener(eventName, reportActivity, { capture: true, passive: true });
}
