import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import {
  IMPORT_JOB_TTL_MS,
  canAccessImportJob,
  createImportJob,
  finishImportJob,
  getAccessibleImportJob,
  getImportJob,
  resetImportJobsForTests,
  runImportJob,
  updateImportJobProgress,
} from '../src/lib/import-jobs';
import { formatImportJobProgress, submitAsyncImport, type ImportJobView } from '../src/lib/async-import-client';

const read = (p: string) => readFileSync(p, 'utf8');

test('异步导入任务状态机：queued → parsing → validating → importing（分批进度）→ completed', async () => {
  resetImportJobsForTests();
  const created = createImportJob({ kind: 'sales', tenantSchema: 'tenant_a', userId: 'u1', fileName: '销售单01.xlsx' });
  assert.equal(created.status, 'queued');
  assert.equal(created.phase, 'queued');
  assert.equal(created.httpStatus, null);

  // 运行前查询到 queued
  assert.equal(getImportJob(created.jobId)?.status, 'queued');

  let release!: (value: { httpStatus: number; body: unknown }) => void;
  const gate = new Promise<{ httpStatus: number; body: unknown }>((resolve) => { release = resolve; });
  const running = runImportJob(created.jobId, async () => {
    updateImportJobProgress(created.jobId, { phase: 'parsing' });
    const parsing = getImportJob(created.jobId)!;
    assert.equal(parsing.status, 'running');
    assert.equal(parsing.phase, 'parsing');

    updateImportJobProgress(created.jobId, { phase: 'validating', total: 5000, totalBatches: 50, processed: 0, currentBatch: 0 });
    const validating = getImportJob(created.jobId)!;
    assert.equal(validating.phase, 'validating');
    assert.equal(validating.total, 5000);

    for (let batch = 1; batch <= 50; batch++) {
      updateImportJobProgress(created.jobId, {
        phase: 'importing',
        currentBatch: batch,
        totalBatches: 50,
        processed: batch * 100,
        total: 5000,
      });
      if (batch === 1) {
        const importing = getImportJob(created.jobId)!;
        assert.equal(importing.phase, 'importing');
        assert.equal(importing.currentBatch, 1);
        assert.equal(importing.totalBatches, 50);
        assert.equal(importing.processed, 100);
        assert.equal(importing.total, 5000);
      }
    }
    return gate;
  });

  // 等后台任务把进度推到 importing 最后一批
  await new Promise((resolve) => setTimeout(resolve, 10));
  const mid = getImportJob(created.jobId)!;
  assert.equal(mid.status, 'running');
  assert.equal(mid.phase, 'importing');
  assert.equal(mid.currentBatch, 50);
  assert.equal(mid.processed, 5000);

  release({ httpStatus: 200, body: { created: 5000, skipped: 0 } });
  const done = await running;
  assert.equal(done?.status, 'completed');
  assert.equal(done?.phase, 'completed');
  assert.equal(done?.httpStatus, 200);
  assert.deepEqual(done?.result, { created: 5000, skipped: 0 });
  assert.ok(done?.completedAt);
  assert.equal(done?.error, null);
});

test('校验失败透传：400/403 记为 failed 并保留 error / rowErrors，且不允许再把失败任务改回进行中', async () => {
  resetImportJobsForTests();
  const job = createImportJob({ kind: 'products', tenantSchema: 'tenant_a', userId: 'u1', fileName: '商品.xlsx' });
  await runImportJob(job.jobId, async () => ({
    httpStatus: 400,
    body: {
      error: '表格有 2 处问题，未导入任何商品，请修改后重新上传：第 2 行……',
      rowErrors: ['第 2 行「进货价」不是数字：abc', '第 3 行条码重复'],
    },
  }));
  const failed = getImportJob(job.jobId)!;
  assert.equal(failed.status, 'failed');
  assert.equal(failed.phase, 'failed');
  assert.equal(failed.httpStatus, 400);
  assert.match(failed.error || '', /表格有 2 处问题/);
  assert.deepEqual(failed.rowErrors, ['第 2 行「进货价」不是数字：abc', '第 3 行条码重复']);

  // 已结束任务不会被迟到的进度回调改写
  const after = updateImportJobProgress(job.jobId, { phase: 'importing', processed: 10 });
  assert.equal(after?.status, 'failed');
  assert.equal(after?.phase, 'failed');
});

