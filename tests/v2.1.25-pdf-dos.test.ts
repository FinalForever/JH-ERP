import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  PdfHtmlLimitError,
  PdfSanitizeTimeoutError,
  prescanPdfHtml,
  replaceImgUploadSources,
  sanitizePdfHtml,
  sanitizePdfHtmlDetailed,
  sanitizePdfHtmlIsolated,
} from '../src/lib/pdf-sanitize';
import { PdfRenderBusyError, PdfRenderLimiter, pdfRenderLimiterOptionsFromEnv } from '../src/lib/pdf-render-limiter';
import {
  declaredLengthExceeds,
  DEFAULT_PDF_EXPORT_MAX_BODY_BYTES,
  pdfExportMaxBodyBytes,
  readBodyTextWithLimit,
  RequestBodyTooLargeError,
} from '../src/lib/request-body-limit';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const UPLOAD = '123e4567-e89b-12d3-a456-426614174000.png';

function elapsed<T>(fn: () => T): { ms: number; value?: T; error?: unknown } {
  const start = performance.now();
  try {
    const value = fn();
    return { ms: performance.now() - start, value };
  } catch (error) {
    return { ms: performance.now() - start, error };
  }
}

test('N1: deep <div> nesting (v2.1.24 DoS payload) is rejected by the linear prescan in milliseconds', () => {
  for (const levels of [60_000, 120_000]) {
    const result = elapsed(() => sanitizePdfHtml('<div>'.repeat(levels) + 'x'));
    assert.ok(result.error instanceof PdfHtmlLimitError, `levels=${levels}`);
    assert.equal((result.error as PdfHtmlLimitError).code, 'too_deep');
    assert.ok(result.ms < 500, `prescan took ${result.ms}ms`);
  }
});

test('N1: stray end tags cannot lower the depth estimate (parser ignores unmatched end tags)', () => {
  assert.throws(() => prescanPdfHtml('<div></x>'.repeat(1_000)), (error: unknown) => error instanceof PdfHtmlLimitError && error.code === 'too_deep');
  assert.throws(() => prescanPdfHtml('<span></div>'.repeat(1_000)), (error: unknown) => error instanceof PdfHtmlLimitError && error.code === 'too_deep');
  // matched closes keep the depth flat
  assert.deepEqual(prescanPdfHtml('<div><span>a</span></div>'.repeat(1_000)), { elements: 2_000, depth: 2 });
});

test('N1: element-count and size limits, raw-text and comment handling', () => {
  assert.throws(() => prescanPdfHtml('<b></b>'.repeat(60_001)), (error: unknown) => error instanceof PdfHtmlLimitError && error.code === 'too_many_elements');
  assert.throws(() => prescanPdfHtml('x'.repeat(4_000_001)), (error: unknown) => error instanceof PdfHtmlLimitError && error.code === 'too_large');
  assert.deepEqual(prescanPdfHtml('<script><div><div><div></script><p>a</p>'), { elements: 2, depth: 1 });
  assert.deepEqual(prescanPdfHtml('<!-- <div><div> --><p>a</p>'), { elements: 1, depth: 1 });
  assert.throws(() => prescanPdfHtml('<div>'.repeat(10), { maxDepth: 5 }), PdfHtmlLimitError);
});

test('N1: realistic multi-page document (5000 rows, images) is accepted and sanitized quickly', () => {
  const row = `<tr><td>商品名称</td><td>12</td><td>3.50</td><td>42.00</td><td><img src="/api/uploads/${UPLOAD}"></td></tr>`;
  const html = `<div class="erp-print-sheet"><table><tbody>${row.repeat(5_000)}</tbody></table></div>`;
  const result = elapsed(() => sanitizePdfHtmlDetailed(html));
  assert.equal(result.error, undefined);
  const value = result.value as { html: string; uploadRefs: string[] };
  assert.deepEqual(value.uploadRefs, [UPLOAD]);
  assert.ok(value.html.startsWith('<div class="erp-print-sheet"><table><tbody><tr><td>商品名称</td>'));
  assert.ok(result.ms < 5_000, `took ${result.ms}ms`);
});

test('N1: iterative serializer handles depth beyond the old recursion limit when explicitly allowed', () => {
  // v2.1.24 的递归序列化在约 5000 层抛 RangeError；放宽上限后显式栈实现不会栈溢出
  const html = '<div>'.repeat(6_000) + 'x';
  const out = sanitizePdfHtml(html, { maxDepth: 7_000 });
  assert.equal(out, '<div>'.repeat(6_000) + 'x' + '</div>'.repeat(6_000));
  assert.doesNotMatch(read('src/lib/pdf-html-sanitizer.mjs'), /function serializeSafeNode/);
});

test('I1: inline replacement only touches real <img src>, not body text or alt/title', () => {
  const sanitized = sanitizePdfHtmlDetailed(
    `<p>/api/uploads/${UPLOAD} src="/api/uploads/${UPLOAD}"</p><img alt="/api/uploads/${UPLOAD}" title="x" src="/api/uploads/${UPLOAD}">`,
  );
  const out = replaceImgUploadSources(sanitized.html, new Map([[UPLOAD, 'data:image/png;base64,QUJD']]));
  assert.equal(
    out,
    `<p>/api/uploads/${UPLOAD} src="/api/uploads/${UPLOAD}"</p><img alt="/api/uploads/${UPLOAD}" title="x" src="data:image/png;base64,QUJD">`,
  );
  // 未授权（没有映射）的图片保持原 URL，由 PDF CSP 阻断
  assert.equal(replaceImgUploadSources(sanitized.html, new Map()), sanitized.html);
});

