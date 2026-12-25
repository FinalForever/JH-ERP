import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 50 项
 *
 * 同一批单据（销售已完成 / 退货已完成 / 报价单 / 草稿 / 作废）在真库上跑生产代码：
 *   · `sumSalesOrderAmounts(..., 'mixed')` 只算已完成、排除报价单、退货取负（净额）；
 *   · `'return'` / `'quote'` 单类型视图按该类型汇总且不取负；
 *   · 进货 `purchaseSummaryWhere` + aggregate 排除作废单。
 * 旧写法（不加状态/类型条件、退货正着加）在同一批数据上会得到明显不同的数字。
 */

const databaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('销售/进货列表汇总口径（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { sumSalesOrderAmounts, sumPurchaseOrderAmounts } = await import('../src/lib/order-search-cache');
  const { purchaseSummaryWhere } = await import('../src/lib/order-list-summary');
  const db = getPrismaForSchema('public');
  const suffix = `v2191v${Date.now().toString(36)}`;
  const orderIds: string[] = [];
  const supplierIds: string[] = [];
  const purchaseIds: string[] = [];

  let customerId = '';
  try {
    const customer = await db.customer.create({ data: { name: `验收汇总客户-${suffix}`, pinyin: '' } });
    customerId = customer.id;
    const mk = async (input: { orderNo: string; orderType: 'SALE' | 'RETURN' | 'QUOTE'; status: 'DRAFT' | 'COMPLETED' | 'VOIDED'; receivable: number; received: number; unpaid: number; gross: number; ledgerApplied?: boolean }) => {
      const row = await db.salesOrder.create({
        data: {
          orderNo: `${input.orderNo}-${suffix}`,
          orderType: input.orderType,
          status: input.status,
          ledgerApplied: input.ledgerApplied ?? true,
          orderDate: new Date('2026-12-10T12:00:00+08:00'),
          customerId,
          customerName: '验收客户',
          creatorId: `v2191-${suffix}`,
          creatorName: '验收脚本',
          totalQty: 1,
          receivableAmount: input.receivable,
          receivedAmount: input.received,
          unpaidAmount: input.unpaid,
          grossProfit: input.gross,
          paymentStatus: 'UNPAID',
          invoiceStatus: 'UNINVOICED',
          printStatus: 'UNPRINTED',
        },
      });
      orderIds.push(row.id);
      return row.id;
    };

    await mk({ orderNo: 'XS', orderType: 'SALE', status: 'COMPLETED', receivable: 1000, received: 600, unpaid: 400, gross: 300 });
    await mk({ orderNo: 'HIST', orderType: 'SALE', status: 'COMPLETED', receivable: 200, received: 50, unpaid: 150, gross: 60, ledgerApplied: false });
    await mk({ orderNo: 'XT', orderType: 'RETURN', status: 'COMPLETED', receivable: 300, received: 100, unpaid: 200, gross: 90 });
    await mk({ orderNo: 'BJ', orderType: 'QUOTE', status: 'COMPLETED', receivable: 5000, received: 0, unpaid: 5000, gross: 1500 });
    await mk({ orderNo: 'CG', orderType: 'SALE', status: 'DRAFT', receivable: 700, received: 0, unpaid: 700, gross: 200 });
    await mk({ orderNo: 'ZF', orderType: 'SALE', status: 'VOIDED', receivable: 900, received: 0, unpaid: 900, gross: 250 });

    const mixed = await sumSalesOrderAmounts('public', orderIds, 'mixed');
    assert.deepEqual(
      {
        receivableAmount: mixed.receivableAmount, receivedAmount: mixed.receivedAmount,
        unpaidAmount: mixed.unpaidAmount, grossProfit: mixed.grossProfit,
      },
      { receivableAmount: 900, receivedAmount: 550, unpaidAmount: 350, grossProfit: 270 },
      '销售（含历史导入已完成单）− 退货；草稿、作废、报价单都不算',
    );

    const onlyReturns = await sumSalesOrderAmounts('public', orderIds, 'return');
    assert.equal(onlyReturns.receivableAmount, 300, '单类型视图按原值汇总（不取负）');
    const onlyQuotes = await sumSalesOrderAmounts('public', orderIds, 'quote');
    assert.equal(onlyQuotes.receivableAmount, 5000);

    // 旧口径对照：全部正着加 = 7,900（含报价单、草稿、作废，且退货未抵扣）
    const naive = 1000 + 300 + 5000 + 700 + 900;
    assert.equal(naive, 7900);

    // ================================================================ 进货：排除作废
    const supplier = await db.supplier.create({ data: { name: `验收汇总供应商-${suffix}`, pinyin: '' } });
    supplierIds.push(supplier.id);
    const mkPurchase = async (orderNo: string, status: 'COMPLETED' | 'VOIDED', payable: number) => {
      const row = await db.purchaseOrder.create({
        data: {
          orderNo: `${orderNo}-${suffix}`, status, orderDate: new Date('2026-12-10T12:00:00+08:00'),
          supplierId: supplier.id, supplierName: supplier.name, creatorId: `v2191-${suffix}`, creatorName: '验收脚本',
          totalQty: 1, payableAmount: payable, paidAmount: 0, unpaidAmount: payable, paymentStatus: 'UNPAID',
        },
      });
      purchaseIds.push(row.id);
      return row.id;
    };
    const okId = await mkPurchase('JH', 'COMPLETED', 400);
    await mkPurchase('JHZF', 'VOIDED', 600);

    const agg = await db.purchaseOrder.aggregate({
      where: purchaseSummaryWhere({}),
      _sum: { payableAmount: true, paidAmount: true, unpaidAmount: true },
    });
    assert.equal(Number(agg._sum.payableAmount), 400, '作废进货单不计入汇总');

    const sums = await sumPurchaseOrderAmounts('public', purchaseIds);
    assert.equal(Number(sums.payableAmount), 400, '大命中集合同样排除作废');
    assert.equal(String(okId).length > 0, true);
  } finally {
    if (purchaseIds.length) await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseIds } } }).catch(() => {});
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } }).catch(() => {});
    if (orderIds.length) await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } }).catch(() => {});
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } }).catch(() => {});
    assert.deepEqual(
      { sales: await db.salesOrder.count(), purchases: await db.purchaseOrder.count(), suppliers: await db.supplier.count(), customers: await db.customer.count() },
      { sales: 0, purchases: 0, suppliers: 0, customers: 0 },
      '验收数据必须清理干净',
    );
  }
});
