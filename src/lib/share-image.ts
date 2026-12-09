import { getMobileBridge, safeMobileFilename, blobToBase64 } from '@/lib/mobile-bridge';
import { encodePngSegments, type PngRasterSegment } from '@/lib/png-stream';
import { zipSync } from 'fflate';
import { toBlob, toCanvas, toPng } from 'html-to-image';

interface SaveFilePickerWindow extends Window {
  showSaveFilePicker?: (options: {
    suggestedName?: string;
    types?: Array<{ description: string; accept: Record<string, string[]> }>;
  }) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob) => Promise<void>;
      close: () => Promise<void>;
    }>;
  }>;
}

export const MAX_TRANSFERABLE_PNG_BYTES = 64 * 1024 * 1024;
export const LEGACY_DESKTOP_PNG_BYTES = 24 * 1024 * 1024;
export const MAX_IMAGE_EXPORT_PAGES_PER_FILE = 6;
const ZIP_OVERHEAD_ESTIMATE_PER_SEGMENT = 512;

export interface PngPageRange {
  startPage: number;
  endPage: number;
}

export interface PngExportPlan {
  format: 'png' | 'zip';
  ranges: PngPageRange[];
}

export interface ImageExportFile {
  blob: Blob;
  filename: string;
  mimeType: 'image/png' | 'application/zip';
  format: 'png' | 'zip';
  pageCount: number;
  segmentCount: number;
}

const HD_PNG_OPTIONS = {
  pixelRatio: 2,
  backgroundColor: '#ffffff',
  cacheBust: true,
};

function pngTooLargeMessage(size: number, limit: number): string {
  const sizeMb = (size / (1024 * 1024)).toFixed(1);
  const limitMb = Math.floor(limit / (1024 * 1024));
  return `PNG 图片约 ${sizeMb} MB，超过当前通道 ${limitMb} MB 的安全传输上限。未降低分辨率；请缩小清单范围后重试。`;
}

function zipTooLargeMessage(size: number): string {
  const limitMb = Math.floor(MAX_TRANSFERABLE_PNG_BYTES / (1024 * 1024));
  return `分段 PNG ZIP 约 ${(size / (1024 * 1024)).toFixed(1)} MB，超过 ${limitMb} MB 的安全传输上限。未降低分辨率；请缩小清单范围后重试。`;
}

export async function pngBlobToBytes(blob: Blob, maxBytes = MAX_TRANSFERABLE_PNG_BYTES): Promise<Uint8Array> {
  if (blob.size > maxBytes) throw new Error(pngTooLargeMessage(blob.size, maxBytes));
  return new Uint8Array(await blob.arrayBuffer());
}

export async function pngBlobToDataUrl(blob: Blob, maxBytes = MAX_TRANSFERABLE_PNG_BYTES): Promise<string> {
  if (blob.size > maxBytes) throw new Error(pngTooLargeMessage(blob.size, maxBytes));
  return `data:image/png;base64,${await blobToBase64(blob)}`;
}

export function planPngExport(pageCount: number): PngExportPlan {
  if (!Number.isSafeInteger(pageCount) || pageCount < 1) throw new Error('单据页数无效，无法导出图片');
  if (pageCount <= MAX_IMAGE_EXPORT_PAGES_PER_FILE) {
    return { format: 'png', ranges: [{ startPage: 1, endPage: pageCount }] };
  }
  const ranges: PngPageRange[] = [];
  for (let startPage = 1; startPage <= pageCount; startPage += MAX_IMAGE_EXPORT_PAGES_PER_FILE) {
    ranges.push({ startPage, endPage: Math.min(pageCount, startPage + MAX_IMAGE_EXPORT_PAGES_PER_FILE - 1) });
  }
  return { format: 'zip', ranges };
}

function cleanImageBaseName(filename: string): string {
  const base = filename.replace(/\.(?:png|zip)$/i, '').replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim();
  return base || '单据';
}

export function pngSegmentFilename(baseFilename: string, startPage: number, endPage: number, totalPages: number): string {
  const width = Math.max(2, String(totalPages).length);
  const base = cleanImageBaseName(baseFilename);
  return `${base}_第${String(startPage).padStart(width, '0')}-${String(endPage).padStart(width, '0')}页.png`;
}