test('部分成功（207）视为任务完成而非失败；403 权限拦截记为失败', async () => {
  resetImportJobsForTests();
  const partialJob = createImportJob({ kind: 'sales', tenantSchema: 'tenant_a', userId: 'u1', fileName: 'a.xlsx' });
  await runImportJob(partialJob.jobId, async () => ({
    httpStatus: 207,
    body: { partial: true, created: 400, failedBatch: { index: 5, error: '库存不足' }, error: '第 5 批失败' },
  }));
  const partial = getImportJob(partialJob.jobId)!;
  assert.equal(partial.status, 'completed');
  assert.equal(partial.httpStatus, 207);
  assert.equal((partial.result as { partial?: boolean }).partial, true);
  assert.equal(partial.error, '第 5 批失败');

  const forbiddenJob = createImportJob({ kind: 'sales', tenantSchema: 'tenant_a', userId: 'u1', fileName: 'b.xlsx' });
  await runImportJob(forbiddenJob.jobId, async () => ({ httpStatus: 403, body: { error: '无开单权限' } }));
  const forbidden = getImportJob(forbiddenJob.jobId)!;
  assert.equal(forbidden.status, 'failed');
  assert.equal(forbidden.httpStatus, 403);
  assert.equal(forbidden.error, '无开单权限');
});

test('后台 runner 抛未预期异常时记为 500 失败，不影响进程', async () => {
  resetImportJobsForTests();
  const job = createImportJob({ kind: 'customers', tenantSchema: 'tenant_a', userId: 'u1', fileName: 'c.xlsx' });
  const finished = await runImportJob(job.jobId, async () => { throw new Error('boom'); });
  assert.equal(finished?.status, 'failed');
  assert.equal(finished?.httpStatus, 500);
  assert.match(finished?.error || '', /执行异常/);
});

test('跨租户与越权隔离：仅任务发起人或同租户管理员可查，其余一律查不到（404 口径）', () => {
  resetImportJobsForTests();
  const job = createImportJob({ kind: 'customers', tenantSchema: 'tenant_a', userId: 'creator', fileName: '客户.xlsx' });

  // 发起人本人
  assert.equal(getAccessibleImportJob(job.jobId, { tenantSchema: 'tenant_a', userId: 'creator', role: 'STAFF' })?.jobId, job.jobId);
  // 同租户管理员
  assert.equal(getAccessibleImportJob(job.jobId, { tenantSchema: 'tenant_a', userId: 'admin', role: 'ADMIN' })?.jobId, job.jobId);
  // 同租户普通员工（非发起人）
  assert.equal(getAccessibleImportJob(job.jobId, { tenantSchema: 'tenant_a', userId: 'other', role: 'STAFF' }), null);
  // 跨租户管理员也不行
  assert.equal(getAccessibleImportJob(job.jobId, { tenantSchema: 'tenant_b', userId: 'creator', role: 'ADMIN' }), null);
  assert.equal(getAccessibleImportJob(job.jobId, { tenantSchema: 'tenant_b', userId: 'admin', role: 'ADMIN' }), null);
  // 不存在的任务
  assert.equal(getAccessibleImportJob('not-exist', { tenantSchema: 'tenant_a', userId: 'creator', role: 'ADMIN' }), null);
  // 单元级判断
  assert.equal(canAccessImportJob({ tenantSchema: 'tenant_a', userId: 'creator' }, { tenantSchema: 'tenant_a', userId: 'x' }), false);
});

test('完成后保留 TTL 并自动清理过期记录，防止内存泄漏', () => {
  resetImportJobsForTests();
  const base = 1_700_000_000_000;
  const job = createImportJob({ kind: 'sales', tenantSchema: 'tenant_a', userId: 'u1', fileName: 'a.xlsx' }, base);
  finishImportJob(job.jobId, { httpStatus: 200, body: { created: 1 } }, base + 5000);
  // TTL 边界前仍可查
  assert.equal(getImportJob(job.jobId, base + 5000 + IMPORT_JOB_TTL_MS - 1)?.status, 'completed');
  // 达到 TTL 后被清理
  assert.equal(getImportJob(job.jobId, base + 5000 + IMPORT_JOB_TTL_MS), null);
  // 再次读取仍为空（已从内存删除）
  assert.equal(getImportJob(job.jobId, base + 5000 + IMPORT_JOB_TTL_MS + 1), null);

  // 运行中的任务不会因 TTL 被清掉
  const running = createImportJob({ kind: 'products', tenantSchema: 'tenant_a', userId: 'u1', fileName: 'b.xlsx' }, base);
  updateImportJobProgress(running.jobId, { phase: 'importing', currentBatch: 1, totalBatches: 2, processed: 1, total: 2 }, base);
  assert.equal(getImportJob(running.jobId, base + IMPORT_JOB_TTL_MS * 3)?.status, 'running');
});

