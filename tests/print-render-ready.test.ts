import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { waitForPrintRenderReady } from '../src/lib/print-render-ready';

function fakeWindow() {
  const original = globalThis.window;
  const fake = {
    setTimeout,
    clearTimeout,
    requestAnimationFrame: (callback: FrameRequestCallback) => setTimeout(() => callback(Date.now()), 1),
    cancelAnimationFrame: (id: ReturnType<typeof setTimeout>) => clearTimeout(id),
  } as unknown as Window & typeof globalThis;
  Object.defineProperty(globalThis, 'window', { value: fake, configurable: true, writable: true });
  return () => Object.defineProperty(globalThis, 'window', { value: original, configurable: true, writable: true });
}

test('export waits for layout and all lazy images, then requires stable frames', async () => {
  const restore = fakeWindow();
  try {
    const image = { loading: 'lazy', complete: false, naturalWidth: 0 };
    const node = { isConnected: true, dataset: { printMeasurementReady: 'false' }, querySelectorAll: () => [image] } as unknown as HTMLElement;
    const work = waitForPrintRenderReady(node, 500);
    setTimeout(() => { image.complete = true; image.naturalWidth = 320; node.dataset.printMeasurementReady = 'true'; }, 15);
    await work;
    assert.equal(image.loading, 'eager');
  } finally { restore(); }
});

test('export fails closed when an image is missing or a preview is detached', async () => {
  const restore = fakeWindow();
  try {
    const broken = { isConnected: true, dataset: { printMeasurementReady: 'true' }, querySelectorAll: () => [{ loading: 'eager', complete: true, naturalWidth: 0 }] } as unknown as HTMLElement;
    await assert.rejects(waitForPrintRenderReady(broken, 500), /图片加载失败/);
    const detached = { isConnected: false } as HTMLElement;
    await assert.rejects(waitForPrintRenderReady(detached, 500), /已关闭或模板已切换/);
  } finally { restore(); }
});

test('all print and share outputs wait for settled content before capture', () => {
  const modal = readFileSync('src/components/PrintOrderModal.tsx', 'utf8');
  assert.equal((modal.match(/await waitForPrintRenderReady\(/g) || []).length, 4);
});
