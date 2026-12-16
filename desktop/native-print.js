'use strict';

/**
 * v2.1.21 Windows 原生（GDI）打印引擎。
 *
 * 网页把打印模板 + 单据展开成「纸面毫米坐标的绘制指令」（src/lib/print-native-layout.ts），
 * 这里校验后写成任务 JSON，调用 Windows PowerShell 5.1 运行 native/jh-gdi-print.ps1：
 * 它用 Add-Type 编译 native/JhGdiPrint.cs（首次编译后缓存 DLL），在打印机 DC 上用 GDI
 * CreateFontW + ExtTextOutW 输出真实文字（默认宋体，不抗锯齿，纯黑），FillRect 画线。
 * 驱动按打印机 dpi 带 hinting 光栅化 TrueType（或换成打印机字体），与其它 Windows 软件打印宋体一样清晰。
 */
const path = require('path');
const crypto = require('crypto');

const NATIVE_LAYOUT_VERSION = 1;
const NATIVE_DIR = path.join(__dirname, 'native');
const NATIVE_SOURCE_FILES = ['JhGdiPrint.cs', 'jh-gdi-print.ps1'];
const MAX_PAGES = 200;
const MAX_OPS_PER_PAGE = 5000;
const MAX_TEXT = 2000;
const MAX_IMAGE_DATA = 8 * 1024 * 1024;
const NATIVE_TIMEOUT_MS = 90_000;

function finite(v, min, max, label) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < min || n > max) throw new Error(`原生打印版面数值无效：${label}`);
  return Math.round(n * 1000) / 1000;
}
function oneOf(v, list, label) {
  if (!list.includes(v)) throw new Error(`原生打印版面取值无效：${label}`);
  return v;
}
const FONT_RE = /^[\p{L}\p{N} _-]{1,64}$/u;

/** 严格校验网页传来的版面（只允许 text / box / image 三种指令与有限的字段） */
function validateNativeLayout(layout) {
  if (!layout || typeof layout !== 'object' || Array.isArray(layout)) throw new Error('原生打印版面无效');
  if (layout.version !== NATIVE_LAYOUT_VERSION) throw new Error('原生打印版面版本不匹配，请刷新网页后重试');
  const widthMm = finite(layout.widthMm, 20, 500, 'widthMm');
  const heightMm = finite(layout.heightMm, 20, 1000, 'heightMm');
  if (!Array.isArray(layout.pages) || layout.pages.length === 0 || layout.pages.length > MAX_PAGES) throw new Error('原生打印页数无效');
  let imageBytes = 0;
  const pages = layout.pages.map((page, pi) => {
    if (!page || !Array.isArray(page.ops) || page.ops.length > MAX_OPS_PER_PAGE) throw new Error(`第 ${pi + 1} 页绘制指令无效`);
    const ops = page.ops.map((op) => {
      if (!op || typeof op !== 'object') throw new Error('绘制指令无效');
      const box = {
        x: finite(op.x, -50, 1000, 'x'),
        y: finite(op.y, -50, 2000, 'y'),
        w: finite(op.w, 0, 1000, 'w'),
        h: finite(op.h, 0, 2000, 'h'),
      };
      if (op.k === 'box') return { k: 'box', ...box };
      if (op.k === 'image') {
        if (typeof op.src !== 'string' || !/^data:image\/(png|jpeg);base64,[A-Za-z0-9+/]+=*$/.test(op.src)) throw new Error('原生打印图片只接受 PNG / JPEG data URL');
        imageBytes += op.src.length;
        if (imageBytes > MAX_IMAGE_DATA * 2) throw new Error('原生打印图片过大');
        // v2.1.23：图片垂直位置（缺省居中）
        return { k: 'image', ...box, src: op.src, valign: op.valign === undefined ? 'middle' : oneOf(op.valign, ['top', 'middle', 'bottom'], 'valign') };
      }
      if (op.k === 'text') {
        if (typeof op.text !== 'string' || op.text.length > MAX_TEXT) throw new Error('原生打印文字过长');
        if (typeof op.font !== 'string' || !FONT_RE.test(op.font)) throw new Error('原生打印字体名称无效');
        return {
          k: 'text', ...box,
          text: op.text,
          font: op.font,
          sizePt: finite(op.sizePt, 4, 96, 'sizePt'),
          bold: Boolean(op.bold),
          underline: Boolean(op.underline),
          align: oneOf(op.align, ['left', 'center', 'right'], 'align'),
          valign: oneOf(op.valign, ['top', 'middle', 'bottom'], 'valign'),
          padY: op.padY === undefined ? 0 : finite(op.padY, 0, 20, 'padY'),
          wrap: Boolean(op.wrap),
          lineHeight: finite(op.lineHeight, 0.8, 3, 'lineHeight'),
          padX: finite(op.padX, 0, 20, 'padX'),
        };
      }
      throw new Error('未知的绘制指令');
    });
    return { pageNo: pi + 1, ops };
  });
  return { version: NATIVE_LAYOUT_VERSION, widthMm, heightMm, pages };
}

