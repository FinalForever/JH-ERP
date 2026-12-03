/**
 * PDF 预览：用 pdf.js（legacy 构建，兼容 iOS 16 WKWebView）把服务器生成的 PDF 逐页渲染成 PNG，
 * 在分享面板和全屏放大中显示——预览的就是将要分享的同一份 PDF 文件。
 *
 * - 按需动态加载（独立 chunk），不影响首屏；
 * - 不启用 Web Worker：先导入 pdf.worker 模块（会设置 globalThis.pdfjsWorker），pdf.js 自动走主线程，
 *   避免 capacitor:// 自定义协议下 Worker 加载与 CSP 限制；单据 PDF 只有一两页，主线程渲染足够快；
 * - isEvalSupported=false：App CSP 不允许 eval。
 */

type PdfJs = typeof import('pdfjs-dist/legacy/build/pdf.mjs');

let loader: Promise<PdfJs> | null = null;

function loadPdfJs(): Promise<PdfJs> {
  if (!loader) {
    loader = (async () => {
      await import('pdfjs-dist/legacy/build/pdf.worker.mjs');
      return import('pdfjs-dist/legacy/build/pdf.mjs');
    })();
    loader.catch(() => { loader = null; });
  }
  return loader;
}

export interface PdfPreview {
  pages: string[];
  totalPages: number;
}

/** 计算渲染倍率：页面宽度渲染到约 targetWidth 像素（清晰且不超出 iOS 画布像素上限）。 */
export function previewScale(pageWidthPt: number, targetWidth = 1400, maxPixels = 12_000_000, pageHeightPt = pageWidthPt * 1.414): number {
  const width = Math.max(1, Number(pageWidthPt) || 1);
  const height = Math.max(1, Number(pageHeightPt) || 1);
  let scale = Math.min(4, Math.max(1, targetWidth / width));
  if (width * height * scale * scale > maxPixels) scale = Math.sqrt(maxPixels / (width * height));
  return Math.round(scale * 100) / 100;
}

export async function renderPdfPreview(blob: Blob, options: { maxPages?: number } = {}): Promise<PdfPreview> {
  const pdfjs = await loadPdfJs();
  const data = new Uint8Array(await blob.arrayBuffer());
  const task = pdfjs.getDocument({ data, isEvalSupported: false, useSystemFonts: true, isOffscreenCanvasSupported: false, disableAutoFetch: true });
  const doc = await task.promise;
  try {
    const total = doc.numPages;
    const count = Math.min(total, Math.max(1, options.maxPages ?? 10));
    const pages: string[] = [];
    for (let index = 1; index <= count; index += 1) {
      const page = await doc.getPage(index);
      const base = page.getViewport({ scale: 1 });
      const viewport = page.getViewport({ scale: previewScale(base.width, 1400, 12_000_000, base.height) });
      const canvas = document.createElement('canvas');
      canvas.width = Math.ceil(viewport.width);
      canvas.height = Math.ceil(viewport.height);
      const context = canvas.getContext('2d');
      if (!context) throw new Error('无法创建画布');
      context.fillStyle = '#ffffff';
      context.fillRect(0, 0, canvas.width, canvas.height);
      await page.render({ canvasContext: context, viewport }).promise;
      pages.push(canvas.toDataURL('image/png'));
      page.cleanup();
      canvas.width = 0;
      canvas.height = 0;
    }
    return { pages, totalPages: total };
  } finally {
    await doc.destroy();
  }
}
