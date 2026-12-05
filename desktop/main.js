const { app, BrowserWindow, Menu, ipcMain, dialog, shell, clipboard, nativeImage } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const { normalizePrinterMappings, validatePrinterMappings } = require('./printer-profiles');
const { isTrustedSender: isTrustedWebContentsSender } = require('./trusted-sender');
const { loadUrlWithSetupFallback } = require('./navigation');
const { PRINT_CHROMIUM_SWITCHES, DEFAULT_PRINT_OPTIONS, normalizePrintOptions, validatePrintOptions, buildWebContentsPrintOptions, PRINT_BUNDLED_FONT_STACK, PRINT_STROKE_CSS, WAIT_FONTS_SCRIPT, bundledFontFaceCss } = require('./print-options');
const { validateNativeLayout, buildNativeJob, runNativePrint } = require('./native-print');
const childProcess = require('child_process');
const os = require('os');
const crypto = require('crypto');

// v2.1.20：打印始终走 GDI/EMF 矢量路径，仅含透明度的区域才光栅化（见 print-options.js）
for (const [name, value] of Object.entries(PRINT_CHROMIUM_SWITCHES)) app.commandLine.appendSwitch(name, value);

const store = new Store({
  defaults: {
    serverUrl: '',
    lastPrinter: '',
    printerMappings: { A4: '', NEEDLE: '', RECEIPT: '', LABEL: '' },
    windowBounds: { width: 1366, height: 840 },
    printOptions: { ...DEFAULT_PRINT_OPTIONS },
  },
});

let mainWindow = null;
let trustedOrigin = null;
let navigationGeneration = 0;
const SERVER_NAVIGATION_TIMEOUT_MS = 15_000;
const setupFilePath = path.join(__dirname, 'setup.html');

