import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * 真库验证（v2.1.79）：账套代理上的 `$transaction` 与「防销账」计数的配合。
 *
 * 单测（tests/order-index-transaction.test.ts）覆盖了 `trackOrderIndexTransaction` 的时机语义；
 * 这里在真实 PostgreSQL 上核对两件只有真引擎才能回答的事：
 *  1. Prisma 的 `$transaction(callback)` 返回的 Promise **确实在 COMMIT 之后**才结算，
 *     因此「提交前不销账」的保护在真实事务里生效（回调内销账无效，提交后有效）；
 *  2. 异步建事务被 reject（SQL 报错回滚）之后计数归零，不会让该账套此后永久无法销账。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('账套代理的交互式 / 数组事务：COMMIT 后才解除防销账，异常路径不泄漏计数', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const {
    ackOrderIndexDirty,
    clearOrderIndexDirty,
    markOrderIndexDirty,
    orderIndexDirtySnapshot,
  } = await import('../src/lib/order-index-dirty');

  const schema = 'public';
  const db = getPrismaForSchema(schema);

  try {
    // ---------------------------------------------------------------- 1. 交互式事务：回调内销账无效
    clearOrderIndexDirty(schema);
    markOrderIndexDirty(schema, 'sales', ['tx-integration-1']);
    const first = orderIndexDirtySnapshot(schema, 'sales');
    const value = await db.$transaction(async (tx) => {
      const rows = (await tx.$queryRaw`SELECT 1 AS one`) as Array<{ one: number }>;
      assert.equal(Number(rows[0]?.one), 1, '回调里的 SQL 必须在真实事务连接上执行');
      ackOrderIndexDirty(schema, 'sales', first.version);
      assert.deepEqual(
        orderIndexDirtySnapshot(schema, 'sales').ids,
        ['tx-integration-1'],
        '事务未 COMMIT 时销账必须无效（否则这次写入永远进不了索引）',
      );
      return 'committed-value';
    });
    assert.equal(value, 'committed-value', '事务代理必须原样透传 $transaction 的返回值');
    ackOrderIndexDirty(schema, 'sales', first.version);
    assert.deepEqual(
      orderIndexDirtySnapshot(schema, 'sales').ids,
      [],
      'COMMIT 完成后计数已释放，可以正常销账',
    );

    // ---------------------------------------------------------------- 2. 事务失败（回滚）：计数归零
    await assert.rejects(
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT * FROM jh_erp_missing_table_for_2179`;
      }),
    );
    clearOrderIndexDirty(schema);
    markOrderIndexDirty(schema, 'sales', ['tx-integration-2']);
    const second = orderIndexDirtySnapshot(schema, 'sales');
    ackOrderIndexDirty(schema, 'sales', second.version);
    assert.deepEqual(
      orderIndexDirtySnapshot(schema, 'sales').ids,
      [],
      '一次回滚不能让该账套永久无法销账（计数泄漏会让索引一直全量重载）',
    );

    // ---------------------------------------------------------------- 3. 数组形式事务同样受保护且不泄漏
    clearOrderIndexDirty(schema);
    markOrderIndexDirty(schema, 'purchase', ['tx-integration-3']);
    const third = orderIndexDirtySnapshot(schema, 'purchase');
    const results = (await db.$transaction([db.$queryRaw`SELECT 2 AS two`])) as Array<Array<{ two: number }>>;
    assert.equal(Number(results[0]?.[0]?.two), 2, '数组事务的返回值原样透传');
    const duringArray = orderIndexDirtySnapshot(schema, 'purchase');
    assert.deepEqual(duringArray.ids, ['tx-integration-3']);
    ackOrderIndexDirty(schema, 'purchase', third.version);
    assert.deepEqual(orderIndexDirtySnapshot(schema, 'purchase').ids, [], '数组事务结束后可以销账');

    // ---------------------------------------------------------------- 4. 事务内取快照、COMMIT 后才销账（v2.1.80）
    // 真实引擎上的提交窗口：并发查询在 Tx 未 COMMIT 时取得快照、读到提交前的数据，
    // 而 ack 到达时事务已经结束。只比版本 / 只查「ack 这一刻有没有事务」都会误销账。
    clearOrderIndexDirty(schema);
    markOrderIndexDirty(schema, 'sales', ['tx-integration-4']);
    const captured: { snapshot?: { version: number; openTransactions: number } } = {};
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 4 AS four`;
      captured.snapshot = orderIndexDirtySnapshot(schema, 'sales');
      assert.equal(captured.snapshot.openTransactions, 1, '事务内的快照必须带着未结束事务数');
      return 'ok';
    });
    const snapshotInTransaction = captured.snapshot!;
    ackOrderIndexDirty(schema, 'sales', snapshotInTransaction.version, snapshotInTransaction.openTransactions);
    assert.deepEqual(
      orderIndexDirtySnapshot(schema, 'sales').ids,
      ['tx-integration-4'],
      'COMMIT 后才到达的 ack 不能为一份提交前取得的快照销账（否则这次写入永远进不了索引）',
    );
    const afterCommit = orderIndexDirtySnapshot(schema, 'sales');
    assert.equal(afterCommit.openTransactions, 0);
    ackOrderIndexDirty(schema, 'sales', afterCommit.version, afterCommit.openTransactions);
    assert.deepEqual(orderIndexDirtySnapshot(schema, 'sales').ids, [], '事务外重新取快照后可以销账');
  } finally {
    clearOrderIndexDirty(schema);
    await db.$disconnect().catch(() => {});
  }
});
