// v2.2.79 第五轮审查 A-07 回归单测：上传读体硬超时与上传并发槽位生命周期对齐
// 1) readFormDataWithLimit/readBodyBytesWithLimit 支持 timeoutMs 与 signal，超时主动 cancel reader 并抛 RequestBodyTimeoutError；
// 2) 上传路由传入小于槽位 TTL 的读体超时并联动 req.signal，超时映射 HTTP 408，读体完成后 pin() 取消槽位 TTL，finally 幂等释放；
// 3) pin() 后超过 TTL 槽位不被 prune，未 pin 的槽位到 TTL 仍自动回收。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  RequestBodyTimeoutError,
  RequestBodyTooLargeError,
  readBodyBytesWithLimit,
  readFormDataWithLimit,
} from '../src/lib/request-body-limit';
import {
  UPLOAD_BODY_READ_TIMEOUT_MS,
  UPLOAD_CONCURRENCY_SLOT_TTL_MS,
  UPLOAD_MAX_CONCURRENT_PER_USER,
  acquireUploadConcurrencySlot,
  getUploadBodyReadTimeoutMs,
  resetUploadConcurrencySlotsForTests,
} from '../src/lib/upload';

const read = (p: string) => readFileSync(p, 'utf8');

/** 先发一个分块用于通过首读，随后永远不结束的慢速流；记录 cancel 是否被调用。 */
function slowBodyStream() {
  let cancelled = false;
  let sentFirst = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (!sentFirst) {
        sentFirst = true;
        controller.enqueue(new TextEncoder().encode('--qa-boundary\r\nContent-Disposition: form-data; name="x"\r\n\r\n1\r\n'));
        return;
      }
      // 永不 resolve：模拟慢速/停滞的客户端持续占着上传连接
      return new Promise<void>(() => {});
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, wasCancelled: () => cancelled };
}

const isTimeout = (reason: 'timeout' | 'aborted') => (error: unknown) => {
  assert.ok(error instanceof RequestBodyTimeoutError, `应抛 RequestBodyTimeoutError，实际：${String(error)}`);
  assert.equal((error as RequestBodyTimeoutError).reason, reason);
  return true;
};

// ------------------------------------------------------------------ 常量与超时解析

test('A-07 常量：读体超时默认 2 分钟且严格小于槽位 TTL 5 分钟', () => {
  assert.equal(UPLOAD_BODY_READ_TIMEOUT_MS, 2 * 60 * 1000);
  assert.equal(UPLOAD_CONCURRENCY_SLOT_TTL_MS, 5 * 60 * 1000);
  assert.ok(UPLOAD_BODY_READ_TIMEOUT_MS < UPLOAD_CONCURRENCY_SLOT_TTL_MS, '读体硬超时必须小于并发槽位 TTL');
});

test('A-07 getUploadBodyReadTimeoutMs：默认值、环境变量覆盖、非法值回退、超过 TTL 时钳制到 TTL', () => {
  assert.equal(getUploadBodyReadTimeoutMs({}), UPLOAD_BODY_READ_TIMEOUT_MS);
  assert.equal(getUploadBodyReadTimeoutMs({ UPLOAD_BODY_READ_TIMEOUT_MS: '3000' }), 3000);
  assert.equal(getUploadBodyReadTimeoutMs({ UPLOAD_BODY_READ_TIMEOUT_MS: 'abc' }), UPLOAD_BODY_READ_TIMEOUT_MS);
  assert.equal(getUploadBodyReadTimeoutMs({ UPLOAD_BODY_READ_TIMEOUT_MS: '0' }), UPLOAD_BODY_READ_TIMEOUT_MS);
  assert.equal(getUploadBodyReadTimeoutMs({ UPLOAD_BODY_READ_TIMEOUT_MS: '-10' }), UPLOAD_BODY_READ_TIMEOUT_MS);
  assert.equal(
    getUploadBodyReadTimeoutMs({ UPLOAD_BODY_READ_TIMEOUT_MS: String(UPLOAD_CONCURRENCY_SLOT_TTL_MS + 60_000) }),
    UPLOAD_CONCURRENCY_SLOT_TTL_MS,
    '环境变量再大也不能超过槽位 TTL',
  );
});

// ------------------------------------------------------------------ 超时中止