export async function buildSegmentedPngZip(
  segments: readonly (PngPageRange & { blob: Blob })[],
  baseFilename: string,
  totalPages: number,
): Promise<Blob> {
  if (segments.length < 2 || !Number.isSafeInteger(totalPages) || totalPages < 1) {
    throw new Error('分段 PNG ZIP 内容无效');
  }
  const files: Record<string, Uint8Array> = {};
  let expectedPage = 1;
  let projectedZipBytes = 22;
  for (const segment of segments) {
    if (segment.startPage !== expectedPage || segment.endPage < segment.startPage || segment.endPage > totalPages) {
      throw new Error('分段 PNG 页码不连续');
    }
    projectedZipBytes += segment.blob.size + ZIP_OVERHEAD_ESTIMATE_PER_SEGMENT;
    if (!Number.isSafeInteger(projectedZipBytes) || projectedZipBytes > MAX_TRANSFERABLE_PNG_BYTES) {
      throw new Error(zipTooLargeMessage(projectedZipBytes));
    }
    const bytes = new Uint8Array(await segment.blob.arrayBuffer());
    files[pngSegmentFilename(baseFilename, segment.startPage, segment.endPage, totalPages)] = bytes;
    expectedPage = segment.endPage + 1;
  }
  if (expectedPage !== totalPages + 1) throw new Error('分段 PNG 未覆盖全部页面');
  // PNG entries are already compressed; ZIP store mode avoids needless recompression on the UI thread.
  const compressed = zipSync(files, { level: 0 });
  if (compressed.byteLength > MAX_TRANSFERABLE_PNG_BYTES) {
    throw new Error(zipTooLargeMessage(compressed.byteLength));
  }
  if (!(compressed.buffer instanceof ArrayBuffer)) {
    throw new Error('ZIP 归档必须使用普通 ArrayBuffer');
  }
  return new Blob([compressed as Uint8Array<ArrayBuffer>], { type: 'application/zip' });
}

function exportDivider(): HTMLDivElement {
  const divider = document.createElement('div');
  divider.dataset.imageExportPageDivider = 'true';
  Object.assign(divider.style, {
    display: 'block',
    flex: '0 0 1px',
    width: '100%',
    height: '1px',
    minHeight: '1px',
    boxSizing: 'border-box',
    borderTop: '1px dashed #d1d5db',
    backgroundColor: 'transparent',
  });
  return divider;
}

function pageSheets(element: HTMLElement): HTMLElement[] {
  return Array.from(element.children).filter(
    (child): child is HTMLElement => child instanceof HTMLElement && child.classList.contains('erp-print-sheet'),
  );
}

/**
 * 多页单据预览保持页面紧邻；导出的长 PNG 则在克隆画布中加浅灰虚线，
 * 不改变可见预览、打印或 PDF 的页尺寸与布局。
 */
async function renderWithExportPageDividers<T>(
  element: HTMLElement,
  render: (node: HTMLElement) => Promise<T>,
): Promise<T> {
  const sheets = pageSheets(element);
  if (sheets.length < 2) return render(element);

  const clone = element.cloneNode(true) as HTMLElement;
  clone.style.gap = '0';
  clone.style.backgroundColor = '#ffffff';
  const clonedSheets = pageSheets(clone);
  for (const sheet of clonedSheets.slice(0, -1)) sheet.after(exportDivider());

  // html-to-image serializes the captured node itself into SVG foreignObject.
  // Keep its root at normal coordinates; only the un-captured host is offscreen.
  const captureHost = document.createElement('div');
  captureHost.dataset.imageExportHost = 'true';
  Object.assign(captureHost.style, {
    position: 'fixed',
    left: '-100000px',
    top: '0',
    zIndex: '-1',
    pointerEvents: 'none',
    display: 'inline-block',
    width: 'max-content',
  });
  captureHost.setAttribute('aria-hidden', 'true');
  captureHost.appendChild(clone);
  document.body.appendChild(captureHost);
  try {
    return await render(clone);
  } finally {
    captureHost.remove();
  }
}

function pixelSize(node: HTMLElement): { width: number; height: number } {
  const style = window.getComputedStyle(node);
  const borderLeft = Number.parseFloat(style.borderLeftWidth) || 0;
  const borderRight = Number.parseFloat(style.borderRightWidth) || 0;
  const borderTop = Number.parseFloat(style.borderTopWidth) || 0;
  const borderBottom = Number.parseFloat(style.borderBottomWidth) || 0;
  const width = Math.floor((node.clientWidth + borderLeft + borderRight) * HD_PNG_OPTIONS.pixelRatio);
  const height = Math.floor((node.clientHeight + borderTop + borderBottom) * HD_PNG_OPTIONS.pixelRatio);
  if (!Number.isSafeInteger(width) || !Number.isSafeInteger(height) || width < 1 || height < 1) {
    throw new Error('无法读取打印页尺寸，请重试导出图片');
  }
  return { width, height };
}

