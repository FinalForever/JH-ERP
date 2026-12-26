const { app, BrowserWindow, Menu, ipcMain, dialog, shell, clipboard, nativeImage, safeStorage, session, net } = require('electron');
const path = require('path');
const fs = require('fs');
const Store = require('electron-store');
const { normalizePrinterMappings, validatePrinterMappings } = require('./printer-profiles');
const { isSetupFileUrl, isTrustedSender: isTrustedWebContentsSender } = require('./trusted-sender');
const { loadUrlWithSetupFallback } = require('./navigation');
const { PRINT_SANDBOX_PARTITION, PRINT_SANDBOX_CSP, hardenPrintHtml, isAllowedPrintSandboxRequest } = require('./print-sandbox');
const { PRINT_CHROMIUM_SWITCHES, DEFAULT_PRINT_OPTIONS, normalizePrintOptions, validatePrintOptions, buildWebContentsPrintOptions, PRINT_BUNDLED_FONT_STACK, PRINT_STROKE_CSS, WAIT_FONTS_SCRIPT, bundledFontFaceCss, resolveDesktopPrintFontStack, shouldInjectBundledFont } = require('./print-options');
const { validateNativeLayout, buildNativeJob, runNativePrint } = require('./native-print');
const childProcess = require('child_process');
const os = require('os');
const crypto = require('crypto');
const { normalizeIdleLockConfig, normalizeIdleMinutes, hashPin, verifyPin, verifyHelloRegistration, verifyHelloAssertion, accountKey } = require('./idle-lock');

// v2.1.20：打印始终走 GDI/EMF 矢量路径，仅含透明度的区域才光栅化（见 print-options.js）
for (const [name, value] of Object.entries(PRINT_CHROMIUM_SWITCHES)) app.commandLine.appendSwitch(name, value);

const store = new Store({
  defaults: {
    serverUrl: '',
    lastPrinter: '',
    printerMappings: { A4: '', NEEDLE: '', RECEIPT: '', LABEL: '' },
    windowBounds: { width: 1366, height: 840 },
    printOptions: { ...DEFAULT_PRINT_OPTIONS },
    idleLockConfigEncrypted: '',
    // v2.1.93：原生打印 DLL 编译缓存的 SHA-256 锚点（safeStorage 加密），键是随包源码哈希。
    nativePrintTrustEncrypted: '',
    // v2.1.93：锁定态 / PIN 失败计数已迁入 idleLockConfigEncrypted（safeStorage 加密），
    // 这里只保留「开关」作为一致性对照用的明文影子字段。
    idleLockEnabled: false,
  },
});

let mainWindow = null;
let trustedOrigin = null;
let printSandboxConfigured = false;
let navigationGeneration = 0;
const SERVER_NAVIGATION_TIMEOUT_MS = 15_000;
const setupFilePath = path.join(__dirname, 'setup.html');
const IDLE_LOCK_TICK_MS = 1000;
const HELLO_CHALLENGE_TTL_MS = 60_000;
let idleLockConfig = normalizeIdleLockConfig(null);
let idleLockStorageCorrupt = false;
let idleLockEnabled = false;
let isIdleLocked = false;
let idleLockUiReady = false;
let lastIdleActivityAt = Date.now();
let helloChallenge = null;
let idleLockTimer = null;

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
/**
 * v2.1.99：只接受本机 setup.html 主框架的调用。
 * `save-server-url` 是决定「客户端信任哪个源」的入口，旧代码只做 assertTrusted——
 * 而 assertTrusted 把当前服务器页面也算可信，于是服务器页面（被注入/被劫持时）自己就能
 * 把 serverUrl 改到任意主机，下一次启动就加载那个源；只有在客户端自己的设置页里才应该能改。
 */
function assertSetupPage(event) {
  if (!event?.senderFrame || event.senderFrame !== event.sender?.mainFrame) throw new Error('拒绝来自不可信页面的调用');
  if (!isSetupFileUrl(event.senderFrame.url, setupFilePath)) throw new Error('拒绝来自不可信页面的调用');
}
/**
 * v2.1.93：锁定态下禁止一切业务/打印/导出/剪贴板/分块 ZIP 调用。
 * 旧代码只在「切换服务器、改锁设置」等少数入口判 isIdleLocked，页面脚本在锁屏后仍可打印、
 * 导出 PDF、写剪贴板、往临时 ZIP 里追加数据。
 */
function assertClientUnlocked() {
  if (isIdleLocked) throw new Error('客户端已锁定，请先解锁后再继续操作');
}
function readIdleLockConfig() {
  const enabledFlag = Boolean(store.get('idleLockEnabled'));
  const encrypted = store.get('idleLockConfigEncrypted');
  if (!encrypted) {
    // v2.1.93：明文开关还开着、密文却不见了 → 加密存储被破坏（旧版残留/文件被删改）。
    // 这种状态下不知道真实设置，一律按「已启用且已锁定」处理，让用户重新验证身份。
    idleLockStorageCorrupt = enabledFlag;
    idleLockConfig = normalizeIdleLockConfig({ enabled: enabledFlag, locked: enabledFlag });
    idleLockEnabled = idleLockConfig.enabled;
    return idleLockConfig;
  }
  try {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 安全存储不可用');
    const decrypted = normalizeIdleLockConfig(JSON.parse(safeStorage.decryptString(Buffer.from(encrypted, 'base64'))));
    if (decrypted.enabled !== enabledFlag) {
      // 明文开关与密文不一致（写入中断或被手工改动）：取更严格的一侧，并默认进入锁定态。
      idleLockStorageCorrupt = true;
      idleLockConfig = normalizeIdleLockConfig({ ...decrypted, enabled: decrypted.enabled || enabledFlag, locked: true });
    } else {
      idleLockStorageCorrupt = false;
      idleLockConfig = decrypted;
    }
    idleLockEnabled = idleLockConfig.enabled;
  } catch {
    idleLockStorageCorrupt = true;
    // 解不开就不知道真实状态：只能按「原本开着锁 → 现在锁定」处理，绝不静默放行。
    idleLockConfig = normalizeIdleLockConfig({ enabled: enabledFlag, locked: enabledFlag });
    // v2.1.93：这里必须同步刷新模块级开关。旧代码漏了这一句，`idleLockEnabled` 停在上一次的旧值
    // （启动时是 false），密文损坏/被篡改后 `app.whenReady` 算出 isIdleLocked=false、闲置定时器也直接 return，
    // 整条开机闲置锁被绕过。
    idleLockEnabled = idleLockConfig.enabled;
  }
  return idleLockConfig;
}
function persistIdleLockConfig(next) {
  if (!safeStorage.isEncryptionAvailable()) throw new Error('Windows 系统安全存储不可用，未保存安全设置');
  const config = normalizeIdleLockConfig(next);
  store.set('idleLockConfigEncrypted', safeStorage.encryptString(JSON.stringify(config)).toString('base64'));
  store.set('idleLockEnabled', config.enabled);
  idleLockConfig = config;
  idleLockEnabled = config.enabled;
  idleLockStorageCorrupt = false;
  return config;
}
/**
 * v2.1.93：原生打印 DLL 编译缓存的可信锚点。
 * 旧版把期望哈希写在 userData 下的 JhGdiPrint.dll.sha256，与 DLL 同目录同权限，
 * 能换 DLL 的人也能把 stamp 改成匹配值，哈希校验等于没有，任意 DLL 会被 Add-Type 加载进客户端进程。
 * 现在锚点存在 safeStorage（DPAPI，绑当前 Windows 账户），只由主进程读写，并通过 ps1 参数下发。
 */