test('A-07 慢速流触发 timeoutMs：主动取消 reader、快速抛超时错误、释放读取器锁', async () => {
  const { stream, wasCancelled } = slowBodyStream();
  const request = { headers: new Headers(), body: stream };
  const started = Date.now();
  await assert.rejects(readBodyBytesWithLimit(request, 8 * 1024 * 1024, { timeoutMs: 60 }), isTimeout('timeout'));
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 50, `应在约 60ms 超时后才失败（实际 ${elapsed}ms）`);
  assert.ok(elapsed < 2000, `超时后应立即返回（实际 ${elapsed}ms）`);
  assert.equal(wasCancelled(), true, '超时后必须 cancel 底层流');
  assert.equal(stream.locked, false, '读取器锁必须已释放');

  // readFormDataWithLimit 同样把 options 透传到读体层：慢速 multipart 同样超时中止
  const slowForm = slowBodyStream();
  const formRequest = {
    headers: new Headers({ 'content-type': 'multipart/form-data; boundary=qa-boundary' }),
    body: slowForm.stream,
  };
  await assert.rejects(readFormDataWithLimit(formRequest, 8 * 1024 * 1024, { timeoutMs: 50 }), isTimeout('timeout'));
  assert.equal(slowForm.wasCancelled(), true, 'readFormDataWithLimit 超时后也必须 cancel 底层流');
  assert.equal(slowForm.stream.locked, false);
});

test('A-07 未启用 timeoutMs 时行为不变：已结束的流正常读完，超限仍抛 RequestBodyTooLargeError', async () => {
  const payload = new TextEncoder().encode('hello-body');
  const okRequest = {
    headers: new Headers(),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(payload);
        controller.close();
      },
    }),
  };
  const bytes = await readBodyBytesWithLimit(okRequest, 1024);
  assert.equal(bytes.toString('utf8'), 'hello-body');

  const bigRequest = {
    headers: new Headers(),
    body: new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(2048));
        controller.close();
      },
    }),
  };
  await assert.rejects(readBodyBytesWithLimit(bigRequest, 1024), (err) => err instanceof RequestBodyTooLargeError);
});

test('A-07 外部 AbortSignal 联动：预中止立即拒绝，读取途中 abort 取消读体并抛 aborted', async () => {
  const pre = new AbortController();
  pre.abort();
  const preStream = slowBodyStream();
  await assert.rejects(
    readBodyBytesWithLimit({ headers: new Headers(), body: preStream.stream }, 1024 * 1024, { timeoutMs: 5000, signal: pre.signal }),
    isTimeout('aborted'),
  );
  assert.equal(preStream.wasCancelled(), true);

  const mid = new AbortController();
  const midStream = slowBodyStream();
  const timer = setTimeout(() => mid.abort(), 30);
  try {
    await assert.rejects(
      readBodyBytesWithLimit({ headers: new Headers(), body: midStream.stream }, 1024 * 1024, { timeoutMs: 5000, signal: mid.signal }),
      isTimeout('aborted'),
    );
  } finally {
    clearTimeout(timer);
  }
  assert.equal(midStream.wasCancelled(), true);
  assert.equal(midStream.stream.locked, false);
});

// ------------------------------------------------------------------ 槽位生命周期与 pin()

test('A-07 慢速读体超时后 finally 释放槽位：超时期间同用户第 4 个仍 429，超时后恢复可再占 3 个', async () => {
  resetUploadConcurrencySlotsForTests();
  const tenant = 'jh_t_r5a07f';
  const user = 'user-a07';
  const handle = async (timeoutMs: number): Promise<number> => {
    const slot = acquireUploadConcurrencySlot(tenant, user);
    if (!slot.allowed) return 429;
    try {
      const { stream } = slowBodyStream();
      await readBodyBytesWithLimit({ headers: new Headers(), body: stream }, 1024 * 1024, { timeoutMs });
      return 201;
    } catch (err) {
      return err instanceof RequestBodyTimeoutError ? 408 : 400;
    } finally {
      slot.release();
    }
  };
  const p1 = handle(80);
  const p2 = handle(80);
  const p3 = handle(80);
  const p4 = await handle(80);
  assert.equal(p4, 429, '同一用户第 4 个并发上传应返回 429');
  assert.deepEqual(await Promise.all([p1, p2, p3]), [408, 408, 408]);
  // 三个槽位都在 finally 中归还，之后可再次占满 3 个（第 4 个仍拒绝）
  const p5 = handle(30);
  const p6 = handle(30);
  const p7 = handle(30);
  const p8 = await handle(30);
  assert.equal(p8, 429);
  assert.deepEqual(await Promise.all([p5, p6, p7]), [408, 408, 408]);
  resetUploadConcurrencySlotsForTests();
});

