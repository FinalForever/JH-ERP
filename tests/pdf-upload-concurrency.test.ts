import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { forEachWithConcurrency } from '../src/lib/async-concurrency';

const root = process.cwd();

test('有界并发迭代不超过指定并发数且每项恰好执行一次', async () => {
  const items = Array.from({ length: 16 }, (_, index) => index);
  const seen = new Array(items.length).fill(0);
  let active = 0;
  let peak = 0;

  await forEachWithConcurrency(items, 2, async (item) => {
    active += 1;
    peak = Math.max(peak, active);
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
    seen[item] += 1;
    active -= 1;
  });

  assert.equal(peak, 2);
  assert.deepEqual(seen, new Array(items.length).fill(1));
  assert.equal(active, 0);
});

test('有界并发迭代在失败后停止分配新项并等待在途工作结束', async () => {
  const started: number[] = [];
  let releaseFirst!: () => void;
  const firstGate = new Promise<void>((resolve) => { releaseFirst = resolve; });
  let settled = false;
  const pending = forEachWithConcurrency([0, 1, 2, 3], 2, async (item) => {
    started.push(item);
    if (item === 0) await firstGate;
    if (item === 1) throw new Error('expected worker failure');
  });
  const observed = pending.then(
    () => { settled = true; },
    () => { settled = true; },
  );

  try {
    await new Promise<void>((resolve) => setImmediate(resolve));
    assert.deepEqual(started, [0, 1]);
    assert.equal(settled, false);
  } finally {
    releaseFirst();
  }

  await assert.rejects(pending, /expected worker failure/);
  await observed;
  assert.deepEqual(started, [0, 1]);
});

test('PDF 图片并发处理继续对每张图片执行安全文件名、授权和受保护读取', () => {
  const route = readFileSync(join(root, 'src/app/api/export/pdf/route.ts'), 'utf8');
  assert.match(route, /const MAX_CONCURRENT_PDF_UPLOADS = 2/);
  assert.match(route, /forEachWithConcurrency\(uniqueUploadRefs, MAX_CONCURRENT_PDF_UPLOADS/);
  assert.match(route, /isSafeUploadFilename\(fname\)/);
  assert.match(route, /awaitWithAbort\(canReadUploadedFile\(user, tenantSchema, fname\), signal\)/);
  assert.match(route, /awaitWithAbort\(readUploadedFile\(fname, tenantSchema\), signal\)/);
  assert.match(route, /replaceImgUploadSources\(html, replacements\)/);
});