function readNativePrintTrust() {
  const blob = store.get('nativePrintTrustEncrypted');
  if (!blob) return {};
  try {
    if (!safeStorage.isEncryptionAvailable()) return {};
    const parsed = JSON.parse(safeStorage.decryptString(Buffer.from(String(blob), 'base64')));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    return parsed;
  } catch { return {}; }
}
const nativePrintTrust = {
  get(sourceHash) {
    if (typeof sourceHash !== 'string') return null;
    const value = readNativePrintTrust()[sourceHash];
    return typeof value === 'string' ? value : null;
  },
  set(sourceHash, dllHash) {
    if (typeof sourceHash !== 'string' || !/^[0-9a-f]{16}$/.test(sourceHash)) return;
    if (typeof dllHash !== 'string' || !/^[0-9a-f]{64}$/.test(dllHash)) return;
    if (!safeStorage.isEncryptionAvailable()) return;
    const map = readNativePrintTrust();
    map[sourceHash] = dllHash;
    // 只保留最近 8 个源码版本的锚点，避免配置文件无限变大
    const keys = Object.keys(map);
    while (keys.length > 8) { const oldest = keys.shift(); if (oldest) delete map[oldest]; }
    store.set('nativePrintTrustEncrypted', safeStorage.encryptString(JSON.stringify(map)).toString('base64'));
  },
};
function trustedServerDetails(event) {
  assertTrusted(event);
  const url = new URL(event.senderFrame.url);
  if (!trustedOrigin || url.origin !== trustedOrigin) throw new Error('该操作仅允许在当前账套服务器页面使用');
  const isLoopback = ['localhost', '127.0.0.1', '[::1]'].includes(url.hostname.toLowerCase());
  const secure = url.protocol === 'https:' || (url.protocol === 'http:' && isLoopback);
  return { url, origin: url.origin, rpId: url.hostname.toLowerCase(), secure };
}
function idleLockStatus(event) {
  const config = readIdleLockConfig();
  let details = null;
  try { details = trustedServerDetails(event); } catch { /* Setup screen has no WebAuthn origin. */ }
  const credential = config.helloCredential;
  const hasHello = Boolean(credential && details?.secure && credential.origin === details.origin && credential.rpId === details.rpId
    && credential.accountKey === accountKey(config.account, config.username));
  return {
    supported: process.platform === 'win32',
    platform: process.platform,
    enabled: idleLockEnabled,
    idleMinutes: config.idleMinutes,
    hasPin: Boolean(config.pin),
    hasHello,
    helloSupported: process.platform === 'win32' && Boolean(details?.secure && details?.rpId && /^[A-Za-z0-9.-]{1,253}$/.test(details.rpId)),
    locked: isIdleLocked,
    storageNeedsRepair: idleLockStorageCorrupt,
  };
}
function setIdleLockLocked(locked) {
  isIdleLocked = Boolean(locked);
  idleLockUiReady = false;
  // v2.1.93：锁定态写进 safeStorage 加密配置（不再明文落盘，改配置文件也无法解锁）
  try {
    persistIdleLockConfig({ ...readIdleLockConfig(), locked: isIdleLocked });
  } catch (error) {
    console.warn('[ERP][IDLE-LOCK] 锁定状态无法写入系统安全存储：', error && error.message ? error.message : error);
  }
  lastIdleActivityAt = Date.now();
  if (!mainWindow || mainWindow.isDestroyed()) return;
  if (isIdleLocked) {
    mainWindow.hide();
    if (!mainWindow.webContents.isLoading()) mainWindow.webContents.send('desktop-idle-lock-state', { locked: true });
    return;
  }
  mainWindow.webContents.send('desktop-idle-lock-state', { locked: false });
  mainWindow.show();
  mainWindow.focus();
}
function completeIdleUnlock(extraConfigPatch = null) {
  isIdleLocked = false;
  idleLockUiReady = false;
  lastIdleActivityAt = Date.now();
  try {
    persistIdleLockConfig({
      ...readIdleLockConfig(),
      ...(extraConfigPatch && typeof extraConfigPatch === 'object' ? extraConfigPatch : {}),
      locked: false,
      pinFailures: 0,
      pinLockUntil: 0,
    });
  } catch (error) {
    console.warn('[ERP][IDLE-LOCK] 清除 PIN 失败计数失败：', error && error.message ? error.message : error);
  }
  if (!mainWindow || mainWindow.isDestroyed()) return;
  mainWindow.webContents.send('desktop-idle-lock-state', { locked: false });
  mainWindow.show();
  mainWindow.focus();
}
function currentHelloChallenge(event, purpose) {
  if (process.platform !== 'win32') throw new Error('Windows Hello 仅支持 Windows 客户端');
  const details = trustedServerDetails(event);
  if (!details.secure) throw new Error('Windows Hello 需要 HTTPS 服务器地址（或本机 localhost）');
  const config = readIdleLockConfig();
  if (!config.account || !config.username) throw new Error('请先登录账套后再设置 Windows Hello');
  const challenge = crypto.randomBytes(32).toString('base64url');
  helloChallenge = { purpose, challenge, origin: details.origin, rpId: details.rpId, expiresAt: Date.now() + HELLO_CHALLENGE_TTL_MS };
  return { challenge, origin: details.origin, rpId: details.rpId };
}
function assertPendingHelloChallenge(purpose, details) {
  const pending = helloChallenge;
  // v2.1.93：取出即作废——验证失败也不能保留同一个挑战给下一次重放，必须重新获取。
  helloChallenge = null;
  if (!pending || pending.purpose !== purpose || pending.expiresAt < Date.now()
    || pending.origin !== details.origin || pending.rpId !== details.rpId) throw new Error('Windows Hello 挑战已过期或服务器地址已变化，请重试');
  return pending;
}
async function verifyDesktopAccountPassword(password) {
  if (typeof password !== 'string' || password.length < 1 || password.length > 128) return { ok: false, error: '请输入有效的账套登录密码' };
  const config = readIdleLockConfig();
  if (!config.account || !config.username) return { ok: false, error: '无法确定当前账套账号，请重新登录后再试' };
  let server;
  try { server = parseServerUrl(store.get('serverUrl')); }
  catch { return { ok: false, error: '服务器地址无效，无法验证密码' }; }
  // Only attach this origin's authenticated session cookie to the configured,
  // currently trusted server. Never forward cookies across origins.
  if (!trustedOrigin || server.origin !== trustedOrigin) return { ok: false, error: '服务器地址已变化，请重新加载后重试' };
  const unlockUrl = new URL('/api/auth/desktop-unlock', server);
  if (unlockUrl.origin !== server.origin) return { ok: false, error: '服务器地址无效，无法验证密码' };
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 10_000);
  try {
    const session = mainWindow?.webContents?.session;
    if (!session?.cookies?.get) return { ok: false, error: '无法读取当前登录会话，请重新登录后重试' };
    const cookies = await session.cookies.get({ url: server.origin, name: 'erp_session' });
    const sessionCookie = cookies.find((cookie) => cookie.name === 'erp_session' && typeof cookie.value === 'string' && cookie.value.length > 0);
    if (!sessionCookie) return { ok: false, error: '当前登录会话已失效，请重新登录后重试' };
    const fetchImpl = net && typeof net.fetch === 'function' ? net.fetch.bind(net) : fetch;
    const response = await fetchImpl(unlockUrl, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'X-JH-Desktop-Client': 'windows-idle-lock',
        Origin: server.origin,
        Cookie: `erp_session=${sessionCookie.value}`,
      },
      body: JSON.stringify({ account: config.account, username: config.username, password }),
      signal: controller.signal,
      // v2.1.93：307/308 会把 POST 的明文密码与 Cookie 原样转发到新地址，
      // 只要服务器被改成外部来源就能截获。禁止跟随任何重定向。
      redirect: 'error',
    });
    const result = await response.json().catch(() => ({}));
    return response.ok && result.verified === true
      ? { ok: true }
      : { ok: false, error: typeof result.error === 'string' ? result.error.slice(0, 180) : '账号或密码错误' };
  } catch {
    return { ok: false, error: '无法连接账套服务器；请使用已设置的本机 PIN/Windows Hello，或恢复网络后重试' };
  } finally {
    clearTimeout(timeout);
  }
}
function startIdleLockTimer() {
  if (idleLockTimer) clearInterval(idleLockTimer);
  idleLockTimer = setInterval(() => {
    if (!idleLockEnabled || isIdleLocked || process.platform !== 'win32' || !mainWindow || mainWindow.isDestroyed()) return;
    try {
      const url = new URL(mainWindow.webContents.getURL());
      if (!trustedOrigin || url.origin !== trustedOrigin) return;
    } catch { return; }
    const threshold = normalizeIdleMinutes(idleLockConfig.idleMinutes, 5) * 60_000;
    if (Date.now() - lastIdleActivityAt >= threshold) setIdleLockLocked(true);
  }, IDLE_LOCK_TICK_MS);
  idleLockTimer.unref?.();
}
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
/**
 * v2.1.93：主窗口默认 session 的权限请求默认拒绝。
 * 业务页面（打印、导出、复制图片）不需要摄像头/麦克风/定位/通知/剪贴板读取；
 * 只放行 Chromium 自己的「清洗后剪贴板写入」（复制图片走 IPC，不依赖它，但无害）。
 */
