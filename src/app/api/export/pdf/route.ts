import { enterTenantSchema } from '@/lib/prisma';
import { spawn, type ChildProcess } from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, type SessionUser } from '@/lib/auth';
import { forEachWithConcurrency } from '@/lib/async-concurrency';
import { isSafeUploadFilename, readUploadedFile } from '@/lib/upload';
import { canReadUploadedFile } from '@/lib/upload-access';
import { requireAnyPermission } from '@/lib/permissions';
import { PRINT_TEMPLATE_HEIGHT_MM, PRINT_TEMPLATE_WIDTH_MM } from '@/lib/print-template-limits';
import {
  buildPdfCsp,
  PdfHtmlLimitError,
  PdfSanitizeTimeoutError,
  replaceImgUploadSources,
  sanitizePdfHtmlIsolated,
  sanitizePdfStyleSheet,
} from '@/lib/pdf-sanitize';
import { getPdfRenderScheduler, PdfRenderAbortedError, PdfRenderBusyError, type PdfRenderLease } from '@/lib/pdf-render-limiter';
import { readBodyTextWithLimit, RequestBodyTooLargeError } from '@/lib/request-body-limit';
import { getPlatformRuntimeSettings } from '@/lib/platform-runtime-settings';
import { createCspNonce } from '@/lib/csp-policy';
import { PRINT_BUNDLED_FONT_STACK, PRINT_CRISP_CSS, PRINT_LAYOUT_CSS, pdfPageCss, printBundledFontFaceCss, printSheetSizeCss } from '@/lib/print-layout';
import { noStoreJson, withNoStore } from '@/lib/api-cache';

// v2.1.21：内置打印字体以 data: URL 内联（PDF 文档 CSP 只允许 font-src data:），服务器进程内缓存
let bundledFontCssCache: string | null = null;
async function getBundledFontFaceCss(): Promise<string> {
  if (bundledFontCssCache !== null) return bundledFontCssCache;
  try {
    const buf = await fs.readFile(path.join(process.cwd(), 'public', 'fonts', 'jh-print-sans.woff2'));
    bundledFontCssCache = printBundledFontFaceCss(`data:font/woff2;base64,${buf.toString('base64')}`);
  } catch (err) {
    console.warn('内置打印字体缺失，PDF 将使用系统字体:', err);
    bundledFontCssCache = '';
  }
  return bundledFontCssCache;
}


const CHROMIUM_CANDIDATES = [
  process.env.CHROMIUM_PATH,
  '/usr/bin/chromium-browser',
  '/usr/bin/chromium',
  '/usr/bin/google-chrome',
].filter((p): p is string => Boolean(p));

async function findChromiumBin(): Promise<string | null> {
  for (const bin of CHROMIUM_CANDIDATES) {
    try {
      await fs.access(bin);
      return bin;
    } catch {
      // try next
    }
  }
  return null;
}

// Limit database authorization lookups and file reads per export; uploads are capped at 10 MB each.
const MAX_CONCURRENT_PDF_UPLOADS = 2;

/**
 * 将单据 <img> 引用的本地受保护图片（/api/uploads/<uuid>.<ext>，如电子印章、商品缩略图）
 * 转换为内联 data URI，确保无头 Chromium 离线渲染 PDF 时无需 Cookie 也能完整绘制图片。
 * v2.1.25：只替换净化后真实 <img> 标签的 src 属性；正文文字与 alt/title 中出现的同样路径保持原样（修复旧 I1）。
 * 每个文件先做文件名与按会话 schema 的读取授权检查（v2.1.24 起）。
 */
const MAX_PDF_INLINE_IMAGES = 100;
const MAX_PDF_INLINE_IMAGE_BYTES = 32 * 1024 * 1024;

