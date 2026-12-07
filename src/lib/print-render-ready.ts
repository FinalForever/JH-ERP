'use client';

/**
 * 预览可懒加载图片；输出必须等待全部图片及异步分页、页脚测量稳定，不能截取中间状态。
 * 节点可能在切换模板时重建，因此每帧重新读取图片并在节点卸载时安全退出。
 */
export function waitForPrintRenderReady(node: HTMLElement, timeoutMs = 30_000): Promise<void> {
  return new Promise((resolve, reject) => {
    let frame = 0;
    let stableFrames = 0;
    let finished = false;
    const finish = (error?: Error) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      if (frame) window.cancelAnimationFrame(frame);
      if (error) reject(error);
      else resolve();
    };
    const timer = window.setTimeout(() => finish(new Error('打印预览尚未完成，请稍后重试。')), timeoutMs);
    const check = () => {
      if (!node.isConnected) {
        finish(new Error('打印预览已关闭或模板已切换，请重新操作。'));
        return;
      }
      const images = Array.from(node.querySelectorAll('img'));
      for (const image of images) {
        if (image.loading === 'lazy') image.loading = 'eager';
      }
      if (images.some((image) => image.complete && image.naturalWidth === 0)) {
        finish(new Error('打印预览中的图片加载失败，请检查图片后重试。'));
        return;
      }
      const ready = node.dataset.printMeasurementReady === 'true'
        && images.every((image) => image.complete && image.naturalWidth > 0);
      stableFrames = ready ? stableFrames + 1 : 0;
      // 等待连续帧，覆盖样式更新、ResizeObserver、分页及页脚的后续提交。
      if (stableFrames >= 3) finish();
      else frame = window.requestAnimationFrame(check);
    };
    frame = window.requestAnimationFrame(check);
  });
}