const DEFAULT_SESSION_ALLOWED_PERMISSIONS = new Set(['clipboard-sanitized-write', 'fullscreen']);
let defaultSessionConfigured = false;
function revealSavedFileInFolder(filePath) {
  if (!filePath || isIdleLocked) return;
  try {
    const normalizedPath = path.normalize(String(filePath));
    if (fs.existsSync(normalizedPath)) {
      shell.showItemInFolder(normalizedPath);
    }
  } catch {}
}

function ensureDefaultSessionPermissions() {
  if (defaultSessionConfigured) return;
  const defaultSession = session.defaultSession;
  if (!defaultSession) return;
  defaultSessionConfigured = true;
  defaultSession.setPermissionRequestHandler((_webContents, permission, callback) => {
    callback(DEFAULT_SESSION_ALLOWED_PERMISSIONS.has(String(permission)));
  });
  defaultSession.setPermissionCheckHandler((_webContents, permission) => DEFAULT_SESSION_ALLOWED_PERMISSIONS.has(String(permission)));
  // v2.2.70：桌面端导出/下载完成后，自动弹出系统文件管理器并高亮选中已下载文件
  defaultSession.on('will-download', (event, item, webContents) => {
    if (isIdleLocked || !mainWindow || mainWindow.isDestroyed() || webContents !== mainWindow.webContents) {
      event.preventDefault();
      return;
    }
    const chain = typeof item.getURLChain === 'function' ? item.getURLChain() : [];
    const urls = Array.isArray(chain) && chain.length > 0
      ? chain.map((u) => String(u || ''))
      : [typeof item.getURL === 'function' ? String(item.getURL() || '') : ''];
    let currentPageOrigin = '';
    try { currentPageOrigin = new URL(mainWindow.webContents.getURL()).origin; } catch {}
    const allAllowed = Boolean(trustedOrigin) && currentPageOrigin === trustedOrigin && urls.length > 0 && urls.every((rawUrl) => {
      if (!rawUrl) return false;
      if (rawUrl.startsWith('data:')) return true;
      if (rawUrl.startsWith('blob:')) {
        if (!trustedOrigin) return false;
        try {
          return new URL(rawUrl.slice(5)).origin === trustedOrigin;
        } catch {
          return false;
        }
      }
      if (!trustedOrigin) return false;
      try {
        return new URL(rawUrl).origin === trustedOrigin;
      } catch {
        return false;
      }
    });
    if (!allAllowed) {
      event.preventDefault();
      return;
    }
    item.once('done', (_doneEvent, state) => {
      if (state !== 'completed') return;
      const savePath = typeof item.getSavePath === 'function' ? item.getSavePath() : '';
      revealSavedFileInFolder(savePath);
    });
  });
}

/**
 * v2.1.91：离屏打印/导出窗口的沙箱（HTML 闸门、CSP、独立 partition + 请求拦截）。
 * 规则与判定都在 `desktop/print-sandbox.js`，这里只把它接到 Electron 上；单测直接测那份纯函数。
 */
function ensurePrintSandboxSession() {
  const sandboxSession = session.fromPartition(PRINT_SANDBOX_PARTITION);
  if (printSandboxConfigured) return sandboxSession;
  printSandboxConfigured = true;
  // 只放行本次写入临时目录的打印 HTML，其余请求（任意本地文件、http(s) 外联）一律取消
  sandboxSession.webRequest.onBeforeRequest((details, callback) => {
    callback({ cancel: !isAllowedPrintSandboxRequest(details.url) });
  });
  // 离屏窗口不需要任何权限（摄像头/定位/剪贴板/通知…），也不允许下载外联
  sandboxSession.setPermissionRequestHandler((_webContents, _permission, callback) => callback(false));
  sandboxSession.on('will-download', (event) => event.preventDefault());
  return sandboxSession;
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
const MAX_DESKTOP_PNG_BYTES = 64 * 1024 * 1024;
function safePng(dataUrl) {
  if (typeof dataUrl !== 'string' || dataUrl.length > 32 * 1024 * 1024 + 'data:image/png;base64,'.length || !/^data:image\/png;base64,[A-Za-z0-9+/]+=*$/.test(dataUrl)) throw new Error('仅允许不超过 24MB 的 PNG 图片');
  return dataUrl;
}
function safePngBytes(value) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array) || value.byteLength < 8 || value.byteLength > MAX_DESKTOP_PNG_BYTES) {
    throw new Error('仅允许不超过 64MB 的 PNG 图片');
  }
  const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (!bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) throw new Error('PNG 图片数据无效');
  return bytes;
}
function safeZipBytes(value) {
  if (!(Buffer.isBuffer(value) || value instanceof Uint8Array) || value.byteLength < 4 || value.byteLength > MAX_DESKTOP_PNG_BYTES) {
    throw new Error('仅允许不超过 64MB 的分段图片 ZIP');
  }
  const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
  if (!bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) throw new Error('ZIP 文件数据无效');
  return bytes;
}
const MAX_DESKTOP_ZIP_TRANSFER_BYTES = 1024 * 1024 * 1024;
const MAX_DESKTOP_ZIP_CHUNK_BYTES = 4 * 1024 * 1024;
const ZIP_TRANSFER_IDLE_TIMEOUT_MS = 5 * 60 * 1000;
const activeZipTransfers = new Map();

function cleanupZipTransferSession(session) {
  if (!session) return;
  if (activeZipTransfers.get(session.transferId) === session) activeZipTransfers.delete(session.transferId);
  if (session.fileDescriptor !== null) {
    try { fs.closeSync(session.fileDescriptor); } catch { /* descriptor may already be closed */ }
    session.fileDescriptor = null;
  }
  try { fs.rmSync(session.directory, { recursive: true, force: true }); } catch { /* best-effort cleanup */ }
}

function expireZipTransferSessions() {
  const cutoff = Date.now() - ZIP_TRANSFER_IDLE_TIMEOUT_MS;
  for (const session of activeZipTransfers.values()) {
    if (session.lastActivityAt < cutoff) cleanupZipTransferSession(session);
  }
}

