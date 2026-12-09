/**
 * v2.1.11：移动客户端（Capacitor 壳）原生桥的 Web 端封装。
 *
 * 移动 App 在页面加载前由原生层注入 `window.erpMobile`（见 mobile/www/erp-mobile-bridge.js），
 * 结构尽量对齐 Windows 客户端的 `window.erpDesktop`。普通浏览器 / PWA / Windows 客户端中
 * `window.erpMobile` 不存在，本文件所有函数都会安全地返回 null / false，调用方按原有流程处理。
 *
 * 平台：当前交付 iOS；Android 预留（platform === 'android' 时同一套接口，由 Android 壳实现）。
 */

export type MobilePlatform = 'ios' | 'android';

export interface MobileResult {
  ok: boolean;
  /** 'cancelled' 表示用户主动取消（扫码、分享、打印），调用方不应提示为错误 */
  error?: string | null;
}

export interface MobileScanResult extends MobileResult {
  text?: string;
  format?: string | number | null;
}

export interface MobileFilePayload {
  /** 不带 data: 前缀的 base64 */
  base64: string;
  filename: string;
  mimeType: string;
}

export const MAX_LEGACY_MOBILE_FILE_BYTES = 64 * 1024 * 1024;
export const MAX_MOBILE_ZIP_CHUNK_BYTES = 1024 * 1024;
export const MAX_MOBILE_ZIP_TRANSFER_BYTES = 1024 * 1024 * 1024;

export interface ErpMobileBridge {
  isMobile: true;
  platform: MobilePlatform;
  appVersion?: string;
  /** 已保存的服务器地址（origin，带末尾斜杠） */
  getServerUrl: () => Promise<string | null>;
  /** 回到已保存服务器的首页 */
  returnToServer: () => Promise<boolean>;
  /** 打开本地「服务器设置」页（切换服务器） */
  openServerSettings: () => Promise<boolean>;
  scanBarcode: (options?: { prompt?: string }) => Promise<MobileScanResult>;
  /** 系统分享面板：可存储到「文件」、发送微信、AirDrop 等 */
  shareFile: (payload: MobileFilePayload & { title?: string }) => Promise<MobileResult>;
  /** v2.1.52：ZIP 超过旧整包上限时，原生端按序写入临时文件后再打开分享面板。 */
  beginShareZipTransfer?: (payload: { filename: string; title: string; expectedBytes: number }) => Promise<MobileResult & { transferId?: string }>;
  appendShareZipChunk?: (payload: { transferId: string; sequence: number; base64: string }) => Promise<MobileResult>;
  completeShareZipTransfer?: (payload: { transferId: string; totalBytes: number; chunkCount: number }) => Promise<MobileResult>;
  cancelShareZipTransfer?: (payload: { transferId: string }) => Promise<MobileResult>;
  sharePdf: (payload: { base64: string; filename: string; title?: string }) => Promise<MobileResult>;
  shareImage: (payload: { dataUrl: string; filename: string; title?: string }) => Promise<MobileResult>;
  /** 与 shareFile 相同，语义上用于「保存到文件」 */
  saveFile: (payload: MobileFilePayload) => Promise<MobileResult>;
  /** 系统打印（iOS AirPrint / Android 打印服务），打印服务端生成的矢量 PDF */
  printPdf: (payload: { base64: string; jobName: string }) => Promise<MobileResult>;
  /** 系统打印 HTML（无服务端 PDF 时的兜底，样式还原度低于 printPdf） */
  printHtml: (payload: { html: string; jobName: string }) => Promise<MobileResult>;
  /** 带登录令牌下载服务器 /api 附件并交给系统分享面板（App Build 5+） */
  downloadFile?: (url: string, fallbackName?: string) => Promise<MobileResult>;
  /** 直接登录凭据仅经原生 Keychain / Keystore 生物识别保护；不可写入 Web 存储。 */
  biometricLoginStatus?: () => Promise<{ available: boolean; enabled: boolean; biometryType: string; reason: string }>;
  saveBiometricLoginCredential?: (payload: { serverUrl: string; account: string; username: string; password: string }) => Promise<MobileResult>;
  getBiometricLoginCredential?: (payload: { serverUrl: string; reason?: string }) => Promise<MobileResult & { credential?: { serverUrl: string; account: string; username: string; password: string } }>;
  clearBiometricLoginCredential?: () => Promise<MobileResult>;
}