test('进度字段做上界钳制：批次不超过总批次、已处理不超过总数', () => {
  resetImportJobsForTests();
  const job = createImportJob({ kind: 'sales', tenantSchema: 'tenant_a', userId: 'u1', fileName: 'a.xlsx' });
  updateImportJobProgress(job.jobId, { phase: 'importing', currentBatch: 99, totalBatches: 50, processed: 999999, total: 5000 });
  const snap = getImportJob(job.jobId)!;
  assert.equal(snap.currentBatch, 50);
  assert.equal(snap.processed, 5000);
  assert.equal(snap.totalBatches, 50);
  assert.equal(snap.total, 5000);
});

test('前端轮询助手：POST 带 ?async=1，收到 202 后每秒轮询进度并返回原样结果', async () => {
  const calls: Array<{ url: string; method: string }> = [];
  const jobId = 'job-123';
  const states: ImportJobView[] = [
    {
      jobId, kind: 'sales', fileName: 'a.xlsx', status: 'running', phase: 'validating',
      currentBatch: 0, totalBatches: 50, processed: 0, total: 5000, httpStatus: null, result: null, error: null, rowErrors: null,
    },
    {
      jobId, kind: 'sales', fileName: 'a.xlsx', status: 'running', phase: 'importing',
      currentBatch: 12, totalBatches: 50, processed: 1150, total: 5000, httpStatus: null, result: null, error: null, rowErrors: null,
    },
    {
      jobId, kind: 'sales', fileName: 'a.xlsx', status: 'completed', phase: 'completed',
      currentBatch: 50, totalBatches: 50, processed: 5000, total: 5000, httpStatus: 200,
      result: { created: 5000, createdItems: 10000, skipped: 0, createdCustomers: 3, createdProducts: 4 }, error: null, rowErrors: null,
    },
  ];
  let pollIndex = 0;
  const responses: Array<{ status: number; json: unknown }> = [
    { status: 202, json: { jobId, status: 'queued' } },
    { status: 200, json: states[0] },
    { status: 200, json: states[1] },
    { status: 200, json: states[2] },
  ];
  let fetchIndex = 0;
  const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push({ url, method: init?.method || 'GET' });
    const spec = responses[fetchIndex++];
    return {
      status: spec.status,
      ok: spec.status >= 200 && spec.status < 300,
      json: async () => spec.json,
    } as Response;
  }) as unknown as typeof fetch;
  const messages: string[] = [];
  const sleeps: number[] = [];
  const result = await submitAsyncImport('/api/sales/import', new FormData(), {
    fetchImpl,
    intervalMs: 1000,
    sleep: async (ms) => { sleeps.push(ms); },
    onProgress: (message) => messages.push(message),
  });

  assert.equal(calls[0].url, '/api/sales/import?async=1');
  assert.equal(calls[0].method, 'POST');
  assert.equal(calls[1].url, '/api/import-jobs/job-123');
  assert.equal(calls.length, 4);
  assert.deepEqual(sleeps, [1000, 1000, 1000]);
  assert.ok(messages.some((m) => m.includes('全表校验') && m.includes('5000')));
  assert.ok(messages.some((m) => m.includes('正在导入第 12 / 50 批') && m.includes('1150 / 5000')));
  assert.equal(result.status, 200);
  assert.equal(result.body.created, 5000);
  assert.equal(result.job?.status, 'completed');
  assert.equal(pollIndex, 0);
});

