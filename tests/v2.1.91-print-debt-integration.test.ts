import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 63 项
 *
 * 打印单据的「此前欠款 / 累计欠款」在真库上跑一遍：
 *  - Prisma 的 `Decimal` 字段进到 `resolvePrintDebt` 必须照常换算（不是 NaN）；
 *  - 已完成销售单：客户实时欠款 ¥1,500 / 本单挂账 ¥500 → 此前欠款 ¥1,000；
 *  - 已完成退货单：客户实时欠款 ¥200 / 本单退 ¥300 → 此前欠款 ¥500（旧口径 `Math.max(0, 欠款-本单)` 会得到 -100 → 0）；
 *  - 预收款客户（欠款 -500）不被抹成 0；
 *  - 草稿单不产生欠款。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('打印此前欠款/累计欠款在真库 Decimal 上取值正确（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { resolvePrintDebt } = await import('../src/lib/print-debt');
  const db = getPrismaForSchema('public');
  const suffix = `v2191p${Date.now().toString(36)}`;
  const orderIds: string[] = [];
  let customerId = '';

  try {
    const customer = await db.customer.create({ data: { name: `验收打印欠款客户-${suffix}`, pinyin: '', debtBalance: 1500 } });
    customerId = customer.id;
    const mk = async (input: { orderNo: string; orderType: 'SALE' | 'RETURN' | 'QUOTE'; status: 'DRAFT' | 'COMPLETED' | 'VOIDED'; unpaid: number; discounted: number; receivable: number; freight?: number }) => {
      const row = await db.salesOrder.create({
        data: {
          orderNo: `${input.orderNo}-${suffix}`,
          orderType: input.orderType,
          status: input.status,
          orderDate: new Date('2026-12-10T12:00:00+08:00'),
          customerId,
          customerName: '验收客户',
          creatorId: `v2191-${suffix}`,
          creatorName: '验收脚本',
          totalQty: 1,
          discountedAmount: input.discounted,
          receivableAmount: input.receivable,
          freightAmount: input.freight ?? 0,
          receivedAmount: 0,
          unpaidAmount: input.unpaid,
          paymentStatus: 'UNPAID',
          invoiceStatus: 'UNINVOICED',
          printStatus: 'UNPRINTED',
        },
      });
      orderIds.push(row.id);
      return row;
    };

    const sale = await mk({ orderNo: 'XSP', orderType: 'SALE', status: 'COMPLETED', unpaid: 500, discounted: 1500, receivable: 1500 });
    const saleFigures = resolvePrintDebt(sale, Number(customer.debtBalance));
    assert.equal(saleFigures.totalDebt, 1500);
    assert.equal(saleFigures.prevDebt, 1000);

    // 退货单：客户欠款已减到 200，本单退 300 → 此前 500
    const ret = await mk({ orderNo: 'XTP', orderType: 'RETURN', status: 'COMPLETED', unpaid: 300, discounted: 300, receivable: 300 });
    const retFigures = resolvePrintDebt(ret, 200);
    assert.equal(retFigures.totalDebt, 200);
    assert.equal(retFigures.prevDebt, 500);

    // Decimal 直接进函数（无实时欠款）也要算得出数、不能是 NaN
    const fromDecimal = resolvePrintDebt(ret);
    assert.equal(fromDecimal.totalDebt, -300);
    assert.ok(Number.isFinite(fromDecimal.prevDebt));

    // 预收款客户欠款为负：原样保留
    const prepay = resolvePrintDebt(sale, -500);
    assert.equal(prepay.totalDebt, -500);

    // 草稿单不产生欠款
    const draft = await mk({ orderNo: 'XSC', orderType: 'SALE', status: 'DRAFT', unpaid: 800, discounted: 800, receivable: 800 });
    const draftFigures = resolvePrintDebt(draft);
    assert.equal(draftFigures.totalDebt, 0);
    assert.equal(draftFigures.prevDebt, 0);

    // 抹零 = 应收 - 折后 - 运费
    const rounded = await mk({ orderNo: 'XSR', orderType: 'SALE', status: 'COMPLETED', unpaid: 0, discounted: 100.5, receivable: 100 });
    assert.equal(resolvePrintDebt(rounded, 0).roundingAmount, -0.5);
  } finally {
    if (orderIds.length) await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } }).catch(() => {});
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } }).catch(() => {});
    assert.deepEqual(
      { sales: await db.salesOrder.count(), customers: await db.customer.count() },
      { sales: 0, customers: 0 },
      '验收数据必须清理干净',
    );
  }
});
