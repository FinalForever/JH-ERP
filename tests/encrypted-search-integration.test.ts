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
      barcode: index === 3 ? `${token}-唯一游标` : null,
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

    // 7. 回归：findFirst 的 skip / 负数 take 边界必须与「无加密条件」的常规行为一致。
    //    旧实现只取命中集合首条（`ids.slice(0, 1)`），findFirst({ skip: 2 }) 永远返回第 1 条。
    //    stockQty 每行唯一且与插入顺序一致，按它排序后下标即命中序号。
    //    先重入请求上下文清空命中缓存：首个查询走真实扫描，后续几次复用同一命中集合（两种情形都要正确切片）。
    enterTenantSchema('public');
    const byStock = [...allRows].sort((a, b) => Number(a.stockQty) - Number(b.stockQty));
    const orderByStock = [{ stockQty: 'asc' as const }];
    const plainWhere = { id: { in: createdIds } };
    for (const skip of [0, 1, 2, 25]) {
      const encrypted = await prisma.product.findFirst({
        where,
        select: { id: true, stockQty: true },
        orderBy: orderByStock,
        skip,
      });
      const plain = await prisma.product.findFirst({
        where: plainWhere,
        select: { id: true, stockQty: true },
        orderBy: orderByStock,
        skip,
      });
      assert.equal(plain?.id, byStock[skip]?.id, `无加密条件时 skip=${skip} 的参照值`);
      assert.equal(encrypted?.id, byStock[skip]?.id, `findFirst skip=${skip} 必须返回跳过 ${skip} 条后的那一条`);
      assert.equal(encrypted?.id, plain?.id, `findFirst skip=${skip} 与无加密条件时一致`);
    }
    assert.equal(
      await prisma.product.findFirst({ where, orderBy: orderByStock, skip: createdIds.length }),
      null,
      'skip 等于命中数时返回 null',
    );
    assert.equal(
      await prisma.product.findFirst({ where, orderBy: orderByStock, skip: createdIds.length + 7 }),
      null,
      'skip 超出命中数时返回 null',
    );
    assert.equal(
      (await prisma.product.findFirst({ where, select: { id: true }, orderBy: orderByStock, take: -1 }))?.id,
      byStock[byStock.length - 1].id,
      'take: -1 取最后一条（与无加密条件时一致）',
    );
    assert.equal(
      (await prisma.product.findFirst({ where, select: { id: true }, orderBy: orderByStock, skip: 2, take: -1 }))?.id,
      byStock[byStock.length - 3].id,
      'take: -1 + skip 从末尾向前推',
    );
    assert.equal(
      (await prisma.product.findFirst({ where, select: { id: true }, orderBy: orderByStock, cursor: { id: byStock[3].id }, skip: 2 }))?.id,
      byStock[5].id,
      'cursor + skip 与无加密条件时的位置一致',
    );
    const barcodeCursor = { barcode: `${token}-唯一游标` };
    const encryptedBeforeBarcodeCursor = await prisma.product.findMany({
      where,
      select: { id: true },
      orderBy: orderByStock,
      cursor: barcodeCursor,
      take: -3,
    });
    const plainBeforeBarcodeCursor = await prisma.product.findMany({
      where: plainWhere,
      select: { id: true },
      orderBy: orderByStock,
      cursor: barcodeCursor,
      take: -3,
    });
    assert.deepEqual(
      encryptedBeforeBarcodeCursor.map((row) => row.id),
      plainBeforeBarcodeCursor.map((row) => row.id),
      '负数 take + 非 id 唯一键 barcode 游标应与 Prisma 普通查询一致',
    );
    assert.equal(
      (await prisma.product.findFirst({ where, select: { id: true }, orderBy: orderByStock, cursor: barcodeCursor, take: -1 }))?.id,
      (await prisma.product.findFirst({ where: plainWhere, select: { id: true }, orderBy: orderByStock, cursor: barcodeCursor, take: -1 }))?.id,
      'findFirst 的负数 take 也支持非 id 唯一游标',
    );
    // Prisma 7.10.1 对 findMany 的小数 skip/take 使用 Math.trunc；加密过滤必须保持相同结果。
    const fractionalPaginationCases: Array<{ skip?: number; take?: number }> = [
      { skip: 0.5 },
      { skip: 1.5 },
      { take: 1.5 },
      { take: -1.5 },
      { skip: 1.5, take: -2.5 },
    ];
    for (const pageArgs of fractionalPaginationCases) {
      const encryptedPage = await prisma.product.findMany({
        where,
        select: { id: true },
        orderBy: orderByStock,
        ...pageArgs,
      });
      const plainPage = await prisma.product.findMany({
        where: plainWhere,
        select: { id: true },
        orderBy: orderByStock,
        ...pageArgs,
      });
      assert.deepEqual(
        encryptedPage.map((row) => row.id),
        plainPage.map((row) => row.id),
        `小数分页 ${JSON.stringify(pageArgs)} 应与 Prisma 普通查询一致`,
      );
    }
    for (const skip of [0.5, 1.5]) {
      const encryptedFirst = await prisma.product.findFirst({ where, select: { id: true }, orderBy: orderByStock, skip });
      const plainFirst = await prisma.product.findFirst({ where: plainWhere, select: { id: true }, orderBy: orderByStock, skip });
      assert.equal(encryptedFirst?.id, plainFirst?.id, `findFirst 小数 skip=${skip} 应与 Prisma 普通查询一致`);
    }
    // 普通 Prisma 对负 skip 会报错；加密路径不能把它钳制为首页。
    await assert.rejects(() => prisma.product.findMany({ where, skip: -1 }), /skip/i);
    await assert.rejects(() => prisma.product.findMany({ where: plainWhere, skip: -1 }), /skip/i);
    await assert.rejects(() => prisma.product.findFirst({ where, skip: -1 }), /skip/i);
    await assert.rejects(() => prisma.product.findFirst({ where: plainWhere, skip: -1 }), /skip/i);
    // 非法 take（非 1 / -1）在两条路径上都报同一个 Input error，而不是静默返回第一条
    await assert.rejects(
      () => prisma.product.findFirst({ where, orderBy: orderByStock, take: 2 }),
      /isn't 1 or -1/,
    );
    await assert.rejects(
      () => prisma.product.findFirst({ where: plainWhere, orderBy: orderByStock, take: 2 }),
      /isn't 1 or -1/,
    );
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