function setVisiblePage(
  children: HTMLElement[],
  sheets: HTMLElement[],
  dividers: HTMLElement[],
  pageIndex: number,
  originalDisplays: Map<HTMLElement, string>,
): void {
  for (const child of children) {
    const isPage = child === sheets[pageIndex];
    const isFollowingDivider = child === dividers[pageIndex];
    child.style.display = isPage || isFollowingDivider ? originalDisplays.get(child) || '' : 'none';
  }
}

async function renderMultiPagePngBlob(
  element: HTMLElement,
  sourceSheets: HTMLElement[],
  startIndex = 0,
  endIndex = sourceSheets.length,
): Promise<Blob> {
  const clone = element.cloneNode(true) as HTMLElement;
  clone.style.gap = '0';
  clone.style.backgroundColor = '#ffffff';
  const allSheets = pageSheets(clone);
  if (allSheets.length !== sourceSheets.length || startIndex < 0 || endIndex > allSheets.length || startIndex >= endIndex) {
    throw new Error('打印页结构已变化，请重试导出图片');
  }
  const selectedSheets = allSheets.slice(startIndex, endIndex);
  for (const sheet of allSheets) {
    if (!selectedSheets.includes(sheet)) sheet.remove();
  }
  const sheets = pageSheets(clone);
  if (sheets.length !== endIndex - startIndex || sheets.length < 1) {
    throw new Error('打印页结构已变化，请重试导出图片');
  }

  const dividers: HTMLElement[] = [];
  for (const sheet of sheets.slice(0, -1)) {
    const divider = exportDivider();
    sheet.after(divider);
    dividers.push(divider);
  }
  const children = Array.from(clone.children).filter((child): child is HTMLElement => child instanceof HTMLElement);
  const originalDisplays = new Map(children.map((child) => [child, child.style.display]));

  const captureHost = document.createElement('div');
  captureHost.dataset.imageExportHost = 'true';
  Object.assign(captureHost.style, {
    position: 'fixed',
    left: '-100000px',
    top: '0',
    zIndex: '-1',
    pointerEvents: 'none',
    display: 'inline-block',
    width: 'max-content',
  });
  captureHost.setAttribute('aria-hidden', 'true');
  captureHost.appendChild(clone);
  document.body.appendChild(captureHost);

  try {
    // Measure each page in the same root layout used by the v2.1.39 clone capture.
    const dimensions = sheets.map((_, index) => {
      setVisiblePage(children, sheets, dividers, index, originalDisplays);
      return pixelSize(clone);
    });
    for (const child of children) child.style.display = originalDisplays.get(child) || '';

    const width = dimensions[0].width;
    if (dimensions.some((size) => size.width !== width)) {
      throw new Error('多页单据的页面宽度不一致，无法合成为一张 PNG');
    }

    const segments: PngRasterSegment[] = dimensions.map((size, index) => {
      let canvas: HTMLCanvasElement | null = null;
      let disposed = false;
      return {
        width: size.width,
        height: size.height,
        readRows: async (y, rowCount) => {
          if (disposed) throw new Error('打印页像素数据已释放');
          if (!canvas) {
            setVisiblePage(children, sheets, dividers, index, originalDisplays);
            canvas = await toCanvas(clone, HD_PNG_OPTIONS);
            if (canvas.width !== size.width || canvas.height !== size.height) {
              canvas.width = 0;
              canvas.height = 0;
              canvas = null;
              throw new Error('打印页捕获尺寸发生变化，请重试导出图片');
            }
          }
          const context = canvas.getContext('2d', { willReadFrequently: true });
          if (!context) throw new Error('无法读取打印页像素数据');
          return context.getImageData(0, y, size.width, rowCount).data;
        },
        dispose: () => {
          if (disposed) return;
          disposed = true;
          if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
            canvas = null;
          }
          for (const child of children) child.style.display = originalDisplays.get(child) || '';
        },
      };
    });

    return await encodePngSegments(segments);
  } finally {
    captureHost.remove();
  }
}