async function inlineLocalUploadImages(html: string, uploadRefs: string[], user: SessionUser, tenantSchema: string, signal: AbortSignal): Promise<string> {
  if (uploadRefs.length === 0) return html;
  const replacements = new Map<string, string>();
  const uniqueUploadRefs = Array.from(new Set(uploadRefs)).slice(0, MAX_PDF_INLINE_IMAGES);
  let totalImageBytes = 0;
  await forEachWithConcurrency(uniqueUploadRefs, MAX_CONCURRENT_PDF_UPLOADS, async (fname) => {
    if (signal.aborted) throw new PdfRenderAbortedError();
    if (!isSafeUploadFilename(fname)) return;
    if (totalImageBytes >= MAX_PDF_INLINE_IMAGE_BYTES) return;
    if (!(await awaitWithAbort(canReadUploadedFile(user, tenantSchema, fname), signal))) return;
    try {
      const buf = await awaitWithAbort(readUploadedFile(fname, tenantSchema), signal);
      if (totalImageBytes + buf.byteLength > MAX_PDF_INLINE_IMAGE_BYTES) return;
      totalImageBytes += buf.byteLength;
      const ext = fname.split('.').pop()?.toLowerCase();
      const mime = ext === 'jpg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
      replacements.set(fname, `data:${mime};base64,${buf.toString('base64')}`);
    } catch {
      if (signal.aborted) throw new PdfRenderAbortedError();
      // ignore missing file
    }
  });
  return replaceImgUploadSources(html, replacements);
}

function createRenderDeadline(parentSignal: AbortSignal, timeoutMs: number) {
  const controller = new AbortController();
  let timedOut = false;
  const onParentAbort = () => controller.abort(parentSignal.reason);
  if (parentSignal.aborted) onParentAbort();
  else parentSignal.addEventListener('abort', onParentAbort, { once: true });
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException('PDF rendering timed out', 'TimeoutError'));
  }, timeoutMs);
  timer.unref?.();
  return {
    signal: controller.signal,
    didTimeout: () => timedOut,
    dispose: () => {
      clearTimeout(timer);
      parentSignal.removeEventListener('abort', onParentAbort);
    },
  };
}

function throwIfAborted(signal: AbortSignal) {
  if (signal.aborted) throw new PdfRenderAbortedError();
}

function awaitWithAbort<T>(promise: Promise<T>, signal: AbortSignal): Promise<T> {
  if (signal.aborted) return Promise.reject(new PdfRenderAbortedError());
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const cleanup = () => signal.removeEventListener('abort', onAbort);
    const onAbort = () => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(new PdfRenderAbortedError());
    };
    signal.addEventListener('abort', onAbort, { once: true });
    if (signal.aborted) {
      onAbort();
      return;
    }
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(value);
      },
      (error) => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(error);
      },
    );
  });
}

/** Chromium 以独立 CLI 进程渲染（当前没有共享 Playwright browser/page）；中断时杀进程组。 */
function runChromiumProcess(chromiumBin: string, args: string[], signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    let settled = false;
    let forceKillTimer: ReturnType<typeof setTimeout> | null = null;
    const signalProcessGroup = (signalName: 'SIGTERM' | 'SIGKILL') => {
      try {
        if (process.platform !== 'win32' && child.pid) process.kill(-child.pid, signalName);
        else child.kill(signalName);
      } catch {
        try { child.kill(signalName); } catch { /* process group already exited */ }
      }
    };
    const cleanup = () => {
      signal.removeEventListener('abort', terminate);
      if (forceKillTimer) clearTimeout(forceKillTimer);
    };
    const terminate = () => {
      if (settled) return;
      signalProcessGroup('SIGTERM');
      forceKillTimer = setTimeout(() => {
        if (settled) return;
        signalProcessGroup('SIGKILL');
      }, 1_000);
      forceKillTimer.unref?.();
    };
    const finish = (error?: Error) => {
      if (settled) return;
      // 主进程先退出时，Chromium renderer/GPU 等子进程仍可能留在同一进程组；Abort 后兜底清理整组。
      if (signal.aborted) signalProcessGroup('SIGKILL');
      settled = true;
      cleanup();
      if (signal.aborted) reject(new PdfRenderAbortedError());
      else if (error) reject(error);
      else resolve();
    };
    const child: ChildProcess = spawn(chromiumBin, args, {
      detached: process.platform !== 'win32',
      windowsHide: true,
      stdio: 'ignore',
    });
    child.once('error', finish);
    child.once('close', (code, signalName) => {
      if (code === 0 && !signal.aborted) finish();
      else finish(new Error(`Chromium exited with code ${code ?? 'null'}${signalName ? ` (${signalName})` : ''}`));
    });
    signal.addEventListener('abort', terminate, { once: true });
    if (signal.aborted) terminate();
  });
}

/**
 * 服务端真实矢量 PDF 生成接口：
 * 使用无头 Chromium + Noto CJK 中文字体将单据 HTML 渲染为真正的矢量 PDF（文字可选可复制、线条锐利、精确毫米纸张尺寸）
 */
