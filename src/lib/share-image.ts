import { getMobileBridge, safeMobileFilename } from '@/lib/mobile-bridge';
import { toBlob, toPng } from 'html-to-image';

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

const HD_PNG_OPTIONS = {
  pixelRatio: 2,
  backgroundColor: '#ffffff',
  cacheBust: true,
};

/**
 * 将单据渲染节点生成 2 倍高清白底 PNG DataURL（供桌面端原生剪贴板/保存对话框使用）
 */
export async function renderElementToHdPngDataUrl(element: HTMLElement): Promise<string> {
  return toPng(element, HD_PNG_OPTIONS);
}

/**
 * 复制高清 PNG 图片到系统剪贴板，可直接 Ctrl+V 粘贴到微信聊天框等任意位置
 */
export async function copyElementPngToClipboard(element: HTMLElement): Promise<void> {
  if (getMobileBridge()) {
    const dataUrl = await toPng(element, HD_PNG_OPTIONS);
    const result = await getMobileBridge()!.shareImage({ dataUrl, filename: '分享图片.png', title: '分享图片' });
    if (!result.ok && result.error !== 'cancelled') throw new Error(result.error || '分享图片失败');
    return;
  }
  const blob = await toBlob(element, HD_PNG_OPTIONS);
  if (!blob) {
    throw new Error('生成图片失败，请重试');
  }
  if (typeof navigator === 'undefined' || !navigator.clipboard || typeof ClipboardItem === 'undefined') {
    throw new Error('当前浏览器环境不支持直接复制图片到剪贴板（请使用 HTTPS 访问或使用 Windows 桌面客户端，或改用「导出图片」）');
  }
  await navigator.clipboard.write([new ClipboardItem({ 'image/png': blob })]);
}

/**
 * 导出高清 PNG 图片到本地（支持选择保存目录对话框，不支持时自动触发浏览器下载）
 */
export async function saveElementPngToFile(
  element: HTMLElement,
  filename: string
): Promise<{ saved: boolean; cancelled?: boolean }> {
  const cleanName = filename.endsWith('.png') ? filename : `${filename}.png`;
  const bridge = getMobileBridge();
  if (bridge) {
    const dataUrl = await toPng(element, HD_PNG_OPTIONS);
    const result = await bridge.shareImage({ dataUrl, filename: safeMobileFilename(cleanName, 'png'), title: filename });
    if (result.ok) return { saved: true };
    return { saved: false, cancelled: result.error === 'cancelled' };
  }
  const blob = await toBlob(element, HD_PNG_OPTIONS);
  if (!blob) {
    throw new Error('生成 PNG 图片失败');
  }

  const picker = (window as unknown as SaveFilePickerWindow).showSaveFilePicker;
  if (typeof picker === 'function') {
    try {
      const handle = await picker({
        suggestedName: cleanName,
        types: [{ description: 'PNG 图片', accept: { 'image/png': ['.png'] } }],
      });
      const writable = await handle.createWritable();
      await writable.write(blob);
      await writable.close();
      return { saved: true };
    } catch (err) {
      if (err instanceof Error && err.name === 'AbortError') {
        return { saved: false, cancelled: true };
      }
      // 回退为普通下载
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

/**
 * 兼容保留：供客户对账单等模块调用的图片导出
 */
export async function exportOrShareHdPng(
  element: HTMLElement,
  filename: string,
  _title = '单据'
): Promise<{ mode: 'shared' | 'downloaded'; dataUrl: string }> {
  const dataUrl = await renderElementToHdPngDataUrl(element);
  const bridge = getMobileBridge();
  if (bridge) {
    const result = await bridge.shareImage({ dataUrl, filename: safeMobileFilename(filename, 'png'), title: _title });
    if (!result.ok && result.error !== 'cancelled') throw new Error(result.error || '分享图片失败');
    return { mode: 'shared', dataUrl };
  }
  await saveElementPngToFile(element, filename);
  return { mode: 'downloaded', dataUrl };
}