/** Render a two-times PNG blob for short documents; long documents use the ZIP export below. */
export async function renderElementToHdPngBlob(element: HTMLElement): Promise<Blob> {
  const sheets = pageSheets(element);
  if (sheets.length > MAX_IMAGE_EXPORT_PAGES_PER_FILE) {
    throw new Error('超过6页的单据不能作为一张 PNG 处理，请使用「导出图片」生成分段 PNG ZIP');
  }
  if (sheets.length > 1) return renderMultiPagePngBlob(element, sheets);

  const blob = await renderWithExportPageDividers(element, (node) => toBlob(node, HD_PNG_OPTIONS));
  if (!blob) throw new Error('生成 PNG 图片失败');
  return blob;
}

/** A bounded image preview: long documents show only the first six pages. */
export async function renderElementToHdPngPreview(element: HTMLElement): Promise<{
  dataUrl: string;
  pageCount: number;
  previewPageCount: number;
}> {
  const sheets = pageSheets(element);
  const pageCount = Math.max(1, sheets.length);
  const previewPageCount = Math.min(pageCount, MAX_IMAGE_EXPORT_PAGES_PER_FILE);
  if (pageCount <= MAX_IMAGE_EXPORT_PAGES_PER_FILE) {
    return {
      dataUrl: await toPng(element, { ...HD_PNG_OPTIONS, cacheBust: false }),
      pageCount,
      previewPageCount,
    };
  }

  const clone = element.cloneNode(true) as HTMLElement;
  pageSheets(clone).slice(MAX_IMAGE_EXPORT_PAGES_PER_FILE).forEach((sheet) => sheet.remove());
  const captureHost = document.createElement('div');
  captureHost.dataset.imageExportHost = 'true';
  Object.assign(captureHost.style, {
    position: 'fixed', left: '-100000px', top: '0', zIndex: '-1',
    pointerEvents: 'none', display: 'inline-block', width: 'max-content',
  });
  captureHost.setAttribute('aria-hidden', 'true');
  captureHost.appendChild(clone);
  document.body.appendChild(captureHost);
  try {
    return {
      dataUrl: await toPng(clone, { ...HD_PNG_OPTIONS, cacheBust: false }),
      pageCount,
      previewPageCount,
    };
  } finally {
    captureHost.remove();
  }
}

export async function renderElementToImageExportFile(
  element: HTMLElement,
  filename: string,
  options: { onProgress?: (progress: { completedSegments: number; totalSegments: number }) => void } = {},
): Promise<ImageExportFile> {
  const sheets = pageSheets(element);
  const pageCount = Math.max(1, sheets.length);
  const plan = planPngExport(pageCount);
  const baseName = cleanImageBaseName(filename);
  if (plan.format === 'png') {
    const blob = await renderElementToHdPngBlob(element);
    if (blob.size > MAX_TRANSFERABLE_PNG_BYTES) throw new Error(pngTooLargeMessage(blob.size, MAX_TRANSFERABLE_PNG_BYTES));
    return { blob, filename: `${baseName}.png`, mimeType: 'image/png', format: 'png', pageCount, segmentCount: 1 };
  }

  const segments: Array<PngPageRange & { blob: Blob }> = [];
  let projectedZipBytes = 22;
  for (const [index, range] of plan.ranges.entries()) {
    const blob = await renderMultiPagePngBlob(element, sheets, range.startPage - 1, range.endPage);
    projectedZipBytes += blob.size + ZIP_OVERHEAD_ESTIMATE_PER_SEGMENT;
    if (!Number.isSafeInteger(projectedZipBytes) || projectedZipBytes > MAX_TRANSFERABLE_PNG_BYTES) {
      throw new Error(zipTooLargeMessage(projectedZipBytes));
    }
    segments.push({ ...range, blob });
    options.onProgress?.({ completedSegments: index + 1, totalSegments: plan.ranges.length });
  }
  const blob = await buildSegmentedPngZip(segments, baseName, pageCount);
  return { blob, filename: `${baseName}.zip`, mimeType: 'application/zip', format: 'zip', pageCount, segmentCount: segments.length };
}

/**
 * Render a two-times PNG DataURL for legacy desktop/mobile bridge consumers.
 * Prefer the byte-based desktop bridge for large images to avoid Base64 IPC overhead.
 */
export async function renderElementToHdPngDataUrl(
  element: HTMLElement,
  maxBytes = MAX_TRANSFERABLE_PNG_BYTES,
): Promise<string> {
  return pngBlobToDataUrl(await renderElementToHdPngBlob(element), maxBytes);
}

export async function renderElementToHdPngBytes(element: HTMLElement): Promise<Uint8Array> {
  return pngBlobToBytes(await renderElementToHdPngBlob(element));
}

