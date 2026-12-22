/**
 * v2.1.21：网页 ↔ Windows 客户端「原生（GDI）打印」桥接。
 * 版面由 print-native-layout.ts 生成；图片在网页里先转成 data: URL（客户端主进程不访问服务器）。
 */
import {
  type NativePrintLayout,
  buildNativePrintLayout,
  nativeLayoutImageSources,
  withNativeImageData,
} from './print-native-layout';
import { SAMPLE_PRINT_CONTEXT } from './print-template';
import { nativeSampleTemplate } from './print-native-sample';

export type DesktopPrintEngine = 'native' | 'chromium';

export interface NativePrintResult {
  ok: boolean;
  error?: string | null;
  engine?: string;
  printer?: string;
  pages?: number;
  dpiX?: number;
  dpiY?: number;
  actualWidthMm?: number;
  actualHeightMm?: number;
  paperMismatch?: boolean;
  timedOut?: boolean;
  faces?: Record<string, string>;
}

export interface NativePrintBridge {
  printNative?: (payload: {
    layout: NativePrintLayout;
    deviceName?: string;
    copies?: number;
    docName?: string;
    landscape?: boolean;
    showDialog?: boolean;
  }) => Promise<NativePrintResult>;
}

async function toDataUrl(src: string): Promise<string | null> {
  try {
    const res = await fetch(src, { credentials: 'same-origin' });
    if (!res.ok) return null;
    const blob = await res.blob();
    if (blob.type === 'image/png' || blob.type === 'image/jpeg') {
      return await new Promise<string | null>((resolve) => {
        const reader = new FileReader();
        reader.onload = () => resolve(typeof reader.result === 'string' ? reader.result : null);
        reader.onerror = () => resolve(null);
        reader.readAsDataURL(blob);
      });
    }
    // 其它格式（webp / svg / gif）先画到 canvas 再转 PNG
    const bitmap = await createImageBitmap(blob);
    const canvas = document.createElement('canvas');
    canvas.width = bitmap.width;
    canvas.height = bitmap.height;
    canvas.getContext('2d')?.drawImage(bitmap, 0, 0);
    return canvas.toDataURL('image/png');
  } catch {
    return null;
  }
}

/** 把版面里的图片地址转成 data: URL（失败的图片省略，不影响文字打印） */
export async function inlineNativeLayoutImages(layout: NativePrintLayout): Promise<NativePrintLayout> {
  const sources = nativeLayoutImageSources(layout);
  if (sources.length === 0) return layout;
  const entries = await Promise.all(sources.map(async (src) => [src, await toDataUrl(src)] as const));
  return withNativeImageData(layout, new Map(entries));
}

/** 「测试打印（原生）」：内置二等分销售单模板 + 示例数据 */
export function nativeTestPrintLayout(): NativePrintLayout {
  return buildNativePrintLayout(nativeSampleTemplate(), SAMPLE_PRINT_CONTEXT, { mode: 'hardware_print', printFont: 'template' });
}
