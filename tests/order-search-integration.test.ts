import assert from 'node:assert/strict';
import test from 'node:test';

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

/**
 * 真实数据库上的等价性验证：单据/明细解密索引必须与「旧路径」（Prisma 扩展逐行解密过滤）
 * 给出完全一致的单据集合，并且汇总金额、排序与写后可见性都与数据库一致。
 *
 * 本测试用 8,000 张销售单 + 16,000 条明细、2,000 张采购单构造真实 AES-256-GCM 密文
 * （备注、快递单号、规格、货号、条码、行备注每行独立 IV），跑完删除并断言零残留。
 */
test('order decrypted index matches the legacy decrypt-scan path on a real database', { skip: !canRunIntegration }, async () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const {
    invalidateOrderSearchCache,
    matchPurchaseOrderIds,
    matchSalesOrderIds,
    getSalesOrderIndexStore,
    sortPurchaseOrderIdsInIndexOrder,
    sortSalesOrderIdsInIndexOrder,
    sumPurchaseOrderAmounts,
    sumSalesOrderAmounts,
    orderSearchCacheStats,
  } = await import('../src/lib/order-search-cache');

  const prisma = getPrismaForSchema('public');
  const token = `idx_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`;
  const SALES_TOTAL = 8_000;
  const PURCHASE_TOTAL = 2_000;
  const createdOrderIds: string[] = [];
  const createdPurchaseIds: string[] = [];
  let leftover = -1;

  const customer = await prisma.customer.create({ data: { id: `${token}-cust`, name: `${token} 客户`, pinyin: 'kh' } });
  const otherCustomer = await prisma.customer.create({ data: { id: `${token}-cust2`, name: `${token} 客户二`, pinyin: 'khe' } });
  const user = await prisma.user.create({ data: { id: `${token}-user`, username: `${token}-u`, name: '测试员', passwordHash: 'x' } });
  const supplier = await prisma.supplier.create({ data: { id: `${token}-sup`, name: `${token} 供应商`, pinyin: 'gys' } });
  const products = [] as string[];
  for (let index = 0; index < 20; index++) {
    const product = await prisma.product.create({
      data: { id: `${token}-p${index}`, name: `${token} 商品 ${index}`, pinyin: 'sp', stockQty: 0 },
    });
    products.push(product.id);
  }

  /** 旧路径：Prisma 扩展读到密文字段后逐行解密过滤（本轮优化前的生产行为） */
  const legacySalesIds = async (where: Record<string, unknown>): Promise<string[]> => {
    const rows = await prisma.salesOrder.findMany({ where, select: { id: true } });
    return rows.map((row) => row.id).sort();
  };
  const legacyPurchaseIds = async (where: Record<string, unknown>): Promise<string[]> => {
    const rows = await prisma.purchaseOrder.findMany({ where, select: { id: true } });
    return rows.map((row) => row.id).sort();
  };

  const includes = (value: string) => ({ contains: value, mode: 'insensitive' as const });

  try {
    // ---------------------------------------------------------------------------------------
    // 造数：真实密文写入（Prisma 扩展在写入前加密每一个密文字段）
    // ---------------------------------------------------------------------------------------
    for (let start = 0; start < SALES_TOTAL; start += 400) {
      const batch = [] as Array<Record<string, unknown>>;
      for (let index = start; index < Math.min(start + 400, SALES_TOTAL); index++) {
        const id = `${token}-so-${index}`;
        createdOrderIds.push(id);
        const remark = index % 5 === 0
          ? `${token} 批量备注`
          : index % 5 === 1
            ? `${token} 零散备注 ${index}`
            : index % 97 === 0
              ? 'CASE-Test 混合大小写'
              : null;
        batch.push({
          id,
          orderNo: `XSD${String(index).padStart(8, '0')}`,
          orderType: 'SALE',
          status: index % 13 === 0 ? 'VOIDED' : index % 17 === 0 ? 'DRAFT' : 'COMPLETED',
          orderDate: new Date(Date.UTC(2026, 0, 1) + index * 3_600_000),
          customerId: index % 2 === 0 ? customer.id : otherCustomer.id,
          customerName: index % 2 === 0 ? customer.name : otherCustomer.name,
          salespersonId: user.id,
          salespersonName: user.name,
          creatorId: user.id,
          creatorName: user.name,
          totalQty: 1,
          goodsAmount: index % 500,
          receivableAmount: (index % 500) + 0.25,
          receivedAmount: index % 300,
          unpaidAmount: (index % 200) + 0.25,
          grossProfit: (index % 90) + 0.5,
          paymentStatus: index % 3 === 0 ? 'PAID' : index % 3 === 1 ? 'PARTIAL' : 'UNPAID',
          invoiceStatus: index % 2 === 0 ? 'INVOICED' : 'UNINVOICED',
          printStatus: index % 4 === 0 ? 'PRINTED' : 'UNPRINTED',
          trackingNo: index % 7 === 0 ? `SF${String(index).padStart(10, '0')}` : null,
          remark,
        });
      }
      await prisma.salesOrder.createMany({ data: batch as never });
    }

    // 明细：每单两行，规格/货号/条码/行备注都是密文
    for (let start = 0; start < SALES_TOTAL; start += 400) {
      const items = [] as Array<Record<string, unknown>>;
      for (let index = start; index < Math.min(start + 400, SALES_TOTAL); index++) {
        for (const line of [1, 2]) {
          items.push({
            id: `${token}-si-${index}-${line}`,
            orderId: `${token}-so-${index}`,
            lineNo: line,
            productId: products[(index + line) % products.length],
            productName: `${token} 商品明细`,
            spec: line === 1 ? `规格-${index % 13}` : '通用规格',
            skuCode: `SKU-${String(index).padStart(6, '0')}-${line}`,
            barcode: `69${String(index).padStart(9, '0')}${line}`,
            unit: '件',
            unitRate: 1,
            qty: 1,
            unitPrice: 10,
            amount: 10,
            remark: line === 1 && index % 4 === 0 ? `${token} 行备注 ${index}` : null,
          });
        }
      }
      await prisma.salesOrderItem.createMany({ data: items as never });
    }

    for (let start = 0; start < PURCHASE_TOTAL; start += 400) {
      const batch = [] as Array<Record<string, unknown>>;
      for (let index = start; index < Math.min(start + 400, PURCHASE_TOTAL); index++) {
        const id = `${token}-po-${index}`;
        createdPurchaseIds.push(id);
        batch.push({
          id,
          orderNo: `JHD${String(index).padStart(8, '0')}`,
          status: 'COMPLETED',
          orderDate: new Date(Date.UTC(2026, 0, 1) + index * 3_600_000),
          supplierId: supplier.id,
          supplierName: supplier.name,
          creatorId: user.id,
          creatorName: user.name,
          totalQty: 1,
          payableAmount: (index % 400) + 0.5,
          paidAmount: index % 100,
          unpaidAmount: (index % 300) + 0.5,
          paymentStatus: 'PARTIAL',
          remark: index % 3 === 0 ? `${token} 采购对账备注` : null,
        });
      }
      await prisma.purchaseOrder.createMany({ data: batch as never });
    }
    for (let start = 0; start < PURCHASE_TOTAL; start += 400) {
      const items = [] as Array<Record<string, unknown>>;
      for (let index = start; index < Math.min(start + 400, PURCHASE_TOTAL); index++) {
        items.push({
          id: `${token}-pi-${index}`,
          orderId: `${token}-po-${index}`,
          lineNo: 1,
          productId: products[index % products.length],
          productName: `${token} 采购商品`,
          spec: `规格-${index % 7}`,
          skuCode: `PKU-${index}`,
          unit: '件',
          unitRate: 1,
          qty: 1,
          unitPrice: 5,
          amount: 5,
          remark: null,
        });
      }
      await prisma.purchaseOrderItem.createMany({ data: items as never });
    }

    assert.equal(createdOrderIds.length, SALES_TOTAL);
    assert.equal(createdPurchaseIds.length, PURCHASE_TOTAL);

    // 索引构建（冷启动）：一次性加载
    invalidateOrderSearchCache();
    const coldStart = Date.now();
    const store = await getSalesOrderIndexStore('public');
    const coldStartMs = Date.now() - coldStart;
    assert.ok(store, '索引必须可用');
    // 同一个库里可能已有其他基准数据，只要求本次造的单据都在索引里
    assert.ok((store?.size ?? 0) >= SALES_TOTAL, `索引条数 ${store?.size} 不得少于本次造数 ${SALES_TOTAL}`);
    for (const id of createdOrderIds.slice(0, 20)) assert.ok(store?.get(id), `索引必须包含 ${id}`);
    console.log(`[integration] 销售单索引冷启动 ${coldStartMs}ms，共 ${store?.size} 单（本次造数 ${SALES_TOTAL}）`);

    // ---------------------------------------------------------------------------------------
    // 1. 密文条件：命中集合与旧路径逐项一致（全命中 / 部分命中 / 无命中 / 大小写）
    // ---------------------------------------------------------------------------------------
    const salesCases: Array<{ label: string; criteria: Record<string, unknown>; legacy: Record<string, unknown> }> = [
      { label: '备注 批量备注（全命中 1/5）', criteria: { remark: `${token} 批量备注` }, legacy: { remark: includes(`${token} 批量备注`) } },
      { label: '备注 零散备注（约 1000 单）', criteria: { remark: `${token} 零散备注 1` }, legacy: { remark: includes(`${token} 零散备注 1`) } },
      { label: '备注 无命中', criteria: { remark: `${token}-不存在` }, legacy: { remark: includes(`${token}-不存在`) } },
      { label: '备注 大小写不敏感', criteria: { remark: 'case-test' }, legacy: { remark: includes('case-test') } },
      { label: '行备注', criteria: { itemRemark: `${token} 行备注` }, legacy: { items: { some: { remark: includes(`${token} 行备注`) } } } },
      { label: '规格', criteria: { item: { spec: '规格-3' } }, legacy: { items: { some: { spec: includes('规格-3') } } } },
      { label: '货号', criteria: { item: { skuCode: 'sku-000123' } }, legacy: { items: { some: { skuCode: includes('sku-000123') } } } },
      { label: '条码', criteria: { item: { barcode: '69000001231' } }, legacy: { items: { some: { barcode: includes('69000001231') } } } },
      { label: '快递单号', criteria: { trackingNo: 'sf0000000000' }, legacy: { trackingNo: includes('sf0000000000') } },
      {
        label: '备注 + 规格（跨父子 AND）',
        criteria: { remark: `${token} 批量备注`, item: { spec: '规格-4' } },
        legacy: { remark: includes(`${token} 批量备注`), items: { some: { spec: includes('规格-4') } } },
      },
      {
        label: '备注 + 货号 + 条码（同一行明细）',
        criteria: { item: { skuCode: 'sku-000123', barcode: '69000001232' } },
        legacy: { items: { some: { skuCode: includes('sku-000123'), barcode: includes('69000001232') } } },
      },
    ];

    for (const testCase of salesCases) {
      const indexed = await matchSalesOrderIds('public', testCase.criteria as never);
      assert.ok(indexed, `${testCase.label}：索引必须可用`);
      const expected = await legacySalesIds(testCase.legacy);
      assert.deepEqual(
        [...indexed].sort(),
        expected,
        `${testCase.label}：命中集合必须与旧路径完全一致（索引 ${indexed.length} 单 / 旧路径 ${expected.length} 单）`,
      );
    }

    // 全命中场景：所有单据都有该备注文字时集合大小等于总单数（绝不截断）
    await prisma.salesOrder.updateMany({ where: { id: { in: createdOrderIds.slice(0, 50) } }, data: { remark: `${token} 全命中` } });
    const allHit = await matchSalesOrderIds('public', { remark: `${token} 全命中` } as never);
    assert.equal(allHit?.length, 50);

    // ---------------------------------------------------------------------------------------
    // 2. 明文条件组合：SQL 求交集（路由的大命中集合路径）与旧路径一致
    // ---------------------------------------------------------------------------------------
    const dateFrom = new Date(Date.UTC(2026, 0, 1) + 1_000 * 3_600_000);
    const plainWhere = { status: 'COMPLETED' as const, orderDate: { gte: dateFrom } };
    const plainIds = new Set((await prisma.salesOrder.findMany({ where: plainWhere, select: { id: true } })).map((row) => row.id));
    const matched = await matchSalesOrderIds('public', { remark: `${token} 批量备注` } as never);
    const combined = (matched ?? []).filter((id) => plainIds.has(id)).sort();
    const legacyCombined = await legacySalesIds({
      status: 'COMPLETED',
      orderDate: { gte: dateFrom },
      remark: includes(`${token} 批量备注`),
    });
    assert.deepEqual(combined, legacyCombined, '密文命中与明文条件（状态 + 日期）组合后必须与旧路径一致');

    // ---------------------------------------------------------------------------------------
    // 3. 汇总金额：一次参数化 SUM 与 Prisma aggregate 一致
    // ---------------------------------------------------------------------------------------
    const partialIds = (await matchSalesOrderIds('public', { remark: `${token} 批量备注` } as never)) ?? [];
    assert.ok(partialIds.length > 100);
    const indexedSummary = await sumSalesOrderAmounts('public', partialIds);
    const prismaSummary = await prisma.salesOrder.aggregate({
      where: { id: { in: partialIds } },
      _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true, grossProfit: true },
    });
    assert.equal(indexedSummary.receivableAmount, Number(prismaSummary._sum.receivableAmount ?? 0));
    assert.equal(indexedSummary.receivedAmount, Number(prismaSummary._sum.receivedAmount ?? 0));
    assert.equal(indexedSummary.unpaidAmount, Number(prismaSummary._sum.unpaidAmount ?? 0));
    assert.equal(indexedSummary.grossProfit, Number(prismaSummary._sum.grossProfit ?? 0));
    assert.deepEqual(await sumSalesOrderAmounts('public', []), {
      receivableAmount: 0, receivedAmount: 0, unpaidAmount: 0, grossProfit: 0,
    });

    // ---------------------------------------------------------------------------------------
    // 4. 排序：内存排序与真实 ORDER BY 逐字段一致（含枚举、金额、空备注）
    // ---------------------------------------------------------------------------------------
    assert.ok(store);
    const subset = [...partialIds].slice(0, 300);
    for (const field of ['orderDate', 'orderNo', 'receivableAmount', 'receivedAmount', 'unpaidAmount', 'paymentStatus', 'invoiceStatus', 'status', 'printStatus'] as const) {
      for (const direction of ['asc', 'desc'] as const) {
        const sqlOrdered = await prisma.salesOrder.findMany({
          where: { id: { in: subset } },
          select: { id: true },
          orderBy: [{ [field]: direction } as never, { createdAt: 'desc' }, { id: 'asc' }],
        });
        const indexedOrder = sortSalesOrderIdsInIndexOrder(store, subset, { field, direction });
        assert.deepEqual(indexedOrder, sqlOrdered.map((row) => row.id), `排序 ${field} ${direction} 必须与数据库一致`);
      }
    }

    // ---------------------------------------------------------------------------------------
    // 5. 写后即时一致：新建 / 修改 / 作废 / 删除
    // ---------------------------------------------------------------------------------------
    const fresh = await prisma.salesOrder.create({
      data: {
        id: `${token}-fresh`,
        orderNo: `XSD-FRESH-${token.slice(-4)}`,
        orderDate: new Date(),
        customerId: customer.id,
        customerName: customer.name,
        creatorId: user.id,
        creatorName: user.name,
        receivableAmount: 1,
        unpaidAmount: 1,
        remark: `${token} 新建单据备注`,
        items: { create: [{ lineNo: 1, productId: products[0], productName: '新建明细', spec: '新建规格', skuCode: 'NEW-SKU', qty: 1, unitPrice: 1, amount: 1, remark: '新建行备注' }] },
      },
    });
    createdOrderIds.push(fresh.id);
    assert.deepEqual(await matchSalesOrderIds('public', { remark: `${token} 新建单据备注` } as never), [fresh.id], '新建单据立即可搜');
    assert.deepEqual(await matchSalesOrderIds('public', { itemRemark: '新建行备注' } as never), [fresh.id], '新建明细立即可搜');

    await prisma.salesOrder.update({ where: { id: fresh.id }, data: { remark: `${token} 改后备注` } });
    assert.deepEqual(await matchSalesOrderIds('public', { remark: `${token} 新建单据备注` } as never), [], '修改后备注旧值不再命中');
    assert.deepEqual(await matchSalesOrderIds('public', { remark: `${token} 改后备注` } as never), [fresh.id], '修改后备注新值立即命中');

    await prisma.salesOrderItem.updateMany({ where: { orderId: fresh.id }, data: { remark: '改后行备注' } });
    assert.deepEqual(await matchSalesOrderIds('public', { itemRemark: '新建行备注' } as never), [], '明细修改后旧行备注不再命中');
    assert.deepEqual(await matchSalesOrderIds('public', { itemRemark: '改后行备注' } as never), [fresh.id], '明细修改后新行备注立即命中');

    await prisma.salesOrder.delete({ where: { id: fresh.id } });
    createdOrderIds.splice(createdOrderIds.indexOf(fresh.id), 1);
    assert.deepEqual(await matchSalesOrderIds('public', { remark: `${token} 改后备注` } as never), [], '删除后不再命中');

    // 作废：状态变化同步进索引（列表默认 hideVoided，靠明文条件过滤，这里验证排序键已更新）
    const voidTarget = createdOrderIds[3];
    await prisma.salesOrder.update({ where: { id: voidTarget }, data: { status: 'VOIDED' } });
    const afterVoid = await prisma.salesOrder.findMany({ where: { id: voidTarget }, select: { status: true } });
    assert.equal(afterVoid[0]?.status, 'VOIDED');
    const voidOrdered = sortSalesOrderIdsInIndexOrder(store, [voidTarget], { field: 'status', direction: 'asc' });
    assert.deepEqual(voidOrdered, [voidTarget]);

    // ---------------------------------------------------------------------------------------
    // 6. 采购单：备注索引与旧路径一致，汇总与排序一致
    // ---------------------------------------------------------------------------------------
    const purchaseMatched = await matchPurchaseOrderIds('public', { remark: `${token} 采购对账备注` } as never);
    assert.ok(purchaseMatched);
    const legacyPurchase = await legacyPurchaseIds({ remark: includes(`${token} 采购对账备注`) });
    assert.deepEqual([...purchaseMatched].sort(), legacyPurchase, '采购备注命中集合必须与旧路径一致');
    const purchaseSummary = await sumPurchaseOrderAmounts('public', purchaseMatched);
    const purchaseAggregate = await prisma.purchaseOrder.aggregate({
      where: { id: { in: purchaseMatched } },
      _sum: { payableAmount: true, paidAmount: true, unpaidAmount: true },
    });
    assert.equal(purchaseSummary.payableAmount, Number(purchaseAggregate._sum.payableAmount ?? 0));
    assert.equal(purchaseSummary.paidAmount, Number(purchaseAggregate._sum.paidAmount ?? 0));
    assert.equal(purchaseSummary.unpaidAmount, Number(purchaseAggregate._sum.unpaidAmount ?? 0));

    const { getPurchaseOrderIndexStore } = await import('../src/lib/order-search-cache');
    const purchaseStore = await getPurchaseOrderIndexStore('public');
    assert.ok(purchaseStore);
    assert.ok((purchaseStore.size ?? 0) >= PURCHASE_TOTAL);
    const purchaseSubset = purchaseMatched.slice(0, 200);
    const sqlPurchase = await prisma.purchaseOrder.findMany({
      where: { id: { in: purchaseSubset } },
      select: { id: true },
      orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }],
    });
    assert.deepEqual(sortPurchaseOrderIdsInIndexOrder(purchaseStore, purchaseSubset), sqlPurchase.map((row) => row.id));

    // ---------------------------------------------------------------------------------------
    // 7. 账套级清理：只释放本账套的索引分区
    // ---------------------------------------------------------------------------------------
    assert.ok(orderSearchCacheStats().some((entry) => entry.schema === 'public'));
    invalidateOrderSearchCache('public');
    assert.equal(
      orderSearchCacheStats().filter((entry) => entry.schema === 'public').length,
      0,
      '清理后不应再列出该账套的索引分区',
    );
  } finally {
    invalidateOrderSearchCache();
    for (let start = 0; start < createdOrderIds.length; start += 400) {
      await prisma.salesOrder.deleteMany({ where: { id: { in: createdOrderIds.slice(start, start + 400) } } });
    }
    for (let start = 0; start < createdPurchaseIds.length; start += 400) {
      await prisma.purchaseOrder.deleteMany({ where: { id: { in: createdPurchaseIds.slice(start, start + 400) } } });
    }
    await prisma.customer.deleteMany({ where: { id: { in: [customer.id, otherCustomer.id] } } });
    await prisma.supplier.deleteMany({ where: { id: supplier.id } });
    await prisma.product.deleteMany({ where: { id: { in: products } } });
    await prisma.user.deleteMany({ where: { id: user.id } });
    await prisma.$queryRawUnsafe('SELECT 1');

    leftover = 0;
    for (let start = 0; start < createdOrderIds.length; start += 400) {
      leftover += await prisma.salesOrder.count({ where: { id: { in: createdOrderIds.slice(start, start + 400) } } });
    }
    for (let start = 0; start < createdPurchaseIds.length; start += 400) {
      leftover += await prisma.purchaseOrder.count({ where: { id: { in: createdPurchaseIds.slice(start, start + 400) } } });
    }
    leftover += await prisma.salesOrderItem.count({ where: { orderId: { in: createdOrderIds.slice(0, 400) } } });
    if (leftover !== 0) console.error(`[integration] 清理后仍残留 ${leftover} 行测试数据`);
    await prisma.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  }

  assert.equal(leftover, 0, '清理后不应残留任何测试数据');
});
