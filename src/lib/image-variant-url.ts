import { IMAGE_VARIANT_WIDTHS } from './image-variant-constants';

const LOCAL_UPLOAD_PATH = /^\/api\/uploads\/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp)$/i;

/**
 * 为普通界面缩略图添加服务端变体宽度；其他路径（二维码、打印画布及外部资源）原样返回。
 */
export function getImageVariantUrl(src: string, requestedWidth: number): string {
  try {
    const url = new URL(src, 'http://jh-erp.local');
    if (url.origin !== 'http://jh-erp.local' || !LOCAL_UPLOAD_PATH.test(url.pathname)) return src;
    const width = IMAGE_VARIANT_WIDTHS.find((candidate) => candidate >= requestedWidth) ?? IMAGE_VARIANT_WIDTHS.at(-1);
    url.searchParams.set('w', String(width));
    return `${url.pathname}${url.search}${url.hash}`;
  } catch {
    return src;
  }
}