export async function POST(req: NextRequest) {
  if (req.signal.aborted) return new NextResponse(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
  const auth = await requireAuth();
  // v2.1.94：PDF 导出的错误分支（鉴权/权限/参数/渲染失败）同样带账套信息，统一 no-store
  if (auth.error) return withNoStore(auth.error);
  const runtimeSettings = await getPlatformRuntimeSettings();
  /**
   * v2.1.91：这个接口是所有模块共用的 PDF 渲染出口（销售单、进货单、对账单、财务报表…），
   * 旧代码只认 `sales.pdf`：被授了「财务导出」「客户对账单」「进货查看」但没被授销售 PDF 的员工，
   * 在对应页面点「导出 PDF」一律 403。改为相关权限任一即可。
   */
  // v2.2.15：补齐仅持有 finance.collect / finance.pay / purchases.create 权限的开单/收付款导出 PDF 入口
  const permissionError0 = requireAnyPermission(auth.user, [
    'sales.pdf', 'sales.print', 'finance.export', 'finance.view', 'finance.collect', 'finance.pay', 'customers.statement', 'purchases.view', 'purchases.create',
  ]);
  if (permissionError0) return withNoStore(permissionError0);
  const tenantSchema = auth.user.tenantSchema;
  enterTenantSchema(tenantSchema);

  // v2.1.25（N1）：本接口单独限制请求体（默认 5MB，可用 PDF_EXPORT_MAX_BODY_BYTES 调整），超限立即 413
  let body: Record<string, unknown> = {};
  try {
    const text = await readBodyTextWithLimit(req, runtimeSettings.pdf.exportMaxBodyBytes);
    const parsed: unknown = text ? JSON.parse(text) : {};
    body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    if (req.signal.aborted) return new NextResponse(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    if (err instanceof RequestBodyTooLargeError) {
      return noStoreJson({ error: `导出内容过大（超过 ${Math.round(err.limitBytes / 1024 / 1024)}MB），请减少单次导出的页数或图片` }, { status: 413 });
    }
    body = {};
  }
  if (req.signal.aborted) return new NextResponse(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
  enterTenantSchema(tenantSchema);
  const rawHtml = typeof body.html === 'string' ? body.html : '';
  let safeStyleCss = '';
  try {
    safeStyleCss = sanitizePdfStyleSheet(typeof body.styleCss === 'string' ? body.styleCss : '');
  } catch {
    return noStoreJson({ error: 'PDF 导出样式无效或包含不允许的 CSS' }, { status: 400 });
  }
  const widthMm = Math.max(PRINT_TEMPLATE_WIDTH_MM.min, Math.min(PRINT_TEMPLATE_WIDTH_MM.max, Number(body.widthMm) || 210));
  const heightMm = Math.max(PRINT_TEMPLATE_HEIGHT_MM.min, Math.min(PRINT_TEMPLATE_HEIGHT_MM.max, Number(body.heightMm) || 297));
  const filename = sanitizePdfFilename(body.filename);

  if (!rawHtml) {
    return noStoreJson({ error: '导出内容为空' }, { status: 400 });
  }

  const chromiumBin = await findChromiumBin();
  if (!chromiumBin) {
    return noStoreJson(
      { error: '当前运行环境未检测到 Chromium 渲染引擎，请使用 Docker 镜像部署或通过 Windows 客户端导出矢量 PDF' },
      { status: 503 }
    );
  }

  // v2.1.26：两层公平轮转；按租户 ID:用户 ID 限额，每用户最多 1 个运行 + 1 个排队任务。
  let lease: PdfRenderLease | null = null;
  try {
    lease = await getPdfRenderScheduler({
      maxConcurrent: runtimeSettings.pdf.renderConcurrency,
      maxQueue: runtimeSettings.pdf.renderQueueMax,
      queueTimeoutMs: runtimeSettings.pdf.renderQueueTimeoutMs,
    }).acquire({ tenantId: auth.user.tenantId || 'public', userId: String(auth.user.userId) }, req.signal);
  } catch (err) {
    if (err instanceof PdfRenderBusyError) {
      const message = err.reason === 'user_busy'
        ? '您已有 PDF 正在生成或排队，请稍后重试'
        : err.reason === 'queue_timeout'
          ? 'PDF 导出等待超时，请稍后重试'
          : '当前 PDF 导出任务较多，请稍后重试';
      return noStoreJson(
        { error: message, code: err.reason },
        { status: 429, headers: { 'Retry-After': String(err.retryAfterSeconds), 'Cache-Control': 'no-store' } },
      );
    }
    if (err instanceof PdfRenderAbortedError || req.signal.aborted) return new NextResponse(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    throw err;
  }

  const deadline = createRenderDeadline(req.signal, runtimeSettings.pdf.renderTimeoutMs);
  try {
    throwIfAborted(req.signal);
      return await sanitizeAndRenderPdf({ rawHtml, safeStyleCss, widthMm, heightMm, filename, chromiumBin, user: auth.user, tenantSchema, sanitizeTimeoutMs: runtimeSettings.pdf.sanitizeTimeoutMs, signal: deadline.signal });
  } catch (err) {
    if (deadline.didTimeout()) {
      return noStoreJson({ error: 'PDF 渲染超时，请减少单次导出的页数或图片后分批导出', code: 'PDF_RENDER_TIMEOUT' }, { status: 504, headers: { 'Cache-Control': 'no-store' } });
    }
    if (err instanceof PdfRenderAbortedError || req.signal.aborted) return new NextResponse(null, { status: 499, headers: { 'Cache-Control': 'no-store' } });
    throw err;
  } finally {
    deadline.dispose();
    lease?.release();
  }
}

const PDF_FILENAME_MAX_LENGTH = 120;

function sanitizePdfFilename(raw: unknown): string {
  const cleaned = typeof raw === 'string'
    ? raw
        .replace(/[\u0000-\u001F\u007F]/g, '')
        .replace(/[\\/:*?"<>|]/g, '_')
        .replace(/\.{2,}/g, '.')
        .trim()
    : '';
  const withoutExt = cleaned.replace(/\.pdf$/i, '').replace(/^[.\s]+|[.\s]+$/g, '');
  const safeBase = Array.from(withoutExt).slice(0, PDF_FILENAME_MAX_LENGTH - 4).join('').trim();
  return `${safeBase || '单据'}.pdf`;
}

type RenderPdfInput = {
  rawHtml: string;
  safeStyleCss: string;
  widthMm: number;
  heightMm: number;
  filename: string;
  chromiumBin: string;
  user: SessionUser;
  tenantSchema: string;
  sanitizeTimeoutMs: number;
  signal: AbortSignal;
};

async function sanitizeAndRenderPdf({ rawHtml, safeStyleCss, widthMm, heightMm, filename, chromiumBin, user, tenantSchema, sanitizeTimeoutMs, signal }: RenderPdfInput): Promise<NextResponse> {
  // 安全过滤：独立 worker 线程按白名单重建 HTML（带体积 / 元素数 / 深度上限与超时），再内联本地印章与商品图片
  let sanitized: { html: string; uploadRefs: string[] };
  try {
    sanitized = await sanitizePdfHtmlIsolated(rawHtml, { timeoutMs: sanitizeTimeoutMs, signal });
  } catch (err) {
    if (signal.aborted) throw new PdfRenderAbortedError();
    if (err instanceof PdfHtmlLimitError) {
      const message = err.code === 'too_deep'
        ? '单据内容嵌套层级过深，无法导出 PDF'
        : err.code === 'too_many_elements'
          ? '单据内容元素过多，请减少单次导出的页数'
          : '导出内容过大，请减少单次导出的页数';
      return noStoreJson({ error: message }, { status: err.code === 'too_large' ? 413 : 400 });
    }
    if (err instanceof PdfSanitizeTimeoutError) {
      return noStoreJson({ error: '单据内容处理超时，请减少单次导出的页数或图片后分批导出', code: 'PDF_RENDER_TIMEOUT' }, { status: 504, headers: { 'Cache-Control': 'no-store' } });
    }
    console.error('PDF HTML sanitize failed:', err);
    return noStoreJson({ error: '服务端矢量 PDF 生成失败，请稍后重试' }, { status: 500 });
  }
  throwIfAborted(signal);
  const safeHtml = await inlineLocalUploadImages(sanitized.html, sanitized.uploadRefs, user, tenantSchema, signal);
  throwIfAborted(signal);
  const pdfNonce = createCspNonce();
  const pdfCsp = buildPdfCsp(pdfNonce);

  const tmpId = crypto.randomUUID();
  const tmpDir = os.tmpdir();
  const htmlPath = path.join(tmpDir, `jh-erp-pdf-${tmpId}.html`);
  const pdfPath = path.join(tmpDir, `jh-erp-pdf-${tmpId}.pdf`);

  const bundledFontFaceCss = await awaitWithAbort(getBundledFontFaceCss(), signal);
  throwIfAborted(signal);
  const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta http-equiv="Content-Security-Policy" content="${pdfCsp}" />
  <meta charset="UTF-8" />
  <style nonce="${pdfNonce}">
    ${bundledFontFaceCss}
    ${pdfPageCss(widthMm, heightMm)}
    * {
      box-sizing: border-box;
      -webkit-print-color-adjust: exact !important;
      print-color-adjust: exact !important;
    }
    html, body {
      margin: 0;
      padding: 0;
      background: #ffffff;
      color: #000000;
      font-family: ${PRINT_BUNDLED_FONT_STACK};
    }
    .tractor-holes-deco {
      display: none !important;
    }
    ${PRINT_LAYOUT_CSS}
    ${safeStyleCss}
    ${printSheetSizeCss(widthMm, heightMm)}
    ${PRINT_CRISP_CSS}
  </style>
</head>
<body>${safeHtml}</body>
</html>`;

  try {
    await fs.writeFile(htmlPath, fullDoc, { encoding: 'utf-8', signal });
    throwIfAborted(signal);
    // 当前实现以每任务独立 Chromium CLI 生成 PDF；此处等效于 page.pdf() 的实际渲染起点。
    await runChromiumProcess(chromiumBin, [
      '--headless=new',
      // Docker 默认 seccomp 不允许非特权容器创建 Chromium 沙箱所需的用户命名空间，只能关闭沙箱；
      // v2.1.55 在 ARM64 上以 Compose 默认设置（seccomp 默认、no-new-privileges、UID 1001）复核：命名空间沙箱被 seccomp 拦截，
      // Alpine 自带的 setuid chrome-sandbox 因 no-new-privileges 与缺 CAP_SYS_ADMIN 也无法使用，--no-zygote 必须搭配 --no-sandbox。
      // 只有放宽容器安全设置（seccomp=unconfined 或加 SYS_ADMIN）才能启用沙箱，这比关闭 Chromium 沙箱的风险更大，故保持现状。
      // v2.1.54 起用以下参数收紧渲染进程作为补偿：禁止一切域名解析、关闭扩展/后台联网/组件更新/同步。
      // （不能用 --blink-settings=scriptEnabled=false：headless 的 --print-to-pdf 依赖页面脚本环境，会导致不出 PDF；
      //  页面本身由 CSP 禁止任何脚本。）
      // 输入另有 parse5 白名单净化 + 严格 CSP + 渲染超时与进程组回收。
      '--no-sandbox',
      '--disable-setuid-sandbox',
      '--host-resolver-rules=MAP * ~NOTFOUND',
      '--disable-extensions',
      '--disable-background-networking',
      '--disable-component-update',
      '--disable-sync',
      '--disable-default-apps',
      '--no-first-run',
      '--no-default-browser-check',
      '--disable-gpu',
      '--disable-dev-shm-usage',
      '--disable-software-rasterizer',
      '--no-pdf-header-footer',
      '--no-proxy-server',
      '--virtual-time-budget=5000',
      `--print-to-pdf=${pdfPath}`,
      `file://${htmlPath}`,
    ], signal);
    throwIfAborted(signal);
    const pdfBuf = await fs.readFile(pdfPath, { signal });
    throwIfAborted(signal);
    return new NextResponse(pdfBuf, {
      status: 200,
      headers: {
        'Content-Type': 'application/pdf',
        'Content-Disposition': `attachment; filename*=UTF-8''${encodeURIComponent(filename)}`,
        'X-Content-Type-Options': 'nosniff',
        'Cache-Control': 'no-store',
      },
    });
  } catch (err) {
    if (signal.aborted) throw new PdfRenderAbortedError();
    console.error('Vector PDF export failed:', err);
    return noStoreJson(
      { error: '服务端矢量 PDF 生成失败，请稍后重试' },
      { status: 500 }
    );
  } finally {
    await fs.unlink(htmlPath).catch(() => {});
    await fs.unlink(pdfPath).catch(() => {});
  }
}