test('A-07 pin() 后超过 TTL 槽位不被误删；未 pin 的槽位到 TTL 仍按时回收；release() 仍幂等', () => {
  resetUploadConcurrencySlotsForTests();
  const tenant = 'jh_t_r5a07p';
  const user = 'user-pin';
  const base = 1_800_000_000_000;
  const held: Array<{ release: () => void; pin: () => void }> = [];
  for (let i = 0; i < UPLOAD_MAX_CONCURRENT_PER_USER; i++) {
    const r = acquireUploadConcurrencySlot(tenant, user, base);
    assert.equal(r.allowed, true);
    if (r.allowed) {
      r.pin();
      held.push(r);
    }
  }
  // 超过原 TTL 数小时：已 pin 的活跃上传仍占满 3 个槽位，第 4 个被拒
  const later = base + UPLOAD_CONCURRENCY_SLOT_TTL_MS * 4;
  const fourth = acquireUploadConcurrencySlot(tenant, user, later);
  assert.equal(fourth.allowed, false, 'pin 后的槽位不得被 TTL prune 提前回收');
  if (!fourth.allowed) assert.equal(fourth.scope, 'user');

  // 幂等 release 一个后立刻可再占 1 个，其余 2 个仍被 pin 占着
  held[0].release();
  held[0].release();
  const again = acquireUploadConcurrencySlot(tenant, user, later);
  assert.equal(again.allowed, true);
  if (again.allowed) {
    // 新占的槽位未 pin：超过新 TTL 仍会被回收，证明 pining 只影响被 pin 的句柄
    assert.equal(acquireUploadConcurrencySlot(tenant, user, later + UPLOAD_CONCURRENCY_SLOT_TTL_MS).allowed, true);
  }
  // 旧句柄重复 release 不影响其余 pin 槽位：把它们释放后恢复
  for (const h of held) h.release();
  const afterAll = acquireUploadConcurrencySlot(tenant, user, later + 1);
  assert.equal(afterAll.allowed, true);
  if (afterAll.allowed) afterAll.release();
  resetUploadConcurrencySlotsForTests();
});

test('A-07 上传路由源码守卫：读体带 timeoutMs 与 req.signal、读体后 pin()、超时 408、finally 释放', () => {
  const src = read('src/app/api/uploads/route.ts');
  const code = src
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/^\s*\/\/.*$/gm, '');
  const acquireIdx = code.indexOf('const uploadSlot = acquireUploadConcurrencySlot(auth.user.tenantSchema, auth.user.userId);');
  const readIdx = code.indexOf('readFormDataWithLimit(req, UPLOAD_ROUTE_MAX_BODY_BYTES');
  const pinIdx = code.indexOf('uploadSlot.pin();');
  const leaseIdx = code.indexOf('const quotaLease = await acquireTenantUploadQuotaLease(auth.user.tenantSchema);');
  assert.ok(acquireIdx > 0);
  assert.ok(readIdx > 0);
  assert.ok(pinIdx > 0, '缺少 uploadSlot.pin()');
  assert.ok(leaseIdx > 0);
  assert.ok(acquireIdx < readIdx, '先占槽位再读体');
  assert.ok(readIdx < pinIdx, '读体返回后才 pin');
  assert.ok(pinIdx < leaseIdx, '进入配额租约/写盘前必须已 pin（取消槽位 TTL）');
  assert.match(code, /timeoutMs:\s*getUploadBodyReadTimeoutMs\(\)/, '读体必须传入显式硬超时');
  assert.match(code, /signal:\s*req\.signal/, '读体必须联动客户端断开信号');
  assert.match(
    code,
    /if\s*\(err instanceof RequestBodyTimeoutError\)\s*\{\s*return noStoreJson\(\{\s*error:\s*'[^']+'\s*\},\s*\{\s*status:\s*408\s*\}\);\s*\}/,
    '读体超时必须映射为 HTTP 408 中文提示',
  );
  assert.match(code, /finally\s*\{\s*uploadSlot\.release\(\);\s*\}/, '必须在 finally 释放槽位');
});
