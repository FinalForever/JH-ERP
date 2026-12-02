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

/**
 * 通过服务端 Chromium 渲染引擎导出真正的矢量 PDF（文字可选、无锯齿、精确毫米尺寸），
 * 在支持的浏览器中弹出目录选择保存对话框，其余浏览器直接下载。
 */
export async function exportOrderSheetsToPdf(
  containerNode: HTMLElement,
  filename: string,
  widthMm: number,
  heightMm: number
): Promise<{ saved: boolean; cancelled?: boolean }> {
  const cleanName = filename.endsWith('.pdf') ? filename : `${filename}.pdf`;
  const exportSnapshot = serializeElementWithComputedStyles(containerNode);

  const res = await fetch('/api/export/pdf', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      html: exportSnapshot.html,
      styleCss: exportSnapshot.styleCss,
      filename: cleanName,
      widthMm,
      heightMm,
    }),
  });

  if (!res.ok) {
    const errData = await res.json().catch(() => ({}));
    throw new Error(errData.error || '导出矢量 PDF 失败');
  }

  const blob = await res.blob();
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
