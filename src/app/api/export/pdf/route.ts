import { enterTenantSchema } from '@/lib/prisma';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth, type SessionUser } from '@/lib/auth';
import { isSafeUploadFilename, readUploadedFile } from '@/lib/upload';
import { canReadUploadedFile } from '@/lib/upload-access';
import { requirePermission } from '@/lib/permissions';
import {
  buildPdfCsp,
  PdfHtmlLimitError,
  PdfSanitizeTimeoutError,
  replaceImgUploadSources,
  sanitizePdfHtmlIsolated,
  sanitizePdfStyleSheet,
} from '@/lib/pdf-sanitize';
import { getPdfRenderLimiter, PdfRenderBusyError } from '@/lib/pdf-render-limiter';
import { pdfExportMaxBodyBytes, readBodyTextWithLimit, RequestBodyTooLargeError } from '@/lib/request-body-limit';
import { createCspNonce } from '@/lib/csp-policy';
import { PRINT_BUNDLED_FONT_STACK, PRINT_CRISP_CSS, PRINT_LAYOUT_CSS, pdfPageCss, printBundledFontFaceCss, printSheetSizeCss } from '@/lib/print-layout';

const execFileAsync = promisify(execFile);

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

/**
 * 将单据 <img> 引用的本地受保护图片（/api/uploads/<uuid>.<ext>，如电子印章、商品缩略图）
 * 转换为内联 data URI，确保无头 Chromium 离线渲染 PDF 时无需 Cookie 也能完整绘制图片。
 * v2.1.25：只替换净化后真实 <img> 标签的 src 属性；正文文字与 alt/title 中出现的同样路径保持原样（修复旧 I1）。
 * 每个文件先做文件名与按会话 schema 的读取授权检查（v2.1.24 起）。
 */
async function inlineLocalUploadImages(html: string, uploadRefs: string[], user: SessionUser, tenantSchema: string): Promise<string> {
  if (uploadRefs.length === 0) return html;
  const replacements = new Map<string, string>();
  for (const fname of Array.from(new Set(uploadRefs))) {
    if (!isSafeUploadFilename(fname)) continue;
    if (!(await canReadUploadedFile(user, tenantSchema, fname))) continue;
    try {
      const buf = await readUploadedFile(fname, tenantSchema);
      const ext = fname.split('.').pop()?.toLowerCase();
      const mime = ext === 'jpg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
      replacements.set(fname, `data:${mime};base64,${buf.toString('base64')}`);
    } catch {
      // ignore missing file
    }
  }
  return replaceImgUploadSources(html, replacements);
}

function pdfSanitizeTimeoutMs(): number {
  const value = Number.parseInt(String(process.env.PDF_SANITIZE_TIMEOUT_MS ?? ''), 10);
  return Number.isFinite(value) ? Math.max(500, Math.min(30_000, value)) : 5_000;
}

/**
 * 服务端真实矢量 PDF 生成接口：
 * 使用无头 Chromium + Noto CJK 中文字体将单据 HTML 渲染为真正的矢量 PDF（文字可选可复制、线条锐利、精确毫米纸张尺寸）
 */
export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  const permissionError0 = requirePermission(auth.user, 'sales.pdf');
  if (permissionError0) return permissionError0;
  const tenantSchema = auth.user.tenantSchema || 'public';
  enterTenantSchema(tenantSchema);

  // v2.1.25（N1）：本接口单独限制请求体（默认 5MB，可用 PDF_EXPORT_MAX_BODY_BYTES 调整），超限立即 413
  let body: Record<string, unknown> = {};
  try {
    const text = await readBodyTextWithLimit(req, pdfExportMaxBodyBytes());
    const parsed: unknown = text ? JSON.parse(text) : {};
    body = parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: `导出内容过大（超过 ${Math.round(err.limitBytes / 1024 / 1024)}MB），请减少单次导出的页数或图片` }, { status: 413 });
    }
    body = {};
  }
  enterTenantSchema(tenantSchema);
  const rawHtml = typeof body.html === 'string' ? body.html : '';
  let safeStyleCss = '';
  try {
    safeStyleCss = sanitizePdfStyleSheet(typeof body.styleCss === 'string' ? body.styleCss : '');
  } catch {
    return NextResponse.json({ error: 'PDF 导出样式无效或包含不允许的 CSS' }, { status: 400 });
  }
  const widthMm = Math.max(40, Math.min(500, Number(body.widthMm) || 210));
  const heightMm = Math.max(40, Math.min(500, Number(body.heightMm) || 297));
  const rawFilename = typeof body.filename === 'string' && body.filename.trim() ? body.filename.trim() : '单据.pdf';
  const filename = rawFilename.endsWith('.pdf') ? rawFilename : `${rawFilename}.pdf`;

  if (!rawHtml) {
    return NextResponse.json({ error: '导出内容为空' }, { status: 400 });
  }

  const chromiumBin = await findChromiumBin();
  if (!chromiumBin) {
    return NextResponse.json(
      { error: '当前运行环境未检测到 Chromium 渲染引擎，请使用 Docker 镜像部署或通过 Windows 客户端导出矢量 PDF' },
      { status: 503 }
    );
  }

  // v2.1.25（N1）：限制同时运行的导出数；排队已满、等待超时或同一用户并发过多时返回 429
  let releaseSlot: (() => void) | null = null;
  try {
    releaseSlot = await getPdfRenderLimiter().acquire(`${tenantSchema}:${auth.user.userId}`);
  } catch (err) {
    if (err instanceof PdfRenderBusyError) {
      return NextResponse.json(
        { error: err.reason === 'user_busy' ? '您已有 PDF 正在生成，请等待完成后再导出' : '当前 PDF 导出任务较多，请稍后重试' },
        { status: 429, headers: { 'Retry-After': '5' } },
      );
    }
    throw err;
  }

  try {
    return await sanitizeAndRenderPdf({ rawHtml, safeStyleCss, widthMm, heightMm, filename, chromiumBin, user: auth.user, tenantSchema });
  } finally {
    releaseSlot?.();
  }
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
};