/** 生成任务 JSON（打印机名只出现在 JSON 文件里，不拼进命令行） */
function buildNativeJob({ layout, deviceName, copies, widthMm, heightMm, printOptions, outputFile, docName, resultPath }) {
  const opts = printOptions || {};
  return {
    printer: typeof deviceName === 'string' ? deviceName : '',
    copies: Math.max(1, Math.min(20, Math.floor(Number(copies) || 1))),
    widthMm,
    heightMm,
    dpi: [180, 360].includes(Number(opts.dpi)) ? Number(opts.dpi) : 0,
    color: opts.colorMode === 'color',
    outputFile: outputFile || null,
    docName: typeof docName === 'string' && docName.length <= 120 ? docName : '嘉恒进销存单据',
    resultPath,
    layout,
  };
}

/** 源码哈希（编译缓存按内容区分，客户端升级后自动重新编译） */
function nativeSourceHash(fs) {
  const h = crypto.createHash('sha256');
  for (const f of NATIVE_SOURCE_FILES) h.update(fs.readFileSync(path.join(NATIVE_DIR, f)));
  return h.digest('hex').slice(0, 16);
}

/**
 * 运行原生打印。deps 注入 fs / child_process / workDir 便于测试。
 * 源文件在 asar 包内，PowerShell 读不到，所以先复制到 workDir/<hash>/。
 */
