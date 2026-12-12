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
import { InMemoryPdfRenderScheduler, PdfRenderAbortedError, PdfRenderBusyError, pdfRenderLimiterOptionsFromEnv } from '../src/lib/pdf-render-limiter';
import { requestPdfExport } from '../src/lib/export-pdf';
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

test('PDF scheduler bounds slots, enforces one running + one queued per user, and releases idempotently', async () => {
  const options = { maxConcurrent: 1, maxQueue: 1, queueTimeoutMs: 200, maxActivePerUser: 1, maxQueuedPerUser: 1 } as const;
  const scheduler = new InMemoryPdfRenderScheduler(options);
  const owner = { tenantId: 'tenant-a', userId: 'u1' };
  const releaseA = await scheduler.acquire(owner);
  const queued = scheduler.acquire({ tenantId: 'tenant-a', userId: 'u2' });
  await assert.rejects(scheduler.acquire({ tenantId: 'tenant-b', userId: 'u3' }), (error: unknown) => error instanceof PdfRenderBusyError && error.reason === 'queue_full' && error.retryAfterSeconds >= 1);
  assert.deepEqual(scheduler.stats, { running: 1, queued: 1 });
  releaseA.release();
  const releaseB = await queued;
  releaseB.release();
  releaseB.release(); // idempotent
  assert.deepEqual(scheduler.stats, { running: 0, queued: 0 });

  const perUser = new InMemoryPdfRenderScheduler({ ...options, maxConcurrent: 2, maxQueue: 4 });
  const active = await perUser.acquire(owner);
  const pending = perUser.acquire(owner);
  await assert.rejects(perUser.acquire(owner), (error: unknown) => error instanceof PdfRenderBusyError && error.reason === 'user_busy');
  active.release();
  const queuedLease = await pending;
  const nextPending = perUser.acquire(owner);
  queuedLease.release();
  const nextLease = await nextPending;
  nextLease.release();
  assert.deepEqual(perUser.stats, { running: 0, queued: 0 });
  assert.deepEqual(pdfRenderLimiterOptionsFromEnv({}), { maxConcurrent: 2, maxQueue: 8, queueTimeoutMs: 20_000, maxActivePerUser: 1, maxQueuedPerUser: 1 });
});

test('PDF scheduler rotates tenants before users, while idle capacity is immediately filled', async () => {
  const scheduler = new InMemoryPdfRenderScheduler({ maxConcurrent: 1, maxQueue: 8, queueTimeoutMs: 1_000, maxActivePerUser: 1, maxQueuedPerUser: 1 });
  const first = await scheduler.acquire({ tenantId: 'tenant-a', userId: 'u1' });
  const sameUserQueued = scheduler.acquire({ tenantId: 'tenant-a', userId: 'u1' });
  const sameTenantOtherUser = scheduler.acquire({ tenantId: 'tenant-a', userId: 'u2' });
  const otherTenant = scheduler.acquire({ tenantId: 'tenant-b', userId: 'u1' });
  first.release();
  const a1 = await sameUserQueued;
  a1.release();
  const b1 = await otherTenant;
  b1.release();
  const a2 = await sameTenantOtherUser;
  a2.release();
  assert.deepEqual(scheduler.stats, { running: 0, queued: 0 });
});

test('PDF scheduler does not strand an idle slot behind a queued task from an already-running user', async () => {
  const scheduler = new InMemoryPdfRenderScheduler({ maxConcurrent: 2, maxQueue: 4, queueTimeoutMs: 1_000, maxActivePerUser: 1, maxQueuedPerUser: 1 });
  const activeA = await scheduler.acquire({ tenantId: 'tenant-a', userId: 'same-user' });
  const queuedA = scheduler.acquire({ tenantId: 'tenant-a', userId: 'same-user' });
  const activeB = await scheduler.acquire({ tenantId: 'tenant-b', userId: 'other-user' });
  assert.deepEqual(scheduler.stats, { running: 2, queued: 1 });
  activeB.release();
  activeA.release();
  const queuedLease = await queuedA;
  queuedLease.release();
  assert.deepEqual(scheduler.stats, { running: 0, queued: 0 });
});

test('PDF scheduler removes an aborted waiter and frees its per-user queue allowance', async () => {
  const scheduler = new InMemoryPdfRenderScheduler({ maxConcurrent: 1, maxQueue: 4, queueTimeoutMs: 1_000, maxActivePerUser: 1, maxQueuedPerUser: 1 });
  const running = await scheduler.acquire({ tenantId: 'tenant-a', userId: 'owner' });
  const controller = new AbortController();
  const abandoned = scheduler.acquire({ tenantId: 'tenant-b', userId: 'cancelled' }, controller.signal);
  assert.deepEqual(scheduler.stats, { running: 1, queued: 1 });
  controller.abort();
  await assert.rejects(abandoned, PdfRenderAbortedError);
  assert.deepEqual(scheduler.stats, { running: 1, queued: 0 });
  const replacement = scheduler.acquire({ tenantId: 'tenant-b', userId: 'cancelled' });
  running.release();
  const replacementLease = await replacement;
  replacementLease.release();
  assert.deepEqual(scheduler.stats, { running: 0, queued: 0 });
});

