import { enterTenantSchema } from '@/lib/prisma';
import { execFile } from 'child_process';
import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';
import { promisify } from 'util';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { isSafeUploadFilename, readUploadedFile } from '@/lib/upload';
import { requirePermission } from '@/lib/permissions';
import { buildPdfCsp, sanitizePdfHtml, sanitizePdfStyleSheet } from '@/lib/pdf-sanitize';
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
 * 将单据 HTML 中引用的本地受保护图片（/api/uploads/<uuid>.<ext>，如电子印章、商品缩略图）
 * 转换为内联 data URI，确保无头 Chromium 离线渲染 PDF 时无需 Cookie 也能完整绘制图片。
 */
async function inlineLocalUploadImages(html: string, tenantSchema: string): Promise<string> {
  const matches = Array.from(html.matchAll(/\/api\/uploads\/([0-9a-f-]+\.(?:jpg|png|webp))/gi));
  if (matches.length === 0) return html;

  const uniqueFiles = Array.from(new Set(matches.map((m) => m[1])));
  let out = html;
  for (const fname of uniqueFiles) {
    if (!isSafeUploadFilename(fname)) continue;
    try {
      const buf = await readUploadedFile(fname, tenantSchema);
      const ext = fname.split('.').pop()?.toLowerCase();
      const mime = ext === 'jpg' ? 'image/jpeg' : ext === 'webp' ? 'image/webp' : 'image/png';
      const dataUri = `data:${mime};base64,${buf.toString('base64')}`;
      out = out.split(`/api/uploads/${fname}`).join(dataUri);
    } catch {
      // ignore missing file
    }
  }
  return out;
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

  const body = await req.json().catch(() => ({}));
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

  // 安全过滤 script/iframe 标签，并内联本地印章与商品图片
  const safeHtml = await inlineLocalUploadImages(
    sanitizePdfHtml(rawHtml),
    tenantSchema
  );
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