async function sanitizeAndRenderPdf({ rawHtml, safeStyleCss, widthMm, heightMm, filename, chromiumBin, user, tenantSchema }: RenderPdfInput): Promise<NextResponse> {
  // 安全过滤：独立 worker 线程按白名单重建 HTML（带体积 / 元素数 / 深度上限与超时），再内联本地印章与商品图片
  let sanitized: { html: string; uploadRefs: string[] };
  try {
    sanitized = await sanitizePdfHtmlIsolated(rawHtml, { timeoutMs: pdfSanitizeTimeoutMs() });
  } catch (err) {
    if (err instanceof PdfHtmlLimitError) {
      const message = err.code === 'too_deep'
        ? '单据内容嵌套层级过深，无法导出 PDF'
        : err.code === 'too_many_elements'
          ? '单据内容元素过多，请减少单次导出的页数'
          : '导出内容过大，请减少单次导出的页数';
      return NextResponse.json({ error: message }, { status: err.code === 'too_large' ? 413 : 400 });
    }
    if (err instanceof PdfSanitizeTimeoutError) {
      return NextResponse.json({ error: '单据内容过于复杂，处理超时，无法导出 PDF' }, { status: 422 });
    }
    console.error('PDF HTML sanitize failed:', err);
    return NextResponse.json({ error: '服务端矢量 PDF 生成失败，请稍后重试' }, { status: 500 });
  }
  const safeHtml = await inlineLocalUploadImages(sanitized.html, sanitized.uploadRefs, user, tenantSchema);
  const pdfNonce = createCspNonce();
  const pdfCsp = buildPdfCsp(pdfNonce);

  const tmpId = crypto.randomUUID();
  const tmpDir = os.tmpdir();
  const htmlPath = path.join(tmpDir, `jh-erp-pdf-${tmpId}.html`);
  const pdfPath = path.join(tmpDir, `jh-erp-pdf-${tmpId}.pdf`);

  const fullDoc = `<!DOCTYPE html>
<html lang="zh-CN">
<head>
  <meta http-equiv="Content-Security-Policy" content="${pdfCsp}" />
  <meta charset="UTF-8" />
  <style nonce="${pdfNonce}">
    ${await getBundledFontFaceCss()}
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
    await fs.writeFile(htmlPath, fullDoc, 'utf-8');
    await execFileAsync(
      chromiumBin,
      [
	      '--headless=new',
	      '--no-sandbox',
	      '--disable-setuid-sandbox',
	      '--disable-gpu',
	      '--disable-dev-shm-usage',
	      '--disable-software-rasterizer',
	      '--no-pdf-header-footer',
	      '--no-proxy-server',
	      // v2.1.21：等内联字体解码 / 布局完成再出 PDF
	      '--virtual-time-budget=5000',
	      `--print-to-pdf=${pdfPath}`,
	      `file://${htmlPath}`,
      ],
      { timeout: 30000 }
    );

    const pdfBuf = await fs.readFile(pdfPath);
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
    console.error('Vector PDF export failed:', err);
    return NextResponse.json(
      { error: '服务端矢量 PDF 生成失败，请稍后重试' },
      { status: 500 }
    );
  } finally {
    await fs.unlink(htmlPath).catch(() => {});
    await fs.unlink(pdfPath).catch(() => {});
  }
}
