import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  ackOrderIndexDirty,
  clearOrderIndexDirty,
  markOrderIndexDirty,
  orderIndexDirtySnapshot,
  trackOrderIndexTransaction,
} from '../src/lib/order-index-dirty';

/**
 * 事务防销账（v2.1.79）
 *
 * 背景：单据/明细写入后由 Prisma 扩展登记「受影响单据」，下一次查询刷新索引后销账。
 * 事务期间的写入在 COMMIT 之前就可被其他请求看到登记，而并发查询读不到未提交的数据：
 * 若在 COMMIT 完成前销账，这次写入就再也不会进索引（列表与导出长期返回旧命中）。
 *
 * 本文件验证 `trackOrderIndexTransaction`（prisma.ts 的事务代理唯一入口）的两个时机：
 *  1. 交互式事务**回调返回后、COMMIT 尚未完成**期间，销账必须无效；
 *  2. 事务 Promise 结算（含异步建事务被 reject、回调根本没执行）之后，计数必须归零，
 *     不能因为一次连接池排队超时就让该账套永久无法销账。
 */

const prismaSource = readFileSync('src/lib/prisma.ts', 'utf8');

function pendingCommit(): { promise: Promise<string>; release: () => void } {
  let release!: () => void;
  const promise = new Promise<string>((resolve) => {
    release = () => resolve('committed');
  });
  return { promise, release };
}

function seedDirty(schema: string, ids: string[]): { version: number } {
  clearOrderIndexDirty(schema);
  markOrderIndexDirty(schema, 'sales', ids);
  return orderIndexDirtySnapshot(schema, 'sales');
}

test('回调返回后、COMMIT 完成前不销账；COMMIT 结算后才允许销账', async () => {
  const schema = 'jh_t_tx_commit';
  const snapshot = seedDirty(schema, ['o-commit']);
  const commit = pendingCommit();
  let callbackReturned = false;

  const transaction = trackOrderIndexTransaction(schema, () => {
    // 模拟 Prisma：先在同一连接上跑完回调（此时尚未 COMMIT），
    // 返回给调用方的却是「等 COMMIT 确认」的那个 Promise
    void Promise.resolve().then(() => {
      callbackReturned = true;
    });
    return commit.promise;
  });

  // 让回调与微任务跑完：回调确实已经返回
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  assert.equal(callbackReturned, true, '前置条件：回调已返回');

  ackOrderIndexDirty(schema, 'sales', snapshot.version);
  assert.deepEqual(
    orderIndexDirtySnapshot(schema, 'sales').ids,
    ['o-commit'],
    '回调返回后立刻销账会让这次写入在 COMMIT 后永远进不了索引',
  );

  commit.release();
  assert.equal(await transaction, 'committed', '事务 Promise 的结算值要原样透传（$transaction 的返回值）');
  ackOrderIndexDirty(schema, 'sales', snapshot.version);
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, [], 'COMMIT 完成后可以正常销账');
  clearOrderIndexDirty(schema);
});

test('异步建事务被 reject（回调未执行）时计数归零，不会永久泄漏', async () => {
  const schema = 'jh_t_tx_reject';
  const snapshot = seedDirty(schema, ['o-reject']);
  let callbackInvoked = false;

  const transaction = trackOrderIndexTransaction(schema, () => {
    // 例如连接池排队超时 / 租户角色握手失败：Prisma 在调用回调之前就 reject
    return Promise.reject(new Error('Timed out fetching a new connection from the pool'));
  });
  await assert.rejects(transaction, /Timed out fetching a new connection/);
  assert.equal(callbackInvoked, false, '回调没有被调用');

  ackOrderIndexDirty(schema, 'sales', snapshot.version);
  assert.deepEqual(
    orderIndexDirtySnapshot(schema, 'sales').ids,
    [],
    '泄漏的计数会让该账套此后永不销账（索引一直全量重载）',
  );
  // 清掉登记后，同一账套的下一次事务仍照常受保护与释放
  clearOrderIndexDirty(schema);
  const next = seedDirty(schema, ['o-next']);
  await trackOrderIndexTransaction(schema, () => Promise.resolve('ok'));
  ackOrderIndexDirty(schema, 'sales', next.version);
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, [], '一次 reject 不能污染后续事务');
  clearOrderIndexDirty(schema);
});

test('同步抛错（参数校验失败）立即释放计数并原样抛出', () => {
  const schema = 'jh_t_tx_sync';
  const snapshot = seedDirty(schema, ['o-sync']);

  assert.throws(
    () => trackOrderIndexTransaction(schema, () => {
      throw new Error('JH-ERP: 非法事务参数');
    }),
    /非法事务参数/,
  );

  ackOrderIndexDirty(schema, 'sales', snapshot.version);
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, [], '同步抛错同样不能泄漏计数');
  clearOrderIndexDirty(schema);
});

test('数组形式事务与普通返回值同样走同一个保护（返回 Promise 且透传结果）', async () => {
  const schema = 'jh_t_tx_array';
  const snapshot = seedDirty(schema, ['o-array']);

  const result = trackOrderIndexTransaction(schema, () => ['a', 'b']);
  assert.equal(typeof result.then, 'function', '统一返回 Promise，便于 .finally 绑定');
  ackOrderIndexDirty(schema, 'sales', snapshot.version);
  assert.deepEqual(
    orderIndexDirtySnapshot(schema, 'sales').ids,
    ['o-array'],
    '结算前仍然挡住销账',
  );
  assert.deepEqual(await result, ['a', 'b']);
  ackOrderIndexDirty(schema, 'sales', snapshot.version);
  assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, []);
  clearOrderIndexDirty(schema);
});

test('prisma.ts 的交互式事务不再在回调里提前结束保护，而是等整个事务 Promise 结算', () => {
  // 回调内的 finally 会在 PostgreSQL COMMIT 之前释放保护
  assert.doesNotMatch(
    prismaSource,
    /finally\s*\{\s*\n?\s*\/\/[^\n]*\n?\s*finish\(\);/,
    '不能在事务回调的 finally 里结束事务计数',
  );
  assert.match(prismaSource, /import \{ noteOrderIndexWrite, trackOrderIndexTransaction \} from '\.\/order-index-dirty';/);
  // 两种事务形式都走同一个保护函数
  assert.equal(
    [...prismaSource.matchAll(/trackOrderIndexTransaction\(safe, \(\) =>/g)].length,
    2,
    '数组形式与交互式形式都要挂上同一个保护',
  );
  // 交互式分支仍然把「账套 + 事务客户端」放进异步上下文（加密条件在事务内走本事务连接）
  assert.match(
    prismaSource,
    /encryptedWhereTransactionStorage\.run\(\{ schema: safe, tx \}, async \(\) => firstArgument\(tx\)\)/,
  );
});