test('N1: worker-thread sanitization matches the in-process result; limit errors propagate', async () => {
  const html = '<div class="a"><table><tr><td>正常</td></tr></table><img src="data:image/png;base64,AAAA"></div>';
  const isolated = await sanitizePdfHtmlIsolated(html, { timeoutMs: 10_000 });
  assert.deepEqual(isolated, sanitizePdfHtmlDetailed(html));
  await assert.rejects(sanitizePdfHtmlIsolated('<div>'.repeat(1_000)), (error: unknown) => error instanceof PdfHtmlLimitError && error.code === 'too_deep');
});

test('N1: a stuck sanitizer worker is terminated after the timeout', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'jh-pdf-worker-'));
  try {
    const stuck = join(dir, 'stuck-worker.mjs');
    writeFileSync(stuck, 'for (;;) { /* simulate a pathological parse */ }\n');
    const start = Date.now();
    await assert.rejects(sanitizePdfHtmlIsolated('<p>x</p>', { timeoutMs: 300, workerPath: stuck }), PdfSanitizeTimeoutError);
    assert.ok(Date.now() - start < 5_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('N1: per-route body limit — declared length and streamed (chunked) bodies are both capped', async () => {
  assert.equal(pdfExportMaxBodyBytes({}), DEFAULT_PDF_EXPORT_MAX_BODY_BYTES);
  assert.equal(pdfExportMaxBodyBytes({ PDF_EXPORT_MAX_BODY_BYTES: '1' }), 1024 * 1024);
  assert.equal(pdfExportMaxBodyBytes({ PDF_EXPORT_MAX_BODY_BYTES: String(1024 ** 3) }), 20 * 1024 * 1024);
  assert.equal(declaredLengthExceeds(new Headers({ 'content-length': '6000000' }), 5_000_000), true);
  assert.equal(declaredLengthExceeds(new Headers({ 'content-length': '10' }), 5_000_000), false);

  const small = new Request('http://x/api/export/pdf', { method: 'POST', body: JSON.stringify({ html: '<p>x</p>' }) });
  assert.equal(await readBodyTextWithLimit(small, 1024), '{"html":"<p>x</p>"}');

  let pulled = 0;
  const endless = new ReadableStream<Uint8Array>({
    pull(controller) {
      pulled += 1;
      controller.enqueue(new Uint8Array(64 * 1024));
    },
  });
  await assert.rejects(readBodyTextWithLimit({ headers: new Headers(), body: endless }, 256 * 1024), RequestBodyTooLargeError);
  assert.ok(pulled < 10, 'reading stops as soon as the cap is crossed');
});

test('N1: render limiter bounds concurrency, queues briefly, then rejects with a reason', async () => {
  const limiter = new PdfRenderLimiter({ maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 200, maxPerUser: 2 });
  const releaseA = await limiter.acquire('u1');
  const queued = limiter.acquire('u2');
  await assert.rejects(limiter.acquire('u3'), (error: unknown) => error instanceof PdfRenderBusyError && error.reason === 'queue_full');
  assert.deepEqual(limiter.stats, { running: 1, queued: 1 });
  releaseA();
  const releaseB = await queued;
  releaseB();
  releaseB(); // idempotent
  assert.deepEqual(limiter.stats, { running: 0, queued: 0 });

  const blocker = await limiter.acquire('u1');
  await assert.rejects(limiter.acquire('u2'), (error: unknown) => error instanceof PdfRenderBusyError && error.reason === 'queue_timeout');
  blocker();

  const perUser = new PdfRenderLimiter({ maxConcurrent: 4, maxQueue: 4, queueTimeoutMs: 200, maxPerUser: 1 });
  const held = await perUser.acquire('same');
  await assert.rejects(perUser.acquire('same'), (error: unknown) => error instanceof PdfRenderBusyError && error.reason === 'user_busy');
  held();
  assert.deepEqual(pdfRenderLimiterOptionsFromEnv({}), { maxConcurrent: 2, maxQueue: 8, queueTimeoutMs: 20_000, maxPerUser: 2 });
});

test('N1: route wiring — body cap, isolated sanitize, render slot, early 413 in proxy, worker files shipped in image', () => {
  const route = read('src/app/api/export/pdf/route.ts');
  assert.match(route, /readBodyTextWithLimit\(req, pdfExportMaxBodyBytes\(\)\)/);
  assert.match(route, /status: 413/);
  assert.match(route, /getPdfRenderLimiter\(\)\.acquire\(/);
  assert.match(route, /status: 429, headers: \{ 'Retry-After': '5' \}/);
  assert.match(route, /sanitizePdfHtmlIsolated\(rawHtml/);
  assert.match(route, /replaceImgUploadSources\(html, replacements\)/);
  assert.doesNotMatch(route, /out\.split\(/);
  assert.doesNotMatch(route, /req\.json\(\)/);
  assert.ok(route.indexOf('getPdfRenderLimiter().acquire(') < route.indexOf('sanitizeAndRenderPdf({'));
  const proxy = read('src/proxy.ts');
  assert.match(proxy, /pathname === '\/api\/export\/pdf' && request\.method === 'POST' && declaredLengthExceeds\(request\.headers, pdfExportMaxBodyBytes\(\)\)/);
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /COPY --from=builder \/app\/src\/lib\/pdf-html-sanitizer\.mjs \/app\/src\/lib\/pdf-sanitize-worker\.mjs \.\/src\/lib\//);
  assert.match(read('src/lib/pdf-sanitize-worker.mjs'), /from '\.\/pdf-html-sanitizer\.mjs'/);
});
