import assert from 'node:assert/strict';
import test from 'node:test';

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

/**
 * 真实数据库上的密文宽搜等价性验证：
 * 批量游标扫描 + 共享命中集合必须与“读出全部行、在内存里过滤”的参照实现给出完全一致的
 * 总数、分页顺序与汇总金额（含无命中 / 部分命中 / 全命中）。
 */
test('encrypted wide search matches the reference scan for total, paging and aggregates', { skip: !canRunIntegration }, async () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { enterTenantSchema, getPrismaForSchema } = await import('../src/lib/prisma');
  const prisma = getPrismaForSchema('public');
  const token = `宽搜_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const total = 12000;
  const createdIds: string[] = [];
  let leftoverRows = -1;

  try {
    // 造出可检索的商品名：一部分带关键字，一部分不带
    const rows = Array.from({ length: total }, (_, index) => ({
      id: `${token}-${index}`,
      name: index % 3 === 0 ? `${token} 命中 ${index}` : `${token} 其他 ${index}`,
      pinyin: 'ks',
      stockQty: index,
      remark: `${token} 备注 ${index % 7}`,
    }));
    for (let start = 0; start < rows.length; start += 500) {
      const batch = rows.slice(start, start + 500);
      await prisma.product.createMany({ data: batch });
      createdIds.push(...batch.map((row) => row.id));
    }
    assert.equal(createdIds.length, total, '测试数据必须全部写入');

    const where = { name: { contains: token, mode: 'insensitive' as const } };
    const partialWhere = { name: { contains: `${token} 命中`, mode: 'insensitive' as const } };
    const noneWhere = { name: { contains: `${token}-不存在`, mode: 'insensitive' as const } };

    const allRows = await prisma.product.findMany({
      where: { id: { in: createdIds } },
      select: { id: true, name: true, createdAt: true, stockQty: true },
    });
    const reference = (filter: (name: string) => boolean) =>
      allRows
        .filter((row) => filter(row.name))
        .sort((a, b) => b.createdAt.getTime() - a.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));

    // 1. 总数：与参照实现一致
    const expectedAll = reference((name) => name.toLowerCase().includes(token.toLowerCase()));
    assert.equal(await prisma.product.count({ where }), expectedAll.length);

    // 2. 分页：逐页 id 顺序与参照的排序完全一致，且各页无重复
    const pageSize = 20;
    const collected: string[] = [];
    for (let page = 0; page < 4; page++) {
      const pageRows = await prisma.product.findMany({
        where,
        select: { id: true, name: true },
        orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
        skip: page * pageSize,
        take: pageSize,
      });
      assert.deepEqual(
        pageRows.map((row) => row.id),
        expectedAll.slice(page * pageSize, (page + 1) * pageSize).map((row) => row.id),
        `page ${page + 1} order`,
      );
      collected.push(...pageRows.map((row) => row.id));
    }
    assert.equal(new Set(collected).size, collected.length);

    // 3. 汇总：命中集合上的 _sum / _count 与参照实现一致
    const expectedPartial = reference((name) => name.toLowerCase().includes(`${token} 命中`.toLowerCase()));
    const aggregate = await prisma.product.aggregate({
      where: partialWhere,
      _sum: { stockQty: true },
      _count: true,
    });
    assert.equal(Number(aggregate._sum.stockQty ?? 0), expectedPartial.reduce((acc, row) => acc + Number(row.stockQty), 0));
    assert.equal(aggregate._count, expectedPartial.length);

    // 4. 无命中：总数 0、页为空、汇总为 0
    assert.equal(await prisma.product.count({ where: noneWhere }), 0);
    assert.deepEqual(await prisma.product.findMany({ where: noneWhere, take: 20 }), []);
    const emptyAggregate = await prisma.product.aggregate({ where: noneWhere, _sum: { stockQty: true }, _count: true });
    assert.equal(emptyAggregate._count, 0);
    assert.equal(Number(emptyAggregate._sum.stockQty ?? 0), 0);

    // 5. 全命中：包含关键字的所有行都返回（跨越多个扫描批次）
    const allMatch = await prisma.product.findMany({
      where,
      select: { id: true },
      orderBy: [{ createdAt: 'desc' }, { id: 'asc' }],
    });
    assert.equal(allMatch.length, expectedAll.length);
    assert.ok(allMatch.length > 10000, '全命中样本必须跨多个扫描批次（默认每批 10000 行）');
    assert.deepEqual(allMatch.map((row) => row.id), expectedAll.map((row) => row.id), '全命中时跨批次顺序一致');

    // 6. 回归：同一请求内相同 where、不同 orderBy 不串用命中缓存。
    //    进入请求上下文后 findMany / count / aggregate 才会共用请求级命中集合；
    //    stockQty 每行唯一，两套排序结果完全相反，串用缓存会立刻暴露成顺序错误。
    enterTenantSchema('public');
    const byStockAsc = [...allRows].sort((a, b) => Number(a.stockQty) - Number(b.stockQty));
    const firstStockAsc = await prisma.product.findMany({
      where,
      select: { id: true, stockQty: true },
      orderBy: [{ stockQty: 'asc' }],
      take: 25,
    });
    assert.deepEqual(firstStockAsc.map((row) => row.id), byStockAsc.slice(0, 25).map((row) => row.id), 'asc 升序首页');

    const firstStockDesc = await prisma.product.findMany({
      where,
      select: { id: true, stockQty: true },
      orderBy: [{ stockQty: 'desc' }],
      take: 25,
    });
    assert.deepEqual(
      firstStockDesc.map((row) => row.id),
      [...byStockAsc].reverse().slice(0, 25).map((row) => row.id),
      '同一请求、同一 where 换成 desc 后必须重新排序，不能返回 asc 的命中列表',
    );

    const secondStockDesc = await prisma.product.findMany({
      where,
      select: { id: true, stockQty: true },
      orderBy: [{ stockQty: 'desc' }],
      skip: 25,
      take: 25,
    });
    assert.deepEqual(
      secondStockDesc.map((row) => row.id),
      [...byStockAsc].reverse().slice(25, 50).map((row) => row.id),
      'desc 第二页仍按 desc 排序切片',
    );
    assert.equal(await prisma.product.count({ where }), expectedAll.length, 'count 复用命中集合后总数不变');
  } finally {
    // 彻底删除本次生成的 12,000 行（分块避免 PostgreSQL 参数上限），再断言没有残留
    for (let start = 0; start < createdIds.length; start += 5000) {
      const chunk = createdIds.slice(start, start + 5000);
      await prisma.product.deleteMany({ where: { id: { in: chunk } } });
    }
    leftoverRows = 0;
    for (let start = 0; start < createdIds.length; start += 5000) {
      leftoverRows += await prisma.product.count({ where: { id: { in: createdIds.slice(start, start + 5000) } } });
    }
    if (leftoverRows !== 0) console.error(`[integration] 清理后仍残留 ${leftoverRows} 行测试数据`);
    await prisma.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  }

  // 放在 finally 之后：清理永远执行，残留断言只在主流程走完时判定
  assert.equal(leftoverRows, 0, '清理后不应残留任何测试数据（旧实现只删前 5000 行，留下 7000 行）');
});