type BridgeWindow = Window & { erpMobile?: Partial<ErpMobileBridge> };

/** 校验注入对象的最小形状，防止页面里被随意赋值的同名对象被误认为原生桥。 */
export function isMobileBridge(candidate: unknown): candidate is ErpMobileBridge {
  if (!candidate || typeof candidate !== 'object') return false;
  const bridge = candidate as Partial<ErpMobileBridge>;
  return bridge.isMobile === true
    && (bridge.platform === 'ios' || bridge.platform === 'android')
    && typeof bridge.scanBarcode === 'function'
    && typeof bridge.shareFile === 'function'
    && typeof bridge.printPdf === 'function';
}

export function getMobileBridge(win: unknown = typeof window !== 'undefined' ? window : undefined): ErpMobileBridge | null {
  if (!win) return null;
  const candidate = (win as BridgeWindow).erpMobile;
  return isMobileBridge(candidate) ? candidate : null;
}

/**
 * 触发服务器附件下载（Excel 导出等）。浏览器/Windows 客户端沿用整页地址下载；
 * iOS App 内不能把 WebView 跳到 /api 地址，改由原生桥带令牌拉取后交给系统分享面板。
 */
export function openApiDownload(url: string, bridge: ErpMobileBridge | null = getMobileBridge()): void {
  if (bridge?.downloadFile) {
    void bridge.downloadFile(url);
    return;
  }
  window.location.href = url;
}

export function isMobileClient(win?: unknown): boolean {
  return getMobileBridge(win) !== null;
}

/** 扫码结果最长保留长度（条码/二维码均远小于此值；超长视为异常输入）。 */
export const MAX_SCAN_TEXT_LENGTH = 256;

/**
 * 规范化摄像头扫码结果：去掉首尾空白与控制字符（部分二维码末尾带 \r\n / GS 分隔符），
 * 空串或超长返回 null。结果与扫码枪输入后回车得到的文本一致。
 */
export function normalizeScanText(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const cleaned = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!cleaned || cleaned.length > MAX_SCAN_TEXT_LENGTH) return null;
  return cleaned;
}

export type ScanOutcome =
  | { status: 'ok'; text: string }
  | { status: 'cancelled' }
  | { status: 'unavailable' }
  | { status: 'error'; message: string };

/** 调起摄像头扫码；取消不算错误。 */
export async function scanWithMobileCamera(bridge: ErpMobileBridge | null = getMobileBridge(), prompt?: string): Promise<ScanOutcome> {
  if (!bridge) return { status: 'unavailable' };
  try {
    const result = await bridge.scanBarcode(prompt ? { prompt } : undefined);
    if (!result?.ok) {
      if (result?.error === 'cancelled') return { status: 'cancelled' };
      return { status: 'error', message: result?.error || '扫码失败' };
    }
    const text = normalizeScanText(result.text);
    if (!text) return { status: 'error', message: '未识别到有效条码' };
    return { status: 'ok', text };
  } catch (err) {
    return { status: 'error', message: err instanceof Error ? err.message : '扫码失败' };
  }
}

interface BarcodeCandidateVariant {
  barcode?: string | null;
  isDisabled?: boolean | null;
}

interface BarcodeCandidateProduct<V extends BarcodeCandidateVariant> {
  barcode?: string | null;
  hasMultiSpec?: boolean | null;
  variants?: V[] | null;
}

export type ExactBarcodeMatch<P, V> =
  | { kind: 'variant'; product: P; variant: V }
  | { kind: 'product'; product: P }
  /** 父商品条码命中但它是多规格商品：需让用户再选具体规格 */
  | { kind: 'multi-spec-parent'; product: P }
  | { kind: 'none' };

/**
 * 在联想/查价接口返回的商品里按条码精确匹配（优先具体规格条码，其次父商品条码）。
 * 规则与销售开单扫码枪回车（resolveScannedBarcode）保持一致：停用规格不参与匹配。
 */
type VariantOf<P> = P extends { variants?: ReadonlyArray<infer V> | null } ? V : never;