function validateZipTransferFilename(filename) {
  if (typeof filename !== 'string' || filename.length > 128 || /[\\/:*?"<>|\u0000-\u001f]/.test(filename)) {
    throw new Error('文件名无效');
  }
  return filename.toLowerCase().endsWith('.zip') ? filename : `${filename || '单据'}.zip`;
}

function validateZipTransferFile(filePath, expectedBytes) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile() || stat.size !== expectedBytes || stat.size < 22) throw new Error('ZIP 文件长度校验失败');
  const descriptor = fs.openSync(filePath, 'r');
  try {
    const header = Buffer.alloc(4);
    const endRecord = Buffer.alloc(22);
    if (fs.readSync(descriptor, header, 0, 4, 0) !== 4
        || !header.equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))
        || fs.readSync(descriptor, endRecord, 0, 22, stat.size - 22) !== 22
        || !endRecord.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x05, 0x06]))) {
      throw new Error('ZIP 文件结构校验失败');
    }
  } finally {
    fs.closeSync(descriptor);
  }
}

const zipTransferExpiryTimer = setInterval(expireZipTransferSessions, 60 * 1000);
zipTransferExpiryTimer.unref?.();
app.on('before-quit', () => {
  clearInterval(zipTransferExpiryTimer);
  for (const session of activeZipTransfers.values()) cleanupZipTransferSession(session);
});