/**
 * Copy a high-resolution PNG to the system clipboard, available for pasting into chat apps.
 */
export async function copyElementPngToClipboard(element: HTMLElement): Promise<void> {
  const blob = await renderElementToHdPngBlob(element);
  const bridge = getMobileBridge();
  if (bridge) {
    const dataUrl = await pngBlobToDataUrl(blob);
    const result = await bridge.shareImage({ dataUrl, filename: '分享图片.png', title: '分享图片' });
    if (!result.ok && result.error !== 'cancelled') throw new Error(result.error || '分享图片失败');
    return;
  }
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof ClipboardItem === 'undefined') {
    throw new Error('当前浏览器环境不支持直接复制图片到剪贴板（请使用 HTTPS 访问或使用 Windows 桌面客户端，或改用「导出图片」）');
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

/** Save or share a rendered PNG/ZIP file through the platform's native file path. */
export async function saveImageExportBlobToFile(
  blob: Blob,
  filename: string,
  mimeType: ImageExportFile['mimeType'],
): Promise<{ saved: boolean; cancelled?: boolean }> {
  const extension = mimeType === 'application/zip' ? 'zip' : 'png';
  const cleanName = `${cleanImageBaseName(filename)}.${extension}`;
  const bridge = getMobileBridge();
  if (bridge) {
    const result = mimeType === 'image/png'
      ? await bridge.shareImage({ dataUrl: await pngBlobToDataUrl(blob), filename: safeMobileFilename(cleanName, 'png'), title: cleanName })
      : await bridge.shareFile({ base64: await blobToBase64(blob), filename: safeMobileFilename(cleanName, 'zip'), mimeType, title: cleanName });
    if (result.ok) return { saved: true };
    return { saved: false, cancelled: result.error === 'cancelled' };
  }

  const picker = (window as unknown as SaveFilePickerWindow).showSaveFilePicker;
  if (typeof picker === 'function') {
    try {
      const handle = await picker({
        suggestedName: cleanName,
        types: [{ description: extension === 'zip' ? 'ZIP 压缩文件' : 'PNG 图片', accept: { [mimeType]: [`.${extension}`] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { saved: true };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return { saved: false, cancelled: true };
      }
      // Fall back to a normal browser download for unsupported or failed pickers.
    }
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = cleanName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { saved: true };
}

export async function saveElementImageExportToFile(
  element: HTMLElement,
  filename: string,
): Promise<{ saved: boolean; cancelled?: boolean; filename: string; format: ImageExportFile['format']; pageCount: number; segmentCount: number }> {
  const file = await renderElementToImageExportFile(element, filename);
  const result = await saveImageExportBlobToFile(file.blob, file.filename, file.mimeType);
  return { ...result, filename: file.filename, format: file.format, pageCount: file.pageCount, segmentCount: file.segmentCount };
}

/** Compatibility PNG-only entry point for older short-document callers. */
export async function saveElementPngToFile(
  element: HTMLElement,
  filename: string,
): Promise<{ saved: boolean; cancelled?: boolean }> {
  const file = await renderElementToImageExportFile(element, filename);
  return saveImageExportBlobToFile(file.blob, file.filename, file.mimeType);
}

/**
 * Compatibility helper used by older document modules that expect the encoded DataURL.
 */
export async function exportOrShareHdPng(
  element: HTMLElement,
  filename: string,
  _title = '单据',
): Promise<{ mode: 'shared' | 'downloaded'; filename: string; format: ImageExportFile['format']; mimeType: ImageExportFile['mimeType'] }> {
  const file = await renderElementToImageExportFile(element, filename);
  const bridge = getMobileBridge();
  if (bridge) {
    const result = file.format === 'png'
      ? await bridge.shareImage({ dataUrl: await pngBlobToDataUrl(file.blob), filename: safeMobileFilename(file.filename, 'png'), title: _title })
      : await bridge.shareFile({ base64: await blobToBase64(file.blob), filename: safeMobileFilename(file.filename, 'zip'), mimeType: file.mimeType, title: _title });
    if (!result.ok && result.error !== 'cancelled') throw new Error(result.error || '分享图片失败');
    return { mode: 'shared', filename: file.filename, format: file.format, mimeType: file.mimeType };
  }
  await saveImageExportBlobToFile(file.blob, file.filename, file.mimeType);
  return { mode: 'downloaded', filename: file.filename, format: file.format, mimeType: file.mimeType };
}