function runNativePrint(job, deps) {
  const { fs, childProcess, workDir, platform = process.platform, timeoutMs = NATIVE_TIMEOUT_MS } = deps;
  if (platform !== 'win32') return Promise.resolve({ ok: false, error: '原生 GDI 打印仅支持 Windows' });
  const hash = nativeSourceHash(fs);
  const dir = path.join(workDir, `gdi-${hash}`);
  fs.mkdirSync(dir, { recursive: true });
  // v2.1.93：缓存目录在 userData 下可被本机其他程序改写——复用前逐个校验 SHA-256，不匹配则删除并用随包源码重建。
  for (const f of NATIVE_SOURCE_FILES) {
    const bundled = fs.readFileSync(path.join(NATIVE_DIR, f));
    const expected = crypto.createHash('sha256').update(bundled).digest('hex');
    const target = path.join(dir, f);
    let reuse = false;
    if (fs.existsSync(target)) {
      try {
        const cached = fs.readFileSync(target);
        reuse = crypto.createHash('sha256').update(cached).digest('hex') === expected;
      } catch { reuse = false; }
    }
    if (!reuse) {
      try { if (fs.existsSync(target)) fs.unlinkSync(target); } catch { /* ignore */ }
      fs.writeFileSync(target, bundled);
    }
  }
  // v2.1.93：编译缓存 DLL 的可信锚点不再放在 userData 里——同目录的 .sha256 文件和 DLL 一起写，
  // 能改 DLL 的人也能把 stamp 改成匹配值，校验形同虚设。锚点改由主进程存进 safeStorage（DPAPI，绑当前
  // Windows 账户），并通过 -ExpectedCacheHash 传给 ps1：候缓存必须同时「磁盘哈希 == 安全存储锚点」
  // 才复用；没有有效锚点一律删除重建。旧版留下的 stamp 文件顺手清掉。
  const dllPath = path.join(dir, 'JhGdiPrint.dll');
  const legacyStamp = `${dllPath}.sha256`;
  if (fs.existsSync(legacyStamp)) { try { fs.unlinkSync(legacyStamp); } catch { /* ignore */ } }
  const anchorFor = (sourceHash) => {
    try {
      if (!deps.nativeTrust) return '';
      const value = String(deps.nativeTrust.get(sourceHash) || '').trim().toLowerCase();
      return /^[0-9a-f]{64}$/.test(value) ? value : '';
    } catch { return ''; }
  };
  const sha256File = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
  let expectedCacheHash = '';
  if (fs.existsSync(dllPath)) {
    let trustedHash = '';
    const anchor = anchorFor(hash);
    if (anchor) {
      try { if (sha256File(dllPath) === anchor) trustedHash = anchor; } catch { trustedHash = ''; }
    }
    if (trustedHash) expectedCacheHash = trustedHash;
    else { try { fs.unlinkSync(dllPath); } catch { /* ignore */ } }
  }
  const id = crypto.randomUUID();
  const jobPath = path.join(dir, `job-${id}.json`);
  const resultPath = path.join(dir, `job-${id}.result.json`);
  const builtHashPath = path.join(dir, `job-${id}.dllhash`);
  fs.writeFileSync(jobPath, JSON.stringify({ ...job, resultPath }), 'utf8');
  const cleanup = () => { for (const p of [jobPath, resultPath, builtHashPath]) { try { fs.unlinkSync(p); } catch { /* ignore */ } } };
  // ps1 编译成功后把新 DLL 的哈希写到这里，主进程读回并只在与磁盘实际哈希一致时写入安全存储
  const rememberCompiledHash = () => {
    try {
      if (!fs.existsSync(builtHashPath)) return;
      const reported = String(fs.readFileSync(builtHashPath, 'utf8')).trim().toLowerCase();
      let trustworthy = false;
      if (/^[0-9a-f]{64}$/.test(reported) && fs.existsSync(dllPath)) {
        trustworthy = sha256File(dllPath) === reported;
      }
      if (trustworthy && deps.nativeTrust) deps.nativeTrust.set(hash, reported);
      else { try { fs.unlinkSync(dllPath); } catch { /* ignore */ } }
    } catch { /* ignore */ }
  };
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass',
    '-File', path.join(dir, 'jh-gdi-print.ps1'),
    '-Source', path.join(dir, 'JhGdiPrint.cs'),
    '-Job', jobPath,
    '-Cache', dllPath,
    '-Result', resultPath,
    '-ExpectedCacheHash', expectedCacheHash,
    '-HashOut', builtHashPath,
  ];
  return new Promise((resolve) => {
    let stderr = '';
    let stdout = '';
    let settled = false;
    const done = (value) => { if (settled) return; settled = true; rememberCompiledHash(); cleanup(); resolve(value); };
    let child;
    try {
      child = childProcess.spawn('powershell.exe', args, { windowsHide: true });
    } catch (err) {
      done({ ok: false, error: `无法启动 Windows PowerShell：${err?.message || err}` });
      return;
    }
    const timer = setTimeout(() => { try { child.kill(); } catch { /* ignore */ } done({ ok: false, error: '原生打印超时' }); }, timeoutMs);
    child.stdout?.on('data', (d) => { stdout += d; });
    child.stderr?.on('data', (d) => { stderr += d; });
    child.on('error', (err) => { clearTimeout(timer); done({ ok: false, error: `无法启动 Windows PowerShell：${err?.message || err}` }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      let parsed = null;
      try { parsed = JSON.parse(fs.readFileSync(resultPath, 'utf8').replace(/^\uFEFF/, '')); } catch { /* fall through */ }
      if (!parsed) {
        try { parsed = JSON.parse(stdout.trim()); } catch { /* ignore */ }
      }
      if (parsed && typeof parsed === 'object') {
        done({ ...parsed, ok: Boolean(parsed.ok) && code === 0 });
        return;
      }
      done({ ok: false, error: `原生打印失败（退出码 ${code}）${stderr ? `：${stderr.trim().slice(0, 500)}` : ''}` });
    });
  });
}

module.exports = {
  NATIVE_LAYOUT_VERSION,
  NATIVE_DIR,
  NATIVE_SOURCE_FILES,
  validateNativeLayout,
  buildNativeJob,
  nativeSourceHash,
  runNativePrint,
};
