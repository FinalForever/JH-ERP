/** 图片是否已可用于导出：已加载完成，且不是原生桥换图过程中的 1×1 占位图（受保护的 /api/uploads 图片先占位再换成 blob:）。 */
export function isImageReady(image: { complete: boolean; getAttribute: (name: string) => string | null; dataset?: Record<string, string | undefined>; src: string }): boolean {
  if (!image.complete) return false;
  const protectedSource = image.dataset?.jhMobileImageSource || image.getAttribute('data-jh-mobile-image-source');
  if (protectedSource && /^data:image\/gif/.test(image.getAttribute('src') || image.src || '')) return false;
  return true;
}