test('PDF scheduler expires a waiter with a retry hint instead of retaining its queue slot', async () => {
  const scheduler = new InMemoryPdfRenderScheduler({ maxConcurrent: 1, maxQueue: 2, queueTimeoutMs: 30, maxActivePerUser: 1, maxQueuedPerUser: 1 });
  const running = await scheduler.acquire({ tenantId: 'tenant-a', userId: 'owner' });
  await assert.rejects(
    scheduler.acquire({ tenantId: 'tenant-b', userId: 'waiter' }),
    (error: unknown) => error instanceof PdfRenderBusyError && error.reason === 'queue_timeout' && error.retryAfterSeconds >= 1,
  );
  assert.deepEqual(scheduler.stats, { running: 1, queued: 0 });
  running.release();
  assert.deepEqual(scheduler.stats, { running: 0, queued: 0 });
});

test('PDF client retry succeeds after cancellation frees the saturated render slot', async () => {
  const originalFetch = globalThis.fetch;
  const payload = { html: '<p>x</p>', styleCss: '', filename: 'x.pdf', widthMm: 210, heightMm: 297 };
  const scheduler = new InMemoryPdfRenderScheduler({ maxConcurrent: 1, maxQueue: 0, queueTimeoutMs: 1_000, maxActivePerUser: 1, maxQueuedPerUser: 1 });
  const activeController = new AbortController();
  let markActiveReady!: () => void;
  const activeReady = new Promise<void>((resolve) => { markActiveReady = resolve; });
  const activeRender = (async () => {
    const lease = await scheduler.acquire({ tenantId: 'tenant-a', userId: 'owner' }, activeController.signal);
    try {
      markActiveReady();
      await new Promise<void>((resolve) => activeController.signal.addEventListener('abort', () => resolve(), { once: true }));
    } finally {
      lease.release();
    }
  })();
  await activeReady;
  try {
    let calls = 0;
    let notified = 0;
    let markRateLimited!: () => void;
    const rateLimited = new Promise<void>((resolve) => { markRateLimited = resolve; });
    globalThis.fetch = (async () => {
      calls += 1;
      try {
        const lease = await scheduler.acquire({ tenantId: 'tenant-a', userId: 'retry-user' });
        lease.release();
        return new Response('PDF bytes', { status: 200 });
      } catch (error) {
        if (error instanceof PdfRenderBusyError) return new Response('busy', { status: 429, headers: { 'Retry-After': '0' } });
        throw error;
      }
    }) as typeof fetch;
    const pending = requestPdfExport(payload, undefined, () => {
      notified += 1;
      markRateLimited();
    });
    await rateLimited;
    activeController.abort();
    const pdf = await pending;
    await activeRender;
    assert.equal(await pdf.text(), 'PDF bytes');
    assert.equal(calls, 2, 'one 429 should cause exactly one successful retry');
    assert.equal(notified, 1);
    assert.deepEqual(scheduler.stats, { running: 0, queued: 0 });
  } finally {
    if (!activeController.signal.aborted) activeController.abort();
    await activeRender;
    globalThis.fetch = originalFetch;
  }
});

test('PDF client retries 429 once and handles 504 by status without parsing proxy error text', async () => {
  const originalFetch = globalThis.fetch;
  const payload = { html: '<p>synthetic</p>', styleCss: '', filename: 'synthetic.pdf', widthMm: 210, heightMm: 297 };
  try {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls += 1;
      return calls === 1
        ? new Response('busy', { status: 429, headers: { 'Retry-After': '0' } })
        : new Response('pdf bytes', { status: 200, headers: { 'Content-Type': 'application/pdf' } });
    }) as typeof fetch;
    const pdf = await requestPdfExport(payload);
    assert.equal(calls, 2, 'a busy response should cause exactly one retry');
    assert.equal(await pdf.text(), 'pdf bytes');

    globalThis.fetch = (async () => new Response('OpenResty gateway page, not JSON', { status: 504 })) as typeof fetch;
    await assert.rejects(requestPdfExport(payload), /分批导出/);
  } finally {
    globalThis.fetch = originalFetch;
  }
});