function parseServerUrl(value) {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('服务器地址无效');
  let u;
  try { u = new URL(value.trim()); } catch { throw new Error('请输入有效的 HTTP(S) 服务器地址'); }
  if (!['http:', 'https:'].includes(u.protocol) || u.username || u.password || u.search || u.hash || u.origin === 'null') {
    throw new Error('仅允许不含账号、密码、查询参数或片段的 HTTP(S) 地址');
  }
  if (u.pathname !== '/' && u.pathname !== '') throw new Error('服务器地址不能包含路径');
  return u;
}
function isTrustedSender(event) { return isTrustedWebContentsSender(event, trustedOrigin, setupFilePath); }
function assertTrusted(event) { if (!isTrustedSender(event)) throw new Error('拒绝来自不可信页面的调用'); }
function loadSetupPage() {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve();
  navigationGeneration += 1;
  return mainWindow.loadFile(setupFilePath);
}
function loadServerPage(url) {
  if (!mainWindow || mainWindow.isDestroyed()) return Promise.resolve();
  const targetWindow = mainWindow;
  const generation = ++navigationGeneration;
  return loadUrlWithSetupFallback(
    targetWindow,
    url,
    setupFilePath,
    SERVER_NAVIGATION_TIMEOUT_MS,
    () => mainWindow === targetWindow && generation === navigationGeneration,
  );
}
function boundedNumber(v, fallback, min, max) { const n = Number(v ?? fallback); if (!Number.isFinite(n) || n < min || n > max) throw new Error('打印尺寸或份数超出允许范围'); return n; }
function safeHtml(html) {
  if (typeof html !== 'string' || html.length > 8 * 1024 * 1024) throw new Error('HTML 内容无效或过大');
  if (/<\s*(script|style|iframe|object|embed|base|form)\b|\bon[a-z]+\s*=|\sstyle\s*=|javascript\s*:/i.test(html)) throw new Error('拒绝包含可执行内容或 inline styles 的打印数据');
  return html;
}
const safeCssProperties = new Set('align-content align-items align-self background-color background-image background-position background-repeat background-size border border-bottom border-bottom-color border-bottom-left-radius border-bottom-right-radius border-bottom-style border-bottom-width border-collapse border-color border-left border-left-color border-left-style border-left-width border-radius border-right border-right-color border-right-style border-right-width border-style border-top border-top-color border-top-left-radius border-top-right-radius border-top-style border-top-width border-width box-shadow box-sizing bottom color cursor display flex flex-basis flex-direction flex-grow flex-shrink flex-wrap font-family font-size font-style font-variant font-weight gap height justify-content left letter-spacing line-height margin margin-bottom margin-left margin-right margin-top max-height max-width min-height min-width object-fit object-position opacity overflow overflow-wrap overflow-x overflow-y padding padding-bottom padding-left padding-right padding-top pointer-events position right row-gap table-layout text-align text-decoration text-decoration-line text-overflow text-transform top transform transform-origin vertical-align white-space width word-break z-index'.split(/\s+/));
function safeCss(css) {
  if (typeof css !== 'string' || css.length > 1024 * 1024) throw new Error('打印 CSS 无效或过大');
  const pattern = /\.jh-pdf-(\d{1,6})\s*\{([^{}]*)\}/gi;
  const rules = new Map();
  let offset = 0;
  let match;
  while ((match = pattern.exec(css)) !== null) {
    if (css.slice(offset, match.index).trim()) throw new Error('打印 CSS 选择器无效');
    offset = pattern.lastIndex;
    const className = `jh-pdf-${Number(match[1])}`;
    const declarations = new Map();
    for (const part of match[2].split(';')) {
      if (!part.trim()) continue;
      const index = part.indexOf(':');
      if (index < 1) throw new Error('打印 CSS 声明无效');
      const property = part.slice(0, index).trim().toLowerCase();
      const raw = part.slice(index + 1).trim();
      if (!safeCssProperties.has(property) || !raw.endsWith('!important')) throw new Error('打印 CSS 属性不允许');
      const value = raw.slice(0, -10).trim();
      if (!value || value.length > 512 || !/^[\p{L}\p{N}\s"'#(),.%/+_-]+$/u.test(value) || /\b(?:url|expression|javascript|var|env)\s*\(/i.test(value)) throw new Error('打印 CSS 值不允许');
      declarations.set(property, value);
    }
    if (!declarations.size) continue;
    const normalized = Array.from(declarations.entries()).sort(([a], [b]) => a.localeCompare(b));
    const rule = `.${className}{${normalized.map(([property, value]) => `${property}:${value}!important`).join(';')}}`;
    const previous = rules.get(className);
    if (previous && previous !== rule) throw new Error('打印 CSS 类规则冲突');
    rules.set(className, rule);
  }
  if (css.slice(offset).trim()) throw new Error('打印 CSS 选择器无效');
  return Array.from(rules.values()).join('\n');
}
function safePng(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 32 * 1024 * 1024 || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(dataUrl)) throw new Error('仅允许不超过 24MB 的 PNG 图片');
  return dataUrl;
}

function createWindow() {
  const bounds = store.get('windowBounds');
  mainWindow = new BrowserWindow({
    width: bounds.width || 1366,
    height: bounds.height || 840,
    minWidth: 1024,
    minHeight: 680,
    title: '嘉恒进销存',
    backgroundColor: '#0d2247',
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on('resize', () => {
    if (!mainWindow || mainWindow.isMaximized()) return;
    const [width, height] = mainWindow.getSize();
    store.set('windowBounds', { width, height });
  });

  const menu = Menu.buildFromTemplate([
    {
      label: '系统',
      submenu: [
        {
          label: '切换服务器地址',
          click: () => loadSetupPage(),
        },
        { label: '刷新页面', accelerator: 'F5', click: () => mainWindow.webContents.reload() },
        { type: 'separator' },
        { label: '退出', accelerator: 'Alt+F4', role: 'quit' },
      ],
    },
    {
      label: '视图',
      submenu: [
        { label: '放大', accelerator: 'Ctrl+=', role: 'zoomIn' },
        { label: '缩小', accelerator: 'Ctrl+-', role: 'zoomOut' },
        { label: '重置缩放', accelerator: 'Ctrl+0', role: 'resetZoom' },
      ],
    },
  ]);
  Menu.setApplicationMenu(menu);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('will-navigate', (event, target) => {
    let allowed = false;
    try { const u = new URL(target); allowed = (u.protocol === 'file:' && path.resolve(decodeURIComponent(u.pathname)) === path.resolve(path.join(__dirname, 'setup.html')))
      || (!!trustedOrigin && u.origin === trustedOrigin); } catch {}
    if (!allowed) event.preventDefault();
  });

  const savedUrl = store.get('serverUrl');
  if (savedUrl) {
    try { trustedOrigin = parseServerUrl(savedUrl).origin; } catch { store.set('serverUrl', ''); return loadSetupPage(); }
    loadServerPage(savedUrl).catch(() => loadSetupPage());
  } else {
    loadSetupPage();
  }
}

ipcMain.handle('get-server-url', (event) => { assertTrusted(event); return store.get('serverUrl'); });

ipcMain.handle('return-to-server', async (event) => {
  assertTrusted(event);
  const savedUrl = store.get('serverUrl');
  if (!savedUrl) return false;
  const parsed = parseServerUrl(savedUrl);
  trustedOrigin = parsed.origin;
  await loadServerPage(parsed.origin);
  return true;
});

ipcMain.handle('save-server-url', async (event, url) => {
  assertTrusted(event);
  const parsed = parseServerUrl(url);
  const cleaned = parsed.origin;
  trustedOrigin = parsed.origin;
  store.set('serverUrl', cleaned);
  if (mainWindow) {
    await loadServerPage(cleaned);
  }
  return cleaned;
});

ipcMain.handle('quit-app', (event) => {
  assertTrusted(event);
  app.quit();
  return true;
});

/**
 * 获取 Windows 系统已安装的所有打印机列表（如 Jolimark FP-630KII Pro）
 */
ipcMain.handle('get-printers', async (event) => {
  assertTrusted(event);
  if (!mainWindow) return { printers: [], lastPrinter: '' };
  const printers = await mainWindow.webContents.getPrintersAsync();
  return {
    printers: printers.map((p) => ({
      name: p.name,
      displayName: p.displayName || p.name,
      isDefault: Boolean(p.isDefault),
    })),
    lastPrinter: store.get('lastPrinter') || '',
    printerMappings: normalizePrinterMappings(store.get('printerMappings')),
  };
});

ipcMain.handle('get-print-options', async (event) => {
  assertTrusted(event);
  return { ok: true, appVersion: app.getVersion(), printOptions: normalizePrintOptions(store.get('printOptions')), nativeAvailable: process.platform === 'win32' };
});

ipcMain.handle('save-print-options', async (event, options) => {
  assertTrusted(event);
  const normalized = validatePrintOptions(options);
  store.set('printOptions', normalized);
  return { ok: true, printOptions: normalized };
});

ipcMain.handle('save-printer-mappings', async (event, mappings) => {
  assertTrusted(event);
  if (!mainWindow || mainWindow.isDestroyed()) throw new Error('打印机列表暂不可用，请稍后重试');
  const printers = await mainWindow.webContents.getPrintersAsync();
  const availableNames = printers.map((printer) => printer.name);
  const normalized = validatePrinterMappings(mappings, availableNames);
  store.set('printerMappings', normalized);
  return { ok: true, printerMappings: normalized };
});

/**
 * 每页单据容器按毫米精确定尺寸（快照中为计算后的像素值），保证每个 .erp-print-sheet 恰好一页：
 * 二等分 241×139.7mm（9.5in×5.5in）连续打印多页不累计误差。与服务器 src/lib/print-layout.ts printSheetSizeCss 一致。
 */
function cssMm(value) {
  return `${Math.round(Number(value) * 1000) / 1000}mm`;
}
function printSheetSizeCss(widthMm, heightMm) {
  const w = cssMm(widthMm);
  const h = cssMm(heightMm);
  return `.erp-print-sheet { width: ${w} !important; height: ${h} !important; min-height: ${h} !important; max-height: ${h} !important; transform: none !important; } #erp-print-area { transform: none !important; }`;
}

// v2.1.19：针式打印清晰输出（与 src/lib/print-layout.ts PRINT_CRISP_CSS 保持一致）。
// 半透明（表头 rgba 底色 / 印章 opacity / 阴影）会让 Windows 打印管线把整片区域拍平成灰阶位图，
// 针式驱动再半色调抖动 → 字形掉点、像高速草稿；这里强制纯黑、无透明、无背景、无变换，文字保持矢量。
const PRINT_CRISP_CSS = `
html, body { background: #fff !important; color: #000 !important; }
#erp-print-area, #erp-print-area * { color: #000 !important; opacity: 1 !important; filter: none !important; backdrop-filter: none !important; mix-blend-mode: normal !important; text-shadow: none !important; box-shadow: none !important; transform: none !important; will-change: auto !important; -webkit-print-color-adjust: economy !important; print-color-adjust: economy !important; -webkit-font-smoothing: none !important; font-smooth: never !important; text-rendering: geometricPrecision !important; }
#erp-print-area *:not(img) { border-color: #000 !important; background-color: transparent !important; background-image: none !important; }
#erp-print-area { background: transparent !important; }
${PRINT_STROKE_CSS}
`;

const BUNDLED_FONT_PATH = path.join(__dirname, 'fonts', 'jh-print-sans.woff2');

/**
 * v2.1.21：打印文档写入临时 HTML 文件再 loadFile（内联 3MB 字体后 data: URL 会超过 Chromium 2MB URL 上限），
 * 等字体真正就绪后才调用 print / printToPDF。返回 { fontReady, cleanup }。
 */
async function loadPrintDocument(win, fullDoc) {
  const tmpPath = path.join(os.tmpdir(), `jh-erp-print-${crypto.randomUUID()}.html`);
  fs.writeFileSync(tmpPath, fullDoc, 'utf8');
  const cleanup = () => { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } };
  try {
    await win.loadFile(tmpPath);
    let fontReady = false;
    try {
      fontReady = Boolean(await Promise.race([
        win.webContents.executeJavaScript(WAIT_FONTS_SCRIPT, true),
        new Promise((r) => setTimeout(() => r(false), 8000)),
      ]));
    } catch { fontReady = false; }
    // 图片解码 / 合成留一点余量
    await new Promise((r) => setTimeout(r, 150));
    return { fontReady, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}

/**
 * 专用针式/A4 精确毫米打印引擎：
 * 使用隐藏离屏窗口加载纯单据 HTML，并以微米 (mm * 1000) + landscape:false 直发 Windows 打印驱动，
 * 彻底避免 Chromium 把 241mm × 139.7mm 自动旋转 90° 的问题！
 */
ipcMain.handle('print-html', async (event, payload) => {
  assertTrusted(event);
  const {
    html,
    styleCss = '',
    deviceName = '',
    copies = 1,
    widthMm = 241,
    heightMm = 139.7,
    landscape = false,
    silent = true,
  } = payload || {};

  safeHtml(html);
  const safeStyleCss = safeCss(styleCss);
  const safeWidth = boundedNumber(widthMm, 241, 50, 500);
  const safeHeight = boundedNumber(heightMm, 139.7, 50, 1000);
  const safeCopies = boundedNumber(copies, 1, 1, 20);
  if (deviceName && (typeof deviceName !== 'string' || deviceName.length > 256)) throw new Error('打印机名称无效');
  if (!html) return { ok: false, error: '打印内容为空' };
  if (deviceName) store.set('lastPrinter', deviceName);

  const printWin = new BrowserWindow({
    show: false,
    width: Math.ceil(safeWidth * 3.78),
    height: Math.ceil(safeHeight * 3.78),
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
    },
  });

  let cleanupDoc = null;
  try {
    const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    ${bundledFontFaceCss(fs, BUNDLED_FONT_PATH)}
    ${safeStyleCss}
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: ${PRINT_BUNDLED_FONT_STACK}; }
    @page { margin: 0; }
    .tractor-holes-deco { display: none !important; }
    #erp-print-area { display: block !important; height: auto !important; gap: 0 !important; }
    .erp-print-sheet { position: relative !important; display: block !important; overflow: hidden !important; box-shadow: none !important; border: none !important; margin: 0 !important; page-break-after: auto !important; break-after: auto !important; page-break-inside: avoid !important; break-inside: avoid !important; }
    .erp-print-sheet:not(:last-child) { page-break-after: always !important; break-after: page !important; }
    ${printSheetSizeCss(safeWidth, safeHeight)}
    ${PRINT_CRISP_CSS}
  </style>
</head>
<body>${html}</body>
</html>`;

    // v2.1.21：临时文件 + 等待内置字体就绪（document.fonts）后再打印
    const loaded = await loadPrintDocument(printWin, fullDoc);
    cleanupDoc = loaded.cleanup;

    const result = await new Promise((resolve) => {
      printWin.webContents.print(
        // v2.1.20：printBackground:false、color 按 打印模式（默认黑白）、scaleFactor 100、微米纸张、可选 dpi
        buildWebContentsPrintOptions(
          { silent, deviceName, copies: safeCopies, landscape, widthMm: safeWidth, heightMm: safeHeight },
          store.get('printOptions'),
        ),
        (success, failureReason) => {
          if (!success && failureReason && failureReason !== 'cancelled') {
            dialog.showErrorBox('打印失败', failureReason);
          }
          resolve({ ok: success, error: failureReason || null, fontReady: loaded.fontReady });
        }
      );
    });

    return result;
  } finally {
    if (cleanupDoc) cleanupDoc();
    if (!printWin.isDestroyed()) printWin.close();
  }
});

/**
 * v2.1.21 Windows 原生（GDI）打印：网页传来按模板展开的毫米坐标绘制指令（src/lib/print-native-layout.ts），
 * 由 native/JhGdiPrint.cs 在打印机 DC 上用 ExtTextOutW 输出真实文字。失败时返回错误，网页提示后改走 Chromium（print-html）。
 */
ipcMain.handle('print-native', async (event, payload) => {
  assertTrusted(event);
  const { layout, deviceName = '', copies = 1, docName = '' } = payload || {};
  if (deviceName && (typeof deviceName !== 'string' || deviceName.length > 256)) throw new Error('打印机名称无效');
  const safeLayout = validateNativeLayout(layout);
  const safeCopies = boundedNumber(copies, 1, 1, 20);
  if (deviceName) store.set('lastPrinter', deviceName);
  const job = buildNativeJob({
    layout: safeLayout,
    deviceName,
    copies: safeCopies,
    widthMm: safeLayout.widthMm,
    heightMm: safeLayout.heightMm,
    printOptions: normalizePrintOptions(store.get('printOptions')),
    docName: typeof docName === 'string' ? docName.slice(0, 120) : '',
  });
  try {
    return await runNativePrint(job, { fs, childProcess, workDir: path.join(app.getPath('userData'), 'native-print') });
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

/**
 * Windows 客户端原生矢量 PDF 导出（文字可选、无锯齿、精确毫米纸张尺寸）
 */
ipcMain.handle('export-pdf', async (event, payload) => {
  assertTrusted(event);
  const { html, styleCss = '', filename = '单据.pdf', widthMm = 210, heightMm = 297 } = payload || {};
  safeHtml(html);
  const safeStyleCss = safeCss(styleCss);
  const safeWidth = boundedNumber(widthMm, 210, 50, 500);
  const safeHeight = boundedNumber(heightMm, 297, 50, 1000);
  if (typeof filename !== 'string' || filename.length > 128 || /[\\/:*?\"<>|]/.test(filename)) throw new Error('文件名无效');
  if (!html) return { ok: false, error: '导出内容为空' };

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: '导出单据 PDF',
    defaultPath: filename.endsWith('.pdf') ? filename : `${filename}.pdf`,
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { ok: false, error: 'cancelled' };

  const pdfWin = new BrowserWindow({
    show: false,
    width: Math.ceil(safeWidth * 3.78),
    height: Math.ceil(safeHeight * 3.78),
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true },
  });

  let cleanupPdfDoc = null;
  try {
    const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <style>
    ${bundledFontFaceCss(fs, BUNDLED_FONT_PATH)}
    ${safeStyleCss}
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: ${PRINT_BUNDLED_FONT_STACK}; }
    @page { margin: 0; }
    .tractor-holes-deco { display: none !important; }
    #erp-print-area { display: block !important; height: auto !important; gap: 0 !important; }
    .erp-print-sheet { position: relative !important; display: block !important; overflow: hidden !important; box-shadow: none !important; border: none !important; margin: 0 !important; page-break-after: auto !important; break-after: auto !important; page-break-inside: avoid !important; break-inside: avoid !important; }
    .erp-print-sheet:not(:last-child) { page-break-after: always !important; break-after: page !important; }
    ${printSheetSizeCss(safeWidth, safeHeight)}
  </style>
</head>
<body>${html}</body>
</html>`;
    const loaded = await loadPrintDocument(pdfWin, fullDoc);
    cleanupPdfDoc = loaded.cleanup;
    const pdfBuf = await pdfWin.webContents.printToPDF({
      printBackground: true,
      margins: { marginType: 'none' },
      pageSize: {
        width: safeWidth / 25.4,
        height: safeHeight / 25.4,
      },
    });
    fs.writeFileSync(filePath, pdfBuf);
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    if (cleanupPdfDoc) cleanupPdfDoc();
    if (!pdfWin.isDestroyed()) pdfWin.close();
  }
});


/**
 * Windows 客户端直接将 PNG 图片写入系统剪贴板（HTTP/HTTPS 均支持直接 Ctrl+V 粘贴到微信）
 */
ipcMain.handle('copy-image-png', async (event, dataUrl) => {
  assertTrusted(event);
  try {
    safePng(dataUrl);
    const img = nativeImage.createFromDataURL(dataUrl);
    clipboard.writeImage(img);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

/**
 * Windows 客户端弹出目录选择框保存 PNG 图片
 */
ipcMain.handle('save-image-png', async (event, payload) => {
  assertTrusted(event);
  try {
    const { dataUrl, filename = '单据.png' } = payload || {};
    safePng(dataUrl);
    if (typeof filename !== 'string' || filename.length > 128 || /[\\/:*?\"<>|]/.test(filename)) throw new Error('文件名无效');
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出单据图片 (PNG)',
      defaultPath: filename.endsWith('.png') ? filename : `${filename}.png`,
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'cancelled' };
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

app.whenReady().then(() => {
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
