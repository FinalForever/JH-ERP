'use client';
import { blobToBase64, getMobileBridge, safeMobileFilename } from '@/lib/mobile-bridge';

import { serializeElementWithComputedStyles } from '@/lib/export-html';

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

export type PdfExportPayload = {
  html: string;
  styleCss: string;
  filename: string;
  widthMm: number;
  heightMm: number;
};

function retryDelayMs(retryAfter: string | null): number {
  if (retryAfter) {
    const seconds = Number(retryAfter);
    if (Number.isFinite(seconds)) return Math.max(1_000, Math.min(120_000, seconds * 1_000));
    const dateMs = Date.parse(retryAfter) - Date.now();
    if (Number.isFinite(dateMs)) return Math.max(1_000, Math.min(120_000, dateMs));
  }
  return 1_000;
}

function waitForRetry(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason || new DOMException('PDF export aborted', 'AbortError'));
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    const onAbort = () => {
      clearTimeout(timer);
      reject(signal?.reason || new DOMException('PDF export aborted', 'AbortError'));
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 429 按 Retry-After 自动重试一次；504 直接按状态码提示分批，不读取错误正文。 */
export async function requestPdfExport(payload: PdfExportPayload, signal?: AbortSignal, onRateLimited?: (delayMs: number) => void): Promise<Blob> {
  const body = JSON.stringify(payload);
  const send = () => fetch('/api/export/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body,
    ...(signal ? { signal } : {}),
  });
  let response = await send();
  if (response.status === 429) {
    const delay = retryDelayMs(response.headers.get('Retry-After'));
    onRateLimited?.(delay);
    await response.body?.cancel().catch(() => {});
    await waitForRetry(delay, signal);
    response = await send();
  }
  if (response.status === 504) {
    await response.body?.cancel().catch(() => {});
    throw new Error('PDF 渲染超时，请减少单次导出的页数或图片后分批导出。');
  }
  if (!response.ok) {
    if (response.status === 429) {
      await response.body?.cancel().catch(() => {});
      throw new Error('当前 PDF 导出任务较多，请稍后重试。');
    }
    const errData = await response.json().catch(() => ({}));
    throw new Error(errData.error || '导出矢量 PDF 失败');
  }
  return response.blob();
}

/**
 * 通过服务端 Chromium 渲染引擎导出真正的矢量 PDF（文字可选、无锯齿、精确毫米尺寸），
 * 在支持的浏览器中弹出目录选择保存对话框，其余浏览器直接下载。
 */
export async function exportOrderSheetsToPdf(
  containerNode: HTMLElement,
  filename: string,
  widthMm: number,
  heightMm: number,
  onRateLimited?: (delayMs: number) => void
): Promise<{ saved: boolean; cancelled?: boolean }> {
  const sanitizedBase = filename.replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_').trim() || '单据';
  const cleanName = sanitizedBase.endsWith('.pdf') ? sanitizedBase : `${sanitizedBase}.pdf`;
  const exportSnapshot = serializeElementWithComputedStyles(containerNode);

  const blob = await requestPdfExport({
      html: exportSnapshot.html,
      styleCss: exportSnapshot.styleCss,
      filename: cleanName,
      widthMm,
      heightMm,
  }, undefined, onRateLimited);
  const bridge = getMobileBridge();
  if (bridge) {
    const result = await bridge.sharePdf({ base64: await blobToBase64(blob), filename: safeMobileFilename(cleanName, 'pdf'), title: cleanName });
    return { saved: result.ok, cancelled: result.error === 'cancelled' };
  }

  // 现代 Chromium 浏览器支持弹出「选择目录保存」对话框
  const picker = (window as unknown as SaveFilePickerWindow).showSaveFilePicker;
  if (typeof picker === 'function') {
    try {
      const handle = await picker({
        suggestedName: cleanName,
        types: [{ description: 'PDF 文档', accept: { 'application/pdf': ['.pdf'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { saved: true };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return { saved: false, cancelled: true };
      }
      // 其他环境限制（如非 HTTPS）自动回退为标准浏览器下载
    }
  }

  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = cleanName;
  document.body.appendChild(link);
  link.click();
  link.remove();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
  return { saved: true };
}
