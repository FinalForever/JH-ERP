const { contextBridge, ipcRenderer } = require('electron');

// v2.2.31：mainWindow 开启 sandbox: true 时 preload 仅允许 require('electron') 等受限内置模块，
// 内联分块传输辅助函数以避免启动时相对路径模块加载抛错导致 window.erpDesktop 丢失。
const DEFAULT_ZIP_CHUNK_BYTES = 4 * 1024 * 1024;

function asByteView(value) {
  if (value instanceof ArrayBuffer) return new Uint8Array(value);
  if (ArrayBuffer.isView(value) && value.BYTES_PER_ELEMENT === 1) {
    return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
  }
  return null;
}

async function transferZipBytesInChunks(payload, transport, chunkBytes = DEFAULT_ZIP_CHUNK_BYTES) {
  const bytes = asByteView(payload && payload.bytes);
  const filename = payload && payload.filename;
  if (!bytes || bytes.byteLength < 4 || !Number.isSafeInteger(chunkBytes) || chunkBytes < 1) {
    return { ok: false, error: 'ZIP 数据或分块配置无效' };
  }
  if (!transport || typeof transport.begin !== 'function' || typeof transport.append !== 'function'
      || typeof transport.finish !== 'function' || typeof transport.abort !== 'function') {
    return { ok: false, error: 'ZIP 分块传输通道不可用' };
  }

  let transferId = null;
  try {
    const started = await transport.begin({ filename, totalBytes: bytes.byteLength });
    if (!started || !started.ok || typeof started.transferId !== 'string' || !started.transferId) {
      return started || { ok: false, error: '无法开始 ZIP 分块传输' };
    }
    transferId = started.transferId;

    let sequence = 0;
    for (let offset = 0; offset < bytes.byteLength; offset += chunkBytes) {
      const chunk = bytes.slice(offset, Math.min(bytes.byteLength, offset + chunkBytes));
      const result = await transport.append({ transferId, sequence, bytes: chunk });
      if (!result || !result.ok) throw new Error((result && result.error) || 'ZIP 分块写入失败');
      sequence += 1;
    }

    const result = await transport.finish({ transferId, totalBytes: bytes.byteLength, chunkCount: sequence });
    if (!result || !result.ok) throw new Error((result && result.error) || 'ZIP 文件保存失败');
    transferId = null;
    return result;
  } catch (error) {
    if (transferId) {
      try { await transport.abort({ transferId }); } catch { /* main process also expires abandoned sessions */ }
    }
    return { ok: false, error: String(error && error.message || error || 'ZIP 分块传输失败') };
  }
}

function subscribe(channel, callback) {
  if (typeof callback !== 'function') return () => {};
  const listener = (_event, payload) => callback(payload);
  ipcRenderer.on(channel, listener);
  return () => ipcRenderer.removeListener(channel, listener);
}

contextBridge.exposeInMainWorld('erpDesktop', {
  isDesktop: true,
  hasCustomTitleBar: true,
  getServerUrl: () => ipcRenderer.invoke('get-server-url'),
  openServerSetup: () => ipcRenderer.invoke('open-server-setup'),
  reloadWindow: () => ipcRenderer.invoke('reload-window'),
  adjustZoom: (action) => ipcRenderer.invoke('adjust-zoom', action),
  returnToServer: () => ipcRenderer.invoke('return-to-server'),
  saveServerUrl: (url) => ipcRenderer.invoke('save-server-url', url),
  quitApp: () => ipcRenderer.invoke('quit-app'),
  getPrinters: () => ipcRenderer.invoke('get-printers'),
  savePrinterMappings: (mappings) => ipcRenderer.invoke('save-printer-mappings', mappings),
  getPrintOptions: () => ipcRenderer.invoke('get-print-options'),
  savePrintOptions: (options) => ipcRenderer.invoke('save-print-options', options),
  printHtml: (payload) => ipcRenderer.invoke('print-html', payload),
  printNative: (payload) => ipcRenderer.invoke('print-native', payload),
  getSystemFonts: (opts) => ipcRenderer.invoke('get-system-fonts', opts),
  registerPaperForms: (payload) => ipcRenderer.invoke('register-paper-forms', payload),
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

const SELECTABLE_INPUT_TYPES = new Set([
  '', 'text', 'search', 'email', 'password', 'url', 'tel',
  'number', 'date', 'datetime-local', 'month', 'week', 'time',
]);
function isEditableSelectAllElement(target) {
  if (!target || typeof target !== 'object') return false;
  if (target.disabled) return false;
  if (target.isContentEditable) return true;
  const tag = String(target.tagName || '').toUpperCase();
  if (tag === 'TEXTAREA') return true;
  if (tag === 'INPUT') {
    return SELECTABLE_INPUT_TYPES.has(String(target.type || 'text').toLowerCase());
  }
  if (typeof target.closest === 'function') {
    return Boolean(target.closest('[contenteditable]:not([contenteditable="false"]), [data-allow-select-all="true"]'));
  }
  return false;
}
window.addEventListener('keydown', (event) => {
  if (!(event.ctrlKey || event.metaKey) || event.altKey || event.shiftKey) return;
  if (String(event.key || '').toLowerCase() !== 'a' && event.code !== 'KeyA') return;
  if (isEditableSelectAllElement(event.target) || isEditableSelectAllElement(document.activeElement)) return;
  event.preventDefault();
}, { capture: true });
