/**
 * 平台无关的原生能力访问层：只通过 window.erpMobile（iOS 由 mobile/www/erp-mobile-bridge.js 注入，
 * 未来 Android 壳实现同名接口即可）。在普通浏览器中预览时返回 null，各功能给出「仅 App 内可用」提示。
 */
import {
  blobToBase64,
  describeMobileResult,
  getMobileBridge,
  safeMobileFilename,
  shareZipBlobWithMobileBridge,
  type ErpMobileBridge,
  type MobileResult,
} from '../../../../src/lib/mobile-bridge.ts';

export type { ErpMobileBridge, MobileResult };
export { blobToBase64, describeMobileResult, safeMobileFilename };

interface ExtendedBridge extends ErpMobileBridge {
  getAppInfo?: () => Promise<{ version?: string; build?: string; platform?: string }>;
  clientId?: string;
  clearAuthContext?: () => Promise<boolean>;
}

export function bridge(): ExtendedBridge | null {
  return getMobileBridge() as ExtendedBridge | null;
}

export function isNativeApp(): boolean {
  return bridge() !== null;
}

export async function openServerSettings(): Promise<boolean> {
  const native = bridge();
  if (!native) return false;
  return native.openServerSettings();
}

export async function getServerUrl(): Promise<string | null> {
  const native = bridge();
  if (!native) return typeof window !== 'undefined' ? window.location.origin : null;
  try { return await native.getServerUrl(); } catch { return null; }
}

export async function getAppInfo(): Promise<{ version: string; build: string; platform: string }> {
  const native = bridge();
  const fallback = { version: native?.appVersion || '', build: '', platform: native?.platform || 'web' };
  if (!native?.getAppInfo) return fallback;
  try {
    const info = await native.getAppInfo();
    return { version: info?.version || fallback.version, build: info?.build || '', platform: info?.platform || fallback.platform };
  } catch {
    return fallback;
  }
}

/** 把 PDF Blob 交给系统分享面板（存储到「文件」、微信、AirDrop…）。 */
export async function sharePdfBlob(blob: Blob, filename: string): Promise<MobileResult> {
  const native = bridge();
  const name = safeMobileFilename(filename, 'pdf');
  if (!native) {
    downloadInBrowser(blob, name);
    return { ok: true };
  }
  return native.sharePdf({ base64: await blobToBase64(blob), filename: name, title: name });
}

export async function shareImageDataUrl(dataUrl: string, filename: string): Promise<MobileResult> {
  const native = bridge();
  const name = safeMobileFilename(filename, 'png');
  if (!native) {
    const response = await fetch(dataUrl);
    downloadInBrowser(await response.blob(), name);
    return { ok: true };
  }
  return native.shareImage({ dataUrl, filename: name, title: name });
}

export async function shareFileBlob(blob: Blob, filename: string, mimeType: string): Promise<MobileResult> {
  const native = bridge();
  const extension = mimeType === 'application/zip' ? 'zip' : 'bin';
  const name = safeMobileFilename(filename, extension);
  if (!native) {
    downloadInBrowser(blob, name);
    return { ok: true };
  }
  if (mimeType === 'application/zip') return shareZipBlobWithMobileBridge(blob, name, name, native);
  return native.shareFile({ base64: await blobToBase64(blob), filename: name, mimeType, title: name });
}

export async function printPdfBlob(blob: Blob, jobName: string): Promise<MobileResult> {
  const native = bridge();
  if (!native) {
    const url = URL.createObjectURL(blob);
    window.open(url, '_blank');
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return { ok: true };
  }
  return native.printPdf({ base64: await blobToBase64(blob), jobName });
}

/** 服务器附件（Excel 导出等）：App 内由原生桥带令牌下载后分享。 */
export async function downloadApiFile(url: string, fallbackName?: string): Promise<MobileResult> {
  const native = bridge();
  if (native?.downloadFile) return native.downloadFile(url, fallbackName);
  window.location.href = url;
  return { ok: true };
}

function downloadInBrowser(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}
