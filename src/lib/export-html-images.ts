import type { SerializedStyledHtml } from '@/lib/export-html';

const MAX_UPLOAD_IMAGE_BYTES = 10 * 1024 * 1024;
const MAX_TOTAL_UPLOAD_IMAGE_BYTES = 16 * 1024 * 1024;
const ALLOWED_UPLOAD_IMAGE_TYPES = new Set(['image/jpeg', 'image/png', 'image/webp', 'image/avif']);

export function resolveSameOriginUploadImageUrl(src: string, origin: string): URL | null {
  try {
    const base = new URL(origin);
    const url = new URL(src, base);
    if (url.origin !== base.origin || !['http:', 'https:'].includes(url.protocol)) return null;
    if (!/^\/api\/uploads\/[A-Za-z0-9._-]{1,160}\.(?:jpe?g|png|webp)$/i.test(url.pathname)) return null;
    return url;
  } catch {
    return null;
  }
}

export async function fetchAuthorizedUploadImageDataUrl(
  url: URL,
  origin: string,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<{ dataUrl: string; byteLength: number }> {
  if (url.origin !== new URL(origin).origin || !resolveSameOriginUploadImageUrl(url.href, origin)) {
    throw new Error('拒绝读取非同源或非上传目录的单据图片');
  }

  let response: Response;
  try {
    response = await fetcher(url.href, {
      credentials: 'same-origin',
      cache: 'no-store',
      redirect: 'error',
    });
  } catch {
    throw new Error('读取单据图片失败；请确认网络连接后重试，未生成 PDF');
  }
  if (!response.ok) {
    throw new Error(`读取单据图片失败（HTTP ${response.status}）；请确认图片权限后重试，未生成 PDF`);
  }

  const mimeType = (response.headers.get('content-type') || '').split(';', 1)[0].trim().toLowerCase();
  if (!ALLOWED_UPLOAD_IMAGE_TYPES.has(mimeType)) {
    throw new Error('单据图片格式不受支持，未生成 PDF');
  }
  const buffer = await response.arrayBuffer();
  if (buffer.byteLength === 0 || buffer.byteLength > MAX_UPLOAD_IMAGE_BYTES) {
    throw new Error('单张单据图片为空或超过 10MB，未生成 PDF');
  }

  const bytes = new Uint8Array(buffer);
  let binary = '';
  const chunkSize = 0x8000;
  for (let offset = 0; offset < bytes.length; offset += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(offset, Math.min(bytes.length, offset + chunkSize)));
  }
  return { dataUrl: `data:${mimeType};base64,${btoa(binary)}`, byteLength: buffer.byteLength };
}

/**
 * 在仍处于登录态的服务器页面中读取受保护的本地上传图片，转为 data URI，
 * 使 Electron 的 file:// 临时 PDF 文档不再依赖登录 Cookie 或服务器相对路径。
 */
export async function inlineSameOriginUploadImages(
  snapshot: SerializedStyledHtml,
  origin: string,
  fetcher: typeof fetch = globalThis.fetch,
): Promise<SerializedStyledHtml> {
  if (typeof DOMParser === 'undefined') throw new Error('当前环境无法处理单据图片，未生成 PDF');
  const doc = new DOMParser().parseFromString(snapshot.html, 'text/html');
  const images = Array.from(doc.body.querySelectorAll<HTMLImageElement>('img'));
  const replacements = new Map<HTMLImageElement, string>();
  let totalBytes = 0;
  // v2.1.91：同一张图在单据里常被重复引用（同一商品多行、表头/表尾各一张印章）。
  // 按 `url.href` 缓存已拉取的 data URI，重复引用不重复请求、也不重复计入 16MB 上限。
  const cache = new Map<string, { dataUrl: string; byteLength: number }>();

  for (const image of images) {
    const src = image.getAttribute('src') || '';
    const url = resolveSameOriginUploadImageUrl(src, origin);
    if (!url) continue;
    const cached = cache.get(url.href);
    if (cached) {
      replacements.set(image, cached.dataUrl);
      continue;
    }
    const result = await fetchAuthorizedUploadImageDataUrl(url, origin, fetcher);
    cache.set(url.href, { dataUrl: result.dataUrl, byteLength: result.byteLength });
    totalBytes += result.byteLength;
    if (totalBytes > MAX_TOTAL_UPLOAD_IMAGE_BYTES) {
      throw new Error('单据图片总量超过 16MB，请减少图片后重试；未生成 PDF');
    }
    replacements.set(image, result.dataUrl);
  }

  for (const [image, dataUrl] of replacements) {
    image.removeAttribute('srcset');
    image.removeAttribute('sizes');
    image.setAttribute('src', dataUrl);
  }
  return { html: doc.body.firstElementChild?.outerHTML || snapshot.html, styleCss: snapshot.styleCss };
}