test('PDF client notifies immediately on first 429, retries exactly once, and succeeds', async () => {
  const originalFetch = globalThis.fetch;
  const payload = { html: '<p>x</p>', styleCss: '', filename: 'x.pdf', widthMm: 210, heightMm: 297 };
  try {
    let calls = 0;
    let notified = 0;
    let delayMs = 0;
    globalThis.fetch = (async () => ++calls === 1
      ? new Response('busy', { status: 429, headers: { 'Retry-After': '0' } })
      : new Response('success', { status: 200 })) as typeof fetch;
    const pending = requestPdfExport(payload, undefined, (delay) => {
      assert.equal(calls, 1, 'callback fires before the retry request');
      notified += 1;
      delayMs = delay;
    });
    assert.equal(await (await pending).text(), 'success');
    assert.equal(calls, 2);
    assert.equal(notified, 1);
    assert.equal(delayMs, 1_000);
  } finally { globalThis.fetch = originalFetch; }
});
test('PDF client reports a second 429 without retrying again or notifying twice', async () => {
  const originalFetch = globalThis.fetch;
  const payload = { html: '<p>x</p>', styleCss: '', filename: 'x.pdf', widthMm: 210, heightMm: 297 };
  try {
    let calls = 0; let notified = 0;
    globalThis.fetch = (async () => { calls += 1; return new Response('busy', { status: 429, headers: { 'Retry-After': '0' } }); }) as typeof fetch;
    await assert.rejects(requestPdfExport(payload, undefined, () => { notified += 1; }), /稍后重试/);
    assert.equal(calls, 2); assert.equal(notified, 1);
  } finally { globalThis.fetch = originalFetch; }
});
test('PDF client aborts during the first 429 wait without sending a retry', async () => {
  const originalFetch = globalThis.fetch;
  const payload = { html: '<p>x</p>', styleCss: '', filename: 'x.pdf', widthMm: 210, heightMm: 297 };
  const controller = new AbortController();
  try {
    let calls = 0; let notified = 0;
    globalThis.fetch = (async () => { calls += 1; return new Response('busy', { status: 429, headers: { 'Retry-After': '30' } }); }) as typeof fetch;
    const pending = requestPdfExport(payload, controller.signal, () => { notified += 1; });
    await new Promise<void>((resolve) => setTimeout(resolve, 0));
    assert.equal(notified, 1);
    controller.abort();
    await assert.rejects(pending, (error: unknown) => error instanceof DOMException && error.name === 'AbortError');
    assert.equal(calls, 1);
  } finally { globalThis.fetch = originalFetch; }
});
test('N1: route wiring — body cap, isolated sanitize, render slot, early 413 in proxy, worker files shipped in image', () => {
  const route = read('src/app/api/export/pdf/route.ts');
  assert.match(route, /readBodyTextWithLimit\(req, pdfExportMaxBodyBytes\(\)\)/);
  assert.match(route, /status: 413/);
  assert.match(route, /getPdfRenderScheduler\(\)\.acquire\(/);
  assert.match(route, /status: 429, headers: \{ 'Retry-After': String\(err\.retryAfterSeconds\)/);
  assert.match(route, /req\.signal/);
  assert.match(route, /PDF_RENDER_TIMEOUT_MS/);
  assert.match(route, /Number\.isFinite\(value\) \? Math\.max\(1_000, Math\.min\(120_000, value\)\) : 40_000/);
  assert.match(route, /status: 504/);
  assert.match(route, /runChromiumProcess\(/);
  assert.match(route, /awaitWithAbort\(canReadUploadedFile/);
  assert.match(route, /const pdfBuf = await fs\.readFile\(pdfPath, \{ signal \}\);\s*throwIfAborted\(signal\);/);
  assert.match(route, /sanitizePdfHtmlIsolated\(rawHtml/);
  assert.match(route, /replaceImgUploadSources\(html, replacements\)/);
  assert.doesNotMatch(route, /out\.split\(/);
  assert.doesNotMatch(route, /req\.json\(\)/);
  assert.ok(route.indexOf('getPdfRenderScheduler().acquire(') < route.indexOf('sanitizeAndRenderPdf({'));
  const proxy = read('src/proxy.ts');
  // v2.1.54：PDF 早期 413 并入按路径的请求体预检（requestBodyLimitForPath('/api/export/pdf') = pdfExportMaxBodyBytes()）
  assert.match(proxy, /precheckRequestBody\(request\.method, pathname, request\.headers\)/);
  const dockerfile = read('Dockerfile');
  assert.match(dockerfile, /COPY --from=builder \/app\/src\/lib\/pdf-html-sanitizer\.mjs \/app\/src\/lib\/pdf-sanitize-worker\.mjs \.\/src\/lib\//);
  assert.match(dockerfile, /chmod 644 \.\/package\.json/);
  assert.match(read('docker-compose.yaml'), /services:\s*\n\s*app:[\s\S]*?\n\s+init: true\s*\n\s+depends_on:/);
  assert.match(read('INSTALL.md'), /--name jh-erp-app --init /); // v2.1.58：纯 Docker 命令精简为同行参数
  assert.match(read('src/lib/pdf-sanitize-worker.mjs'), /from '\.\/pdf-html-sanitizer\.mjs'/);
  const frontend = read('src/lib/export-pdf.ts');
  assert.match(frontend, /response\.status === 429/);
  assert.match(frontend, /await waitForRetry\(delay, signal\)/);
  assert.match(frontend, /response\.status === 504/);
  assert.match(frontend, /分批导出/);
});