test('前端轮询助手：失败任务返回原始 HTTP 等效状态码与错误详情；同步回退响应原样返回', async () => {
  // 1) 后台校验失败 → 400 + error/rowErrors
  const failedJob: ImportJobView = {
    jobId: 'job-fail', kind: 'products', fileName: 'p.xlsx', status: 'failed', phase: 'failed',
    currentBatch: 0, totalBatches: 0, processed: 0, total: 0, httpStatus: 400,
    result: { error: '表格有 1 处问题', rowErrors: ['第 2 行超长'] }, error: '表格有 1 处问题', rowErrors: ['第 2 行超长'],
  };
  let step = 0;
  const fetchFail = (async () => {
    step += 1;
    if (step === 1) return { status: 202, ok: true, json: async () => ({ jobId: 'job-fail', status: 'queued' }) } as Response;
    return { status: 200, ok: true, json: async () => failedJob } as Response;
  }) as unknown as typeof fetch;
  const failed = await submitAsyncImport('/api/products/import', new FormData(), {
    fetchImpl: fetchFail,
    sleep: async () => {},
  });
  assert.equal(failed.status, 400);
  assert.equal(failed.body.error, '表格有 1 处问题');
  assert.deepEqual(failed.body.rowErrors, ['第 2 行超长']);

  // 2) 服务端直接返回非 202（例如参数校验 400）→ 原样返回
  const fetchReject = (async () => ({
    status: 400,
    ok: false,
    json: async () => ({ error: '请先选择要导入的 .xlsx 文件' }),
  })) as unknown as typeof fetch;
  const rejected = await submitAsyncImport('/api/customers/import', new FormData(), { fetchImpl: fetchReject });
  assert.equal(rejected.status, 400);
  assert.equal(rejected.body.error, '请先选择要导入的 .xlsx 文件');
});

test('进度文案格式覆盖 queued / parsing / validating / importing / completed / failed', () => {
  const base: ImportJobView = {
    jobId: 'j', status: 'running', phase: 'queued', currentBatch: 0, totalBatches: 0, processed: 0, total: 0,
    httpStatus: null, result: null, error: null, rowErrors: null,
  };
  assert.match(formatImportJobProgress({ ...base, phase: 'queued' }), /等待后台处理/);
  assert.match(formatImportJobProgress({ ...base, phase: 'parsing' }), /正在解析 Excel/);
  assert.match(formatImportJobProgress({ ...base, phase: 'validating', total: 5000 }), /正在全表校验（共 5000 条）/);
  assert.match(
    formatImportJobProgress({ ...base, phase: 'importing', currentBatch: 3, totalBatches: 50, processed: 250, total: 5000 }),
    /正在导入第 3 \/ 50 批.*已处理 250 \/ 5000 条/,
  );
  assert.match(formatImportJobProgress({ ...base, phase: 'completed' }), /导入完成/);
  assert.match(formatImportJobProgress({ ...base, phase: 'failed' }), /导入失败/);
});

test('三处导入路由接入 ?async=1 与 202 排队响应，并新增受权限保护的进度查询路由', () => {
  for (const file of [
    'src/app/api/sales/import/route.ts',
    'src/app/api/products/import/route.ts',
    'src/app/api/customers/import/route.ts',
  ]) {
    const source = read(file);
    assert.match(source, /req\.nextUrl\.searchParams\.get\('async'\) === '1'/, `${file} 缺少 ?async=1 分支`);
    assert.match(source, /status: 202, headers: \{ 'Cache-Control': 'no-store' \}/, `${file} 应返回 202 Accepted`);
    assert.match(source, /status: 'queued'/, `${file} 应返回 queued 状态`);
    assert.match(source, /runImportJob\(job\.jobId/, `${file} 应在后台通过 runImportJob 执行`);
    assert.match(source, /updateImportJobProgress\(job\.jobId, patch\)/, `${file} 应实时更新进度`);
    assert.match(source, /reportProgress\(\{ phase: 'importing', currentBatch:/, `${file} 应上报分批导入进度`);
  }
  const pollRoute = read('src/app/api/import-jobs/[jobId]/route.ts');
  assert.match(pollRoute, /const auth = await requireAuth\(\);/);
  assert.match(pollRoute, /if \(auth\.error\) return withNoStore\(auth\.error\);/);
  assert.match(pollRoute, /getAccessibleImportJob\(jobId, auth\.user\)/);
  assert.match(pollRoute, /status: 404/, '跨租户/越权统一返回 404');
  assert.match(pollRoute, /return noStoreJson\(job\);/);

  for (const file of [
    'src/components/modules/SalesOrderListView.tsx',
    'src/components/modules/ProductsView.tsx',
    'src/components/modules/CustomersView.tsx',
  ]) {
    const source = read(file);
    assert.match(source, /submitAsyncImport\('\/api\/(?:sales|products|customers)\/import', fd/, `${file} 应走异步导入助手`);
    assert.match(source, /disabled=\{importing\}/, `${file} 导入中应禁用关闭/重复提交`);
    assert.match(source, /importProgress/, `${file} 应显示实时进度`);
  }
});
