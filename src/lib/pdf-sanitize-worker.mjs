// v2.1.25：PDF HTML 净化 worker 线程入口。由 src/lib/pdf-sanitize.ts 以独立线程启动，
// 主线程设置超时并在超时后 terminate()，保证畸形输入不会阻塞 Node 事件循环（修复 N1）。
import { parentPort, workerData } from 'node:worker_threads';
import { PdfHtmlLimitError, sanitizePdfHtmlDetailed } from './pdf-html-sanitizer.mjs';

try {
  const { html, limits } = workerData || {};
  const result = sanitizePdfHtmlDetailed(String(html || ''), limits || {});
  parentPort?.postMessage({ ok: true, html: result.html, uploadRefs: result.uploadRefs });
} catch (error) {
  if (error instanceof PdfHtmlLimitError) {
    parentPort?.postMessage({ ok: false, code: error.code, message: error.message });
  } else {
    parentPort?.postMessage({ ok: false, code: 'error', message: error instanceof Error ? error.message : String(error) });
  }
}