function createWindow() {
  const bounds = store.get('windowBounds');
  mainWindow = new BrowserWindow({
    show: !isIdleLocked,
    width: bounds.width || 1366,
    height: bounds.height || 840,
    minWidth: 1024,
    minHeight: 680,
    title: '嘉恒进销存',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: '#0d2247',
    titleBarStyle: 'hidden',
    titleBarOverlay: {
      color: '#0d2247',
      symbolColor: '#e2e8f0',
      height: 44,
    },
    autoHideMenuBar: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    },
  });

  mainWindow.on('resize', () => {
    if (!mainWindow || mainWindow.isDestroyed() || mainWindow.isMaximized()) return;
    const [width, height] = mainWindow.getSize();
    store.set('windowBounds', { width, height });
  });
  // v2.2.14：窗口关闭后清空 mainWindow 引用，并在 F5 刷新 / get-printers 中校验未销毁
  mainWindow.on('closed', () => {
    mainWindow = null;
  });

  const menu = Menu.buildFromTemplate([
    {
      label: '系统',
      submenu: [
        {
          label: '切换服务器地址',
          click: () => { if (!isIdleLocked) loadSetupPage(); },
        },
        { label: '刷新页面', accelerator: 'F5', click: () => { if (!isIdleLocked && mainWindow && !mainWindow.isDestroyed()) { const wc = mainWindow.webContents; void wc.executeJavaScript("try{sessionStorage.setItem('jh-erp-skip-pagehide-logout-until',String(Date.now()+10000))}catch{}").catch(() => {}).finally(() => { if (mainWindow && !mainWindow.isDestroyed()) wc.reload(); }); } } },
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
  mainWindow.setMenuBarVisibility(false);

  mainWindow.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  mainWindow.webContents.on('did-start-loading', () => {
    if (isIdleLocked && mainWindow && !mainWindow.isDestroyed()) {
      idleLockUiReady = false;
      mainWindow.hide();
    }
  });
  mainWindow.webContents.on('did-finish-load', () => {
    if (!mainWindow || mainWindow.isDestroyed()) return;
    if (isIdleLocked) {
      try {
        const loadedUrl = new URL(mainWindow.webContents.getURL());
        if (loadedUrl.origin === trustedOrigin) {
          mainWindow.webContents.send('desktop-idle-lock-state', { locked: true });
        } else if (!isSetupFileUrl(loadedUrl, setupFilePath)) mainWindow.hide();
      } catch { mainWindow.hide(); }
    }
  });
  mainWindow.webContents.on('before-input-event', (event, input) => {
    if (!isIdleLocked || input.type !== 'keyDown') return;
    const key = String(input.key || '').toLowerCase();
    const modifier = Boolean(input.control || input.meta);
    if (key === 'f5' || key === 'f12' || (modifier && key === 'r')
      || (modifier && input.shift && ['i', 'j', 'c'].includes(key))) event.preventDefault();
  });
  mainWindow.webContents.on('will-navigate', (event, target) => {
    let allowed = false;
    try {
      const u = new URL(target);
      // v2.1.91：与 did-finish-load / idle-lock 判断统一走 `isSetupFileUrl`（同一个 file URL 判定函数），
      // 不再在路由回调里另写一份 `path.resolve(decodeURIComponent(u.pathname))`。
      allowed = isSetupFileUrl(u, setupFilePath) || (!!trustedOrigin && u.origin === trustedOrigin);
    } catch {}
    if (!allowed) event.preventDefault();
    if (isIdleLocked && target !== mainWindow.webContents.getURL()) {
      let currentUrl = '';
      try { currentUrl = mainWindow.webContents.getURL(); } catch {}
      const initialServerLoad = currentUrl === 'about:blank' && (() => { try { return new URL(target).origin === trustedOrigin; } catch { return false; } })();
      const setupRetry = (() => { try { return isSetupFileUrl(currentUrl, setupFilePath) && new URL(target).origin === trustedOrigin; } catch { return false; } })();
      if (!initialServerLoad && !setupRetry) event.preventDefault();
    }
  });
  mainWindow.webContents.on('will-redirect', (event, target) => {
    // v2.1.91 第 13 轮：所有状态（含未锁定）均拦截跨源重定向，与 will-navigate 口径一致；
    // 同源 301/302/307 不受影响。trustedOrigin 未设定（setup 阶段）时 origin 必不相等，
    // 重定向一律拒绝，setup 本地页流程不依赖 HTTP 重定向。
    try {
      if (new URL(target).origin !== trustedOrigin) event.preventDefault();
    } catch { event.preventDefault(); }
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

ipcMain.handle('open-server-setup', (event) => {
  assertTrusted(event);
  assertClientUnlocked();
  loadSetupPage();
  return true;
});

ipcMain.handle('reload-window', async (event) => {
  assertTrusted(event);
  assertClientUnlocked();
  if (mainWindow && !mainWindow.isDestroyed()) {
    const wc = mainWindow.webContents;
    await wc.executeJavaScript("try{sessionStorage.setItem('jh-erp-skip-pagehide-logout-until',String(Date.now()+10000))}catch{}").catch(() => {});
    if (mainWindow && !mainWindow.isDestroyed()) {
      wc.reload();
    }
  }
  return true;
});

ipcMain.handle('adjust-zoom', (event, action) => {
  assertTrusted(event);
  assertClientUnlocked();
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false };
  const wc = mainWindow.webContents;
  const current = Number(wc.getZoomLevel() || 0);
  let next = current;
  if (action === 'in') next = Math.min(3, Math.round((current + 0.5) * 10) / 10);
  else if (action === 'out') next = Math.max(-3, Math.round((current - 0.5) * 10) / 10);
  else if (action === 'reset') next = 0;
  else throw new Error('不支持的缩放操作');
  wc.setZoomLevel(next);
  return { ok: true, zoomLevel: next };
});

ipcMain.handle('return-to-server', async (event) => {
  assertTrusted(event);
  const savedUrl = store.get('serverUrl');
  if (!savedUrl) return false;
  const parsed = parseServerUrl(savedUrl);
  trustedOrigin = parsed.origin;
  try {
    await loadServerPage(parsed.origin);
    return true;
  } catch {
    await loadSetupPage();
    return false;
  }
});

ipcMain.handle('save-server-url', async (event, url) => {
  // v2.1.99：只允许本机设置页改服务器地址（见 assertSetupPage）
  assertSetupPage(event);
  if (isIdleLocked) throw new Error('请先解锁后再切换服务器地址');
  const parsed = parseServerUrl(url);
  const cleaned = parsed.origin;
  const previousOrigin = trustedOrigin;
  trustedOrigin = parsed.origin;
  lastIdleActivityAt = Date.now();
  if (mainWindow) {
    try {
      await loadServerPage(cleaned);
    } catch {
      trustedOrigin = previousOrigin;
      await loadSetupPage();
      throw new Error('无法连接到该服务器地址，请检查地址与网络后重试');
    }
  }
  store.set('serverUrl', cleaned);
  return cleaned;
});

ipcMain.handle('desktop-idle-lock-status', (event) => {
  assertTrusted(event);
  return idleLockStatus(event);
});
ipcMain.on('desktop-idle-activity', (event) => {
  if (!isTrustedSender(event) || isIdleLocked) return;
  try {
    if (new URL(event.senderFrame.url).origin === trustedOrigin) lastIdleActivityAt = Date.now();
  } catch { /* Ignore non-server frames. */ }
});
ipcMain.on('desktop-idle-lock-ui-ready', (event) => {
  if (!isTrustedSender(event) || !isIdleLocked || !mainWindow || mainWindow.isDestroyed()) return;
  try {
    const url = new URL(event.senderFrame.url);
    if (url.origin !== trustedOrigin && !isSetupFileUrl(url, setupFilePath)) return;
    idleLockUiReady = true;
    mainWindow.show();
    mainWindow.focus();
  } catch { /* Keep the window hidden until a trusted lock screen is ready. */ }
});
ipcMain.handle('desktop-idle-auth-context', (event, input) => {
  // v2.1.93：这条 IPC 会把「账套账号 + 用户名」写进锁定配置，必须只接受当前账套服务器页面，
  // 并且锁定期间一律拒绝——旧代码只做 assertTrusted（本地 setup 页也算可信），
  // 锁屏状态下也能被改写，从而把解锁校验指向别的账号。
  trustedServerDetails(event);
  if (isIdleLocked) throw new Error('客户端已锁定，请先解锁');
  if (!input || typeof input !== 'object') throw new Error('账套登录信息无效');
  const account = typeof input.account === 'string' ? input.account.trim().slice(0, 80) : '';
  const username = typeof input.username === 'string' ? input.username.trim().slice(0, 50) : '';
  if (!account || !username) throw new Error('账套账号信息不完整');
  const config = readIdleLockConfig();
  config.account = account;
  config.username = username;
  persistIdleLockConfig(config);
  return { ok: true };
});
ipcMain.handle('desktop-idle-lock-save-settings', (event, input) => {
  assertTrusted(event);
  if (process.platform !== 'win32') throw new Error('闲置自动锁定仅支持 Windows 客户端');
  if (isIdleLocked) throw new Error('请先解锁后再修改闲置锁设置');
  if (!input || typeof input.enabled !== 'boolean') throw new Error('锁定开关无效');
  const idleMinutes = Number(input.idleMinutes);
  if (!Number.isInteger(idleMinutes) || idleMinutes < 1 || idleMinutes > 120) throw new Error('闲置时间须为 1–120 分钟');
  const config = readIdleLockConfig();
  config.enabled = input.enabled;
  config.idleMinutes = normalizeIdleMinutes(idleMinutes, 5);
  persistIdleLockConfig(config);
  lastIdleActivityAt = Date.now();
  if (!config.enabled) {
    try { persistIdleLockConfig({ ...config, locked: false }); } catch { /* 安全存储不可用时由上层提示 */ }
  }
  startIdleLockTimer();
  return idleLockStatus(event);
});
ipcMain.handle('desktop-idle-lock-verify-password', async (event, password) => {
  assertTrusted(event);
  return verifyDesktopAccountPassword(typeof password === 'string' ? password : '');
});
ipcMain.handle('desktop-idle-lock-set-pin', async (event, input) => {
  assertTrusted(event);
  if (process.platform !== 'win32') return { ok: false, error: '闲置自动锁定仅支持 Windows 客户端' };
  if (isIdleLocked) return { ok: false, error: '请先解锁后再设置 PIN' };
  const password = typeof input?.password === 'string' ? input.password : '';
  const pin = typeof input?.pin === 'string' ? input.pin : '';
  let material;
  try { material = hashPin(pin); }
  catch (error) { return { ok: false, error: String(error?.message || 'PIN 格式无效') }; }
  const checked = await verifyDesktopAccountPassword(password);
  if (!checked.ok) return checked;
  const config = readIdleLockConfig();
  config.pin = material;
  config.pinFailures = 0;
  config.pinLockUntil = 0;
  persistIdleLockConfig(config);
  return { ok: true, status: idleLockStatus(event) };
});
ipcMain.handle('desktop-idle-lock-register-hello-options', (event) => {
  assertTrusted(event);
  if (isIdleLocked) throw new Error('请先解锁后再设置 Windows Hello');
  const details = currentHelloChallenge(event, 'create');
  const config = readIdleLockConfig();
  return {
    ...details,
    userId: crypto.randomBytes(16).toString('base64url'),
    username: config.username,
  };
});
ipcMain.handle('desktop-idle-lock-register-hello', async (event, input) => {
  const details = trustedServerDetails(event);
  if (isIdleLocked) throw new Error('请先解锁后再设置 Windows Hello');
  const checked = await verifyDesktopAccountPassword(typeof input?.password === 'string' ? input.password : '');
  if (!checked.ok) throw new Error(checked.error || '账套密码验证失败');
  const pending = assertPendingHelloChallenge('create', details);
  const config = readIdleLockConfig();
  const credential = verifyHelloRegistration(input?.response, pending);
  config.helloCredential = { ...credential, accountKey: accountKey(config.account, config.username) };
  persistIdleLockConfig(config);
  return idleLockStatus(event);
});
ipcMain.handle('desktop-idle-lock-clear-hello', async (event, password) => {
  assertTrusted(event);
  if (isIdleLocked) return { ok: false, error: '请先解锁后再移除 Windows Hello' };
  const checked = await verifyDesktopAccountPassword(typeof password === 'string' ? password : '');
  if (!checked.ok) return checked;
  const config = readIdleLockConfig();
  config.helloCredential = null;
  persistIdleLockConfig(config);
  return { ok: true, status: idleLockStatus(event) };
});
ipcMain.handle('desktop-idle-lock-hello-options', (event) => {
  assertTrusted(event);
  if (!isIdleLocked) throw new Error('当前没有锁定');
  const details = currentHelloChallenge(event, 'get');
  const config = readIdleLockConfig();
  const credential = config.helloCredential;
  if (!credential || credential.accountKey !== accountKey(config.account, config.username)
    || credential.origin !== details.origin || credential.rpId !== details.rpId) throw new Error('当前服务器或账号未设置 Windows Hello');
  return { ...details, credentialId: credential.credentialId };
});
ipcMain.handle('desktop-idle-lock-unlock-pin', (event, pin) => {
  assertTrusted(event);
  if (!isIdleLocked) return { ok: true };
  const config = readIdleLockConfig();
  const lockUntil = Number(config.pinLockUntil || 0);
  if (lockUntil > Date.now()) return { ok: false, error: `尝试次数过多，请 ${Math.ceil((lockUntil - Date.now()) / 1000)} 秒后重试` };
  if (!config.pin) return { ok: false, error: '尚未设置本机 PIN，请使用账套密码或 Windows Hello' };
  if (!verifyPin(pin, config.pin)) {
    // v2.1.93：失败计数与锁定截止时间写在加密配置里，改 electron-store 的 JSON 无法清零。
    const failures = Number(config.pinFailures || 0) + 1;
    if (failures >= 5) {
      try { persistIdleLockConfig({ ...config, pinFailures: 0, pinLockUntil: Date.now() + 30_000, locked: true }); } catch { /* 保持锁定 */ }
      return { ok: false, error: 'PIN 连续错误 5 次，请 30 秒后重试' };
    }
    try { persistIdleLockConfig({ ...config, pinFailures: failures }); } catch { /* 计数写入失败不影响拒绝本次解锁 */ }
    return { ok: false, error: `PIN 错误（还可尝试 ${5 - failures} 次）` };
  }
  completeIdleUnlock();
  return { ok: true };
});
ipcMain.handle('desktop-idle-lock-unlock-password', async (event, password) => {
  assertTrusted(event);
  if (!isIdleLocked) return { ok: true };
  const checked = await verifyDesktopAccountPassword(typeof password === 'string' ? password : '');
  if (!checked.ok) return checked;
  completeIdleUnlock();
  return { ok: true };
});
ipcMain.handle('desktop-idle-lock-unlock-hello', (event, input) => {
  const details = trustedServerDetails(event);
  if (!isIdleLocked) return { ok: true };
  const pending = assertPendingHelloChallenge('get', details);
  const config = readIdleLockConfig();
  const credential = config.helloCredential;
  if (!credential || credential.accountKey !== accountKey(config.account, config.username)) throw new Error('Windows Hello 凭据不可用');
  const result = verifyHelloAssertion(input, credential, pending);
  credential.signCount = result.signCount;
  completeIdleUnlock({ helloCredential: credential });
  return { ok: true };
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
  assertClientUnlocked();
  if (!mainWindow || mainWindow.isDestroyed()) return { printers: [], lastPrinter: '' };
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
  // v2.1.94：锁定态（闲置锁/员工离开）下不允许写设置——旧代码只判了 assertTrusted，
  // 解锁界面遮住的主窗口仍可通过预加载桥发 IPC 改写打印选项。
  assertClientUnlocked();
  const normalized = validatePrintOptions(options);
  store.set('printOptions', normalized);
  return { ok: true, printOptions: normalized };
});

ipcMain.handle('save-printer-mappings', async (event, mappings) => {
  assertTrusted(event);
  assertClientUnlocked();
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
/** v2.1.93：离屏打印/PDF 窗口只加载本次写入的临时 HTML，禁止弹窗与任何页面发起的导航。 */
function hardenOffscreenWindow(win) {
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  win.webContents.on('will-navigate', (event) => event.preventDefault());
}

async function loadPrintDocument(win, fullDoc, waitForBundledFont = true) {
  const tmpPath = path.join(os.tmpdir(), `jh-erp-print-${crypto.randomUUID()}.html`);
  fs.writeFileSync(tmpPath, fullDoc, 'utf8');
  const cleanup = () => { try { fs.unlinkSync(tmpPath); } catch { /* ignore */ } };
  try {
    await win.loadFile(tmpPath);
    let fontReady = !waitForBundledFont;
    if (waitForBundledFont) {
      try {
        fontReady = Boolean(await Promise.race([
          win.webContents.executeJavaScript(WAIT_FONTS_SCRIPT, true),
          new Promise((r) => setTimeout(() => r(false), 8000)),
        ]));
      } catch { fontReady = false; }
    }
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
  assertClientUnlocked();
  const {
    html,
    styleCss = '',
    deviceName = '',
    copies = 1,
    widthMm = 241,
    heightMm = 139.7,
    landscape = false,
    silent = true,
    printFont = 'bundled',
    pageMarginMm = 0,
    fitToPageWidth = false,
  } = payload || {};

  hardenPrintHtml(html);
  const safeStyleCss = safeCss(styleCss);
  const safeWidth = boundedNumber(widthMm, 241, 20, 600);
  const safeHeight = boundedNumber(heightMm, 139.7, 20, 1000);
  const safeCopies = boundedNumber(copies, 1, 1, 20);
  const safePageMargin = boundedNumber(pageMarginMm, 0, 0, 30);
  const fitWidthCss = fitToPageWidth
    ? [
        'html, body { width: auto !important; max-width: 100% !important; min-width: 0 !important; height: auto !important; }',
        'html body [class*="jh-pdf-"] { max-width: 100% !important; min-width: 0 !important; box-sizing: border-box !important; }',
        'html body div[class*="jh-pdf-"], html body section[class*="jh-pdf-"], html body table[class*="jh-pdf-"], html body thead[class*="jh-pdf-"], html body tbody[class*="jh-pdf-"], html body tfoot[class*="jh-pdf-"], html body tr[class*="jh-pdf-"], html body th[class*="jh-pdf-"], html body td[class*="jh-pdf-"] { height: auto !important; max-height: none !important; min-height: 0 !important; }',
        'html body > [class*="jh-pdf-"], html body > * { width: 100% !important; }',
        'html body [class*="jh-pdf-"].overflow-x-auto, html body div[class*="jh-pdf-"] { overflow: visible !important; }',
        'html body table[class*="jh-pdf-"], html body table { width: 100% !important; max-width: 100% !important; table-layout: auto !important; }',
        'html body th[class*="jh-pdf-"], html body td[class*="jh-pdf-"] { width: auto !important; padding: 4px 4px !important; font-size: 10.5px !important; line-height: 1.35 !important; white-space: normal !important; overflow-wrap: break-word !important; word-break: normal !important; }',
        'html body td.font-mono[class*="jh-pdf-"], html body td.text-right[class*="jh-pdf-"], html body td.whitespace-nowrap[class*="jh-pdf-"] { white-space: nowrap !important; word-break: normal !important; }',
      ].join(' ')
    : '';
  if (deviceName && (typeof deviceName !== 'string' || deviceName.length > 256 || /[\u0000-\u001f\u007f]/.test(deviceName))) throw new Error('打印机名称无效');
  if (!html) return { ok: false, error: '打印内容为空' };
  // v2.1.91：lastPrinter 只在打印成功回调后写入，失败/取消不记住这台打印机（见下方回调）。

  ensurePrintSandboxSession();
  const printWin = new BrowserWindow({
    show: false,
    width: Math.ceil(safeWidth * 3.78),
    height: Math.ceil(safeHeight * 3.78),
    webPreferences: {
      sandbox: true,
      nodeIntegration: false,
      contextIsolation: true,
      // v2.1.91：独立 partition（无 cookie、无缓存），配合 ensurePrintSandboxSession 的请求拦截
      partition: PRINT_SANDBOX_PARTITION,
    },
  });
  hardenOffscreenWindow(printWin);

  let cleanupDoc = null;
  try {
    // v2.2.66：仅在选用内置字体（或模板显式包含 JHPrint Sans SC）时才内联 3MB woff2 与等待字体加载
    const normalizedPrintFont = (printFont === 'simsun' || printFont === 'simhei' || printFont === 'yahei' || printFont === 'template' || printFont === 'bundled') ? printFont : 'bundled';
    const useBundledFont = shouldInjectBundledFont(normalizedPrintFont, safeStyleCss);
    const bodyFontStack = useBundledFont ? PRINT_BUNDLED_FONT_STACK : resolveDesktopPrintFontStack(normalizedPrintFont);
    const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${PRINT_SANDBOX_CSP}" />
  <style>
    ${useBundledFont ? bundledFontFaceCss(fs, BUNDLED_FONT_PATH) : ''}
    ${safeStyleCss}
    * { box-sizing: border-box; }
    html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: ${bodyFontStack}; }
    @page { margin: ${cssMm(safePageMargin)}; }
    ${fitToPageWidth && landscape ? '@page { size: landscape; }' : ''}
    ${fitWidthCss}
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

    // v2.1.21 / v2.2.66：临时文件 + 按需等待内置字体就绪后再打印
    const loaded = await loadPrintDocument(printWin, fullDoc, useBundledFont);
    cleanupDoc = loaded.cleanup;

    const result = await new Promise((resolve) => {
      printWin.webContents.print(
        // v2.1.20：printBackground:false、color 按 打印模式（默认黑白）、scaleFactor 100、微米纸张、可选 dpi
        buildWebContentsPrintOptions(
          { silent, deviceName, copies: safeCopies, landscape, widthMm: safeWidth, heightMm: safeHeight, pageMarginMm: safePageMargin },
          store.get('printOptions'),
        ),
        (success, failureReason) => {
          if (success && deviceName) store.set('lastPrinter', deviceName);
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
let cachedSystemFonts = null;
ipcMain.handle('get-system-fonts', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  if (process.platform !== 'win32') return { ok: true, fonts: [] };
  if (!payload?.refresh && Array.isArray(cachedSystemFonts)) return { ok: true, fonts: cachedSystemFonts };
  try {
    const result = await runNativePrint(
      { action: 'listFonts' },
      { fs, childProcess, workDir: path.join(app.getPath('userData'), 'native-print'), nativeTrust: nativePrintTrust },
    );
    if (result && result.ok && Array.isArray(result.fonts)) {
      cachedSystemFonts = result.fonts.filter((f) => typeof f === 'string' && f.trim()).slice(0, 500);
      return { ok: true, fonts: cachedSystemFonts };
    }
    return { ok: false, fonts: [], error: (result && result.error) || '读取本机字体失败' };
  } catch (err) {
    return { ok: false, fonts: [], error: String(err?.message || err) };
  }
});

ipcMain.handle('register-paper-forms', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  if (process.platform !== 'win32') return { ok: false, error: '仅 Windows 客户端支持自动注册系统纸型' };
  const deviceName = typeof payload?.deviceName === 'string' ? payload.deviceName : '';
  if (deviceName.length > 256 || /[\u0000-\u001f\u007f]/.test(deviceName)) throw new Error('打印机名称无效');
  try {
    const workDir = path.join(app.getPath('userData'), 'native-print');
    const first = await runNativePrint(
      { action: 'registerForms', printer: deviceName },
      { fs, childProcess, workDir, nativeTrust: nativePrintTrust },
    );
    if (first && !first.ok && first.needsAdmin) {
      const elevated = await runNativePrint(
        { action: 'registerForms', printer: deviceName },
        { fs, childProcess, workDir, nativeTrust: nativePrintTrust, elevate: true },
      );
      if (elevated && elevated.ok) return elevated;
      const errMsg = elevated && elevated.error === 'cancelled'
        ? '已取消 Windows 管理员授权，未能写入系统纸型'
        : ((elevated && elevated.error) || first.error || '未能写入系统纸型');
      return { ok: false, needsAdmin: true, error: errMsg };
    }
    return first;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('print-native', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  const { layout, deviceName = '', copies = 1, docName = '', landscape = false, showDialog = false } = payload || {};
  if (deviceName && (typeof deviceName !== 'string' || deviceName.length > 256 || /[\u0000-\u001f\u007f]/.test(deviceName))) throw new Error('打印机名称无效');
  const safeLayout = validateNativeLayout(layout);
  const safeCopies = boundedNumber(copies, 1, 1, 20);
  // v2.1.91：lastPrinter 只在原生打印确认成功后写入（与 print-html 同口径），失败不记住这台打印机。
  const job = buildNativeJob({
    layout: safeLayout,
    deviceName,
    copies: safeCopies,
    widthMm: safeLayout.widthMm,
    heightMm: safeLayout.heightMm,
    landscape: Boolean(landscape),
    showDialog: Boolean(showDialog),
    printOptions: normalizePrintOptions(store.get('printOptions')),
    docName: typeof docName === 'string' ? docName.slice(0, 120) : '',
  });
  try {
    const result = await runNativePrint(job, { fs, childProcess, workDir: path.join(app.getPath('userData'), 'native-print'), nativeTrust: nativePrintTrust });
    if (result && result.ok && (result.printer || deviceName)) store.set('lastPrinter', result.printer || deviceName);
    return result;
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

/**
 * Windows 客户端原生矢量 PDF 导出（文字可选、无锯齿、精确毫米纸张尺寸）
 */
function normalizeExportFilename(filename, ext, fallback) {
  if (typeof filename !== 'string' || filename.length > 128 || /[\\/:*?"<>|\u0000-\u001f]/.test(filename)) {
    throw new Error('文件名无效');
  }
  const trimmed = filename.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return fallback;
  return trimmed.endsWith(ext) ? trimmed : `${trimmed}${ext}`;
}

ipcMain.handle('export-pdf', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  const { html, styleCss = '', filename = '单据.pdf', widthMm = 210, heightMm = 297 } = payload || {};
  hardenPrintHtml(html);
  const safeStyleCss = safeCss(styleCss);
  const safeWidth = boundedNumber(widthMm, 210, 20, 600);
  const safeHeight = boundedNumber(heightMm, 297, 20, 1000);
  const safeDefaultPath = normalizeExportFilename(filename, '.pdf', '单据.pdf');
  if (!html) return { ok: false, error: '导出内容为空' };
  if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口已关闭' };

  const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
    title: '导出单据 PDF',
    defaultPath: safeDefaultPath,
    filters: [{ name: 'PDF 文档', extensions: ['pdf'] }],
  });
  if (canceled || !filePath) return { ok: false, error: 'cancelled' };

  ensurePrintSandboxSession();
  const pdfWin = new BrowserWindow({
    show: false,
    width: Math.ceil(safeWidth * 3.78),
    height: Math.ceil(safeHeight * 3.78),
    webPreferences: { sandbox: true, nodeIntegration: false, contextIsolation: true, partition: PRINT_SANDBOX_PARTITION },
  });
  hardenOffscreenWindow(pdfWin);

  let cleanupPdfDoc = null;
  try {
    const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="${PRINT_SANDBOX_CSP}" />
  <style>
    ${bundledFontFaceCss(fs, BUNDLED_FONT_PATH)}
    ${safeStyleCss}
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    html, body { margin: 0; padding: 0; background: #fff; color: #000; font-family: ${PRINT_BUNDLED_FONT_STACK}; }
    @page { margin: 0; }
    .tractor-holes-deco { display: none !important; }
    #erp-print-area { display: block !important; height: auto !important; gap: 0 !important; background: transparent !important; }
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
    revealSavedFileInFolder(filePath);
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
  assertClientUnlocked();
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
  assertClientUnlocked();
  try {
    const { dataUrl, filename = '单据.png' } = payload || {};
    safePng(dataUrl);
    const safeDefaultPath = normalizeExportFilename(filename, '.png', '单据.png');
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口已关闭' };
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出单据图片 (PNG)',
      defaultPath: safeDefaultPath,
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'cancelled' };
    const base64 = dataUrl.replace(/^data:image\/png;base64,/, '');
    fs.writeFileSync(filePath, Buffer.from(base64, 'base64'));
    revealSavedFileInFolder(filePath);
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

// v2.1.50：大 PNG 通过二进制 IPC 传递，避免 Base64 字符串的 4/3 体积膨胀。
ipcMain.handle('copy-image-png-bytes', async (event, value) => {
  assertTrusted(event);
  assertClientUnlocked();
  try {
    const bytes = safePngBytes(value);
    const image = nativeImage.createFromBuffer(bytes);
    if (image.isEmpty()) throw new Error('PNG 图片无法解码');
    clipboard.writeImage(image);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('save-image-png-bytes', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  try {
    const { bytes: value, filename = '单据.png' } = payload || {};
    const bytes = safePngBytes(value);
    const safeDefaultPath = normalizeExportFilename(filename, '.png', '单据.png');
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口已关闭' };
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出单据图片 (PNG)',
      defaultPath: safeDefaultPath,
      filters: [{ name: 'PNG 图片', extensions: ['png'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'cancelled' };
    fs.writeFileSync(filePath, bytes);
    revealSavedFileInFolder(filePath);
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('save-image-zip-bytes', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  try {
    const { bytes: value, filename = '单据.zip' } = payload || {};
    const bytes = safeZipBytes(value);
    const safeDefaultPath = normalizeExportFilename(filename, '.zip', '单据.zip');
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口已关闭' };
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出分段图片 (ZIP)',
      defaultPath: safeDefaultPath,
      filters: [{ name: 'ZIP 压缩文件', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'cancelled' };
    fs.writeFileSync(filePath, bytes);
    revealSavedFileInFolder(filePath);
    return { ok: true, filePath };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  }
});

const MAX_ACTIVE_ZIP_TRANSFERS = 5;
let pendingZipDialogs = 0;

ipcMain.handle('begin-image-zip-transfer', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  expireZipTransferSessions();
  if (activeZipTransfers.size + pendingZipDialogs >= MAX_ACTIVE_ZIP_TRANSFERS) {
    return { ok: false, error: '同时进行的图片压缩包导出任务过多，请等待当前任务完成后重试' };
  }
  pendingZipDialogs += 1;
  try {
    const filename = validateZipTransferFilename(payload?.filename);
    const totalBytes = payload?.totalBytes;
    if (!Number.isSafeInteger(totalBytes) || totalBytes < 22 || totalBytes > MAX_DESKTOP_ZIP_TRANSFER_BYTES) {
      throw new Error('ZIP 文件大小无效或超出 1 GiB 安全限制');
    }
    if (!mainWindow || mainWindow.isDestroyed()) return { ok: false, error: '窗口已关闭' };
    const { canceled, filePath } = await dialog.showSaveDialog(mainWindow, {
      title: '导出分段图片 (ZIP)',
      defaultPath: filename,
      filters: [{ name: 'ZIP 压缩文件', extensions: ['zip'] }],
    });
    if (canceled || !filePath) return { ok: false, error: 'cancelled' };

    const transferId = crypto.randomUUID();
    const directory = path.join(app.getPath('temp'), 'jh-erp-image-zip', transferId);
    fs.mkdirSync(directory, { recursive: true });
    const tempPath = path.join(directory, 'export.zip.part');
    const fileDescriptor = fs.openSync(tempPath, 'wx');
    activeZipTransfers.set(transferId, {
      transferId,
      senderId: event.sender.id,
      expectedBytes: totalBytes,
      receivedBytes: 0,
      nextSequence: 0,
      filePath,
      directory,
      tempPath,
      fileDescriptor,
      lastActivityAt: Date.now(),
    });
    return { ok: true, transferId };
  } catch (err) {
    return { ok: false, error: String(err?.message || err) };
  } finally {
    pendingZipDialogs = Math.max(0, pendingZipDialogs - 1);
  }
});

ipcMain.handle('append-image-zip-transfer-chunk', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  expireZipTransferSessions();
  const session = activeZipTransfers.get(payload?.transferId);
  if (!session || session.senderId !== event.sender.id) return { ok: false, error: 'ZIP 传输会话无效或已过期' };
  try {
    const sequence = payload?.sequence;
    const value = payload?.bytes;
    if (!Number.isSafeInteger(sequence) || sequence !== session.nextSequence) throw new Error('ZIP 分块顺序校验失败');
    if (!(Buffer.isBuffer(value) || value instanceof Uint8Array) || value.byteLength < 1 || value.byteLength > MAX_DESKTOP_ZIP_CHUNK_BYTES) {
      throw new Error('ZIP 分块大小无效');
    }
    const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
    if (session.receivedBytes + bytes.byteLength > session.expectedBytes) throw new Error('ZIP 分块总长度超出预期');
    if (sequence === 0 && !bytes.subarray(0, 4).equals(Buffer.from([0x50, 0x4b, 0x03, 0x04]))) {
      throw new Error('ZIP 文件头无效');
    }
    let offset = 0;
    while (offset < bytes.byteLength) offset += fs.writeSync(session.fileDescriptor, bytes, offset, bytes.byteLength - offset, null);
    session.receivedBytes += bytes.byteLength;
    session.nextSequence += 1;
    session.lastActivityAt = Date.now();
    return { ok: true };
  } catch (err) {
    cleanupZipTransferSession(session);
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('finish-image-zip-transfer', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  const session = activeZipTransfers.get(payload?.transferId);
  if (!session || session.senderId !== event.sender.id) return { ok: false, error: 'ZIP 传输会话无效或已过期' };
  try {
    if (payload?.totalBytes !== session.expectedBytes || session.receivedBytes !== session.expectedBytes
        || !Number.isSafeInteger(payload?.chunkCount) || payload.chunkCount !== session.nextSequence) {
      throw new Error('ZIP 分块数量或总长度校验失败');
    }
    fs.fsyncSync(session.fileDescriptor);
    fs.closeSync(session.fileDescriptor);
    session.fileDescriptor = null;
    validateZipTransferFile(session.tempPath, session.expectedBytes);
    try {
      fs.renameSync(session.tempPath, session.filePath);
    } catch (err) {
      // 临时目录与用户选择的保存位置可能不在同一个卷（例如系统盘 /tmp → 数据盘 D:），
      // rename 会抛 EXDEV。降级为 copyFile（同卷时 rename 仍然是原子且最快）；
      // 临时目录随后的 cleanupZipTransferSession 会删掉。
      if (err?.code === 'EXDEV') {
        fs.copyFileSync(session.tempPath, session.filePath);
      } else {
        throw err;
      }
    }
    const filePath = session.filePath;
    cleanupZipTransferSession(session);
    revealSavedFileInFolder(filePath);
    return { ok: true, filePath };
  } catch (err) {
    cleanupZipTransferSession(session);
    return { ok: false, error: String(err?.message || err) };
  }
});

ipcMain.handle('abort-image-zip-transfer', async (event, payload) => {
  assertTrusted(event);
  assertClientUnlocked();
  const session = activeZipTransfers.get(payload?.transferId);
  if (!session) return { ok: true };
  if (session.senderId !== event.sender.id) return { ok: false, error: 'ZIP 传输会话所有者不匹配' };
  cleanupZipTransferSession(session);
  return { ok: true };
});

app.whenReady().then(() => {
  readIdleLockConfig();
  ensureDefaultSessionPermissions();
  let hasValidServer = false;
  try { hasValidServer = Boolean(store.get('serverUrl')) && Boolean(parseServerUrl(store.get('serverUrl'))); } catch { hasValidServer = false; }
  // v2.1.93：锁定态取自 safeStorage 加密配置；加密存储损坏或与明文开关不一致时按锁定处理。
  isIdleLocked = process.platform === 'win32' && idleLockEnabled && hasValidServer
    && (idleLockConfig.locked === true || idleLockStorageCorrupt);
  // 清掉旧版本留在明文区的锁定状态键，避免下次升级又读回旧值
  for (const legacyKey of ['idleLockLocked', 'idleLockPinFailures', 'idleLockPinLockUntil']) {
    if (store.has(legacyKey)) store.delete(legacyKey);
  }
  lastIdleActivityAt = Date.now();
  startIdleLockTimer();
  createWindow();
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow();
  });
});

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit();
});