export function findExactBarcodeMatch<P extends BarcodeCandidateProduct<BarcodeCandidateVariant>>(
  products: P[],
  rawCode: string
): ExactBarcodeMatch<P, VariantOf<P>> {
  const code = rawCode.trim();
  if (!code) return { kind: 'none' };
  for (const product of products) {
    const variant = (product.variants || []).find((item) => !item.isDisabled && (item.barcode || '').trim() === code);
    if (variant) return { kind: 'variant', product, variant: variant as VariantOf<P> };
  }
  const product = products.find((item) => (item.barcode || '').trim() === code);
  if (!product) return { kind: 'none' };
  if (product.hasMultiSpec && (product.variants || []).some((variant) => !variant.isDisabled)) {
    return { kind: 'multi-spec-parent', product };
  }
  return { kind: 'product', product };
}

/** Blob → 不带前缀的 base64（分段转换，避免大文件 apply 栈溢出）。 */
export async function blobToBase64(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  return bytesToBase64(bytes);
}

/**
 * 将 ZIP 逐块交给原生临时文件。旧客户端仍可分享 64 MiB 以内的整包；
 * 更大的 ZIP 只有在原生桥明确支持分块协议时才传输，绝不静默降采样。
 */
export async function shareZipBlobWithMobileBridge(
  blob: Blob,
  filename: string,
  title: string,
  bridge: ErpMobileBridge,
): Promise<MobileResult> {
  if (blob.size <= MAX_LEGACY_MOBILE_FILE_BYTES) {
    return bridge.shareFile({ base64: await blobToBase64(blob), filename, mimeType: 'application/zip', title });
  }
  if (!Number.isSafeInteger(blob.size) || blob.size > MAX_MOBILE_ZIP_TRANSFER_BYTES) {
    return { ok: false, error: 'ZIP 超出移动端可用文件大小，未降低图片清晰度。' };
  }

  const begin = bridge.beginShareZipTransfer;
  const append = bridge.appendShareZipChunk;
  const complete = bridge.completeShareZipTransfer;
  const cancel = bridge.cancelShareZipTransfer;
  if (!begin || !append || !complete || !cancel) {
    return { ok: false, error: '当前移动客户端不支持大文件分块导出，请升级到 v2.1.52。未降低图片清晰度。' };
  }

  let transferId: string | null = null;
  try {
    const started = await begin({ filename, title, expectedBytes: blob.size });
    transferId = started?.transferId || null;
    if (!started?.ok || !transferId) {
      if (transferId) await cancel({ transferId });
      return { ok: false, error: started?.error || '无法开始 ZIP 分块传输' };
    }

    let sequence = 0;
    for (let offset = 0; offset < blob.size; offset += MAX_MOBILE_ZIP_CHUNK_BYTES) {
      const chunk = blob.slice(offset, Math.min(blob.size, offset + MAX_MOBILE_ZIP_CHUNK_BYTES));
      const result = await append({ transferId, sequence, base64: await blobToBase64(chunk) });
      if (!result?.ok) throw new Error(result?.error || `ZIP 第 ${sequence + 1} 块写入失败`);
      sequence += 1;
    }

    const result = await complete({ transferId, totalBytes: blob.size, chunkCount: sequence });
    if (!result?.ok) throw new Error(result?.error || 'ZIP 分享失败');
    transferId = null;
    return result;
  } catch (error) {
    if (transferId) {
      try { await cancel({ transferId }); } catch { /* 原生端也会清理过期会话 */ }
    }
    return { ok: false, error: error instanceof Error ? error.message : 'ZIP 分块传输失败' };
  }
}

export function bytesToBase64(bytes: Uint8Array): string {
  let binary = '';
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** 文件名中去掉 iOS/Android 文件系统不接受的字符。 */
export function safeMobileFilename(filename: string, fallbackExt: string): string {
  const cleaned = filename.replace(/[\\/:*?"<>|\u0000-\u001f]/g, '_').trim() || `单据.${fallbackExt}`;
  return cleaned.toLowerCase().endsWith(`.${fallbackExt}`) ? cleaned : `${cleaned}.${fallbackExt}`;
}

export function describeMobileResult(result: MobileResult, successText: string, failPrefix: string): { saved: boolean; cancelled: boolean; message: string } {
  if (result.ok) return { saved: true, cancelled: false, message: successText };
  if (result.error === 'cancelled') return { saved: false, cancelled: true, message: '' };
  return { saved: false, cancelled: false, message: `${failPrefix}：${result.error || '未知错误'}` };
}
