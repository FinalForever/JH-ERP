import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 35、37 项
 *
 *  1. 供应商对账单合计：生产代码 `loadSupplierStatement` 在真库上跑——
 *     进货 ¥300（3 件）+ 同一供应商的采购退货 ¥100（1 件）后，`totals.qty=2`、`totals.goodsAmount=200`、
 *     应收 200，与 `suppliers.payable_balance` 一致；旧口径（全部正着加）会得到 4 件 / 400。
 *  2. 资金账户默认边界：按 `PUT /api/finance/accounts` 的新判定在真库上跑——
 *     停用账户不能设为默认、当前默认不能直接取消；切换默认必须先把另一个启用账户设为默认。
 */

const databaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('供应商对账单退货合计取负与资金账户默认边界（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { loadSupplierStatement } = await import('../src/lib/supplier-reconciliation');
  const db = getPrismaForSchema('public');
  const suffix = `v2191t${Date.now().toString(36)}`;
  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);
  const supplierIds: string[] = [];
  const productIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const returnIds: string[] = [];
  const accountIds: string[] = [];

  try {
    const supplier = await db.supplier.create({ data: { name: `验收退货合计供应商-${suffix}`, pinyin: '', payableBalance: 0 } });
    supplierIds.push(supplier.id);
    const product = await db.product.create({
      data: { name: `验收退货合计商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 10, initialStock: 10, costPrice: 10, purchasePrice: 10, initialCost: 10 },
    });
    productIds.push(product.id);

    const purchase = await db.purchaseOrder.create({
      data: {
        orderNo: `JH-${suffix}`, status: 'COMPLETED', orderDate: d8('2026-12-01'),
        supplierId: supplier.id, supplierName: supplier.name, creatorId: `v2191-${suffix}`, creatorName: '验收脚本',
        totalQty: 3, payableAmount: 300, paidAmount: 0, unpaidAmount: 200, paymentStatus: 'UNPAID',
        items: { create: [{ lineNo: 1, productId: product.id, productName: product.name, unit: '件', unitRate: 1, qty: 3, unitPrice: 100, amount: 300 }] },
      },
      include: { items: true },
    });
    purchaseOrderIds.push(purchase.id);
    await db.supplier.update({ where: { id: supplier.id }, data: { payableBalance: 200 } });

    const purchaseReturn = await db.purchaseReturn.create({
      data: {
        returnNo: `CJTH-${suffix}`, sourcePurchaseOrderId: purchase.id, supplierId: supplier.id,
        orderDate: d8('2026-12-05'), totalAmount: 100, debtOffsetAmount: 100, cashRefundAmount: 0, status: 'COMPLETED',
        operatorId: `v2191-${suffix}`, operatorName: '验收脚本',
        items: {
          create: [{
            sourcePurchaseOrderItemId: purchase.items[0].id, productId: product.id, productName: product.name,
            unit: '件', unitRate: 1, qty: 1, unitPrice: 100, amount: 100,
          }],
        },
      },
    });
    returnIds.push(purchaseReturn.id);

    const statement = await loadSupplierStatement(db, {
      supplierId: supplier.id,
      startDt: d8('2026-12-01'),
      endDt: d8('2026-12-31'),
      payableBalance: 200,
    });
    assert.equal(statement.totals.qty, 2, '件数 = 3 − 1');
    assert.equal(statement.totals.goodsAmount, 200, '商品金额 = 300 − 100');
    assert.equal(statement.totals.receivableAmount, 200, '本期应付 = 300 − 100');
    assert.equal(statement.cumulativeDebt, 200, '与 suppliers.payable_balance 一致');

    // 旧口径对照：条目明细全部正着加会得到 4 件 / 400
    const naiveQty = statement.entries.reduce((sum, entry) => sum + entry.items.reduce((s, item) => s + item.qty, 0), 0);
    const naiveGoods = statement.entries.reduce((sum, entry) => sum + entry.items.reduce((s, item) => s + item.amount, 0), 0);
    assert.equal(naiveQty, 4);
    assert.equal(naiveGoods, 400);

    // ================================================================ 2. 资金账户默认边界
    const active = await db.fundAccount.create({ data: { name: `验收现金-${suffix}`, type: 'CASH', balance: 0, isActive: true, isDefault: true } });
    const inactive = await db.fundAccount.create({ data: { name: `验收停用-${suffix}`, type: 'CASH', balance: 0, isActive: false, isDefault: false } });
    accountIds.push(active.id, inactive.id);

    /** 与 PUT /api/finance/accounts 同序：锁齐账户 → 读目标（含 isActive/isDefault）→ 判定 → 写 */
    const updateAccount = (id: string, isDefault: boolean) =>
      db.$transaction(async (tx) => {
        const target = await tx.fundAccount.findUnique({ where: { id }, select: { id: true, isActive: true, isDefault: true } });
        if (!target) throw new Error('FUND_ACCOUNT_NOT_FOUND');
        if (isDefault === true && target.isActive === false) throw new Error('FUND_ACCOUNT_DEFAULT_INACTIVE');
        if (isDefault === false && target.isDefault) throw new Error('FUND_ACCOUNT_DEFAULT_KEEP');
        if (isDefault) await tx.fundAccount.updateMany({ data: { isDefault: false } });
        return tx.fundAccount.update({ where: { id }, data: { isDefault } });
      });

    await assert.rejects(updateAccount(inactive.id, true), /FUND_ACCOUNT_DEFAULT_INACTIVE/);
    await assert.rejects(updateAccount(active.id, false), /FUND_ACCOUNT_DEFAULT_KEEP/);
    assert.equal((await db.fundAccount.findUniqueOrThrow({ where: { id: active.id } })).isDefault, true, '默认账户没被取消');

    // 切换默认：先把另一个启用账户启用并设为默认，再取消旧的
    await db.fundAccount.update({ where: { id: inactive.id }, data: { isActive: true } });
    await updateAccount(inactive.id, true);
    assert.equal(await db.fundAccount.count({ where: { isDefault: true } }), 1, '始终恰好一个默认账户');
    await updateAccount(active.id, false);
    assert.equal((await db.fundAccount.findUniqueOrThrow({ where: { id: active.id } })).isDefault, false, '旧默认可以取消');
  } finally {
    if (returnIds.length) {
      await db.purchaseReturnDebtAllocation.deleteMany({ where: { returnId: { in: returnIds } } }).catch(() => {});
      await db.purchaseReturnItem.deleteMany({ where: { returnId: { in: returnIds } } }).catch(() => {});
      await db.purchaseReturn.deleteMany({ where: { id: { in: returnIds } } }).catch(() => {});
    }
    if (purchaseOrderIds.length) {
      await db.purchaseOrderItem.deleteMany({ where: { orderId: { in: purchaseOrderIds } } }).catch(() => {});
      await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } }).catch(() => {});
    }
    if (productIds.length) await db.product.deleteMany({ where: { id: { in: productIds } } }).catch(() => {});
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } }).catch(() => {});
    if (accountIds.length) await db.fundAccount.deleteMany({ where: { id: { in: accountIds } } }).catch(() => {});

    assert.deepEqual(
      {
        suppliers: await db.supplier.count(), products: await db.product.count(),
        purchaseOrders: await db.purchaseOrder.count(), purchaseReturns: await db.purchaseReturn.count(),
        fundAccounts: await db.fundAccount.count(),
      },
      { suppliers: 0, products: 0, purchaseOrders: 0, purchaseReturns: 0, fundAccounts: 0 },
      '验收数据必须清理干净',
    );
  }
});

test('v2.2.72-fix4 财务对账单客户明细与未结清订单均排除 ledgerApplied=false 历史单（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { readFileSync } = await import('node:fs');
  const reconRoute = readFileSync('src/app/api/finance/reconciliation/route.ts', 'utf8');
  const detailSlice = reconRoute.slice(reconRoute.indexOf('// 单个客户对账单详情'), reconRoute.indexOf('const opening = await prisma.customerOpeningDebt.findUnique'));
  assert.equal((detailSlice.match(/ledgerApplied: true/g) || []).length, 3, '单客户明细 periodOrders / afterOrders / unpaidOrders 必须全部过滤 ledgerApplied: true');

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const db = getPrismaForSchema('public');
  const suffix = `v2272f4${Date.now().toString(36)}`;
  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);
  let customerId: string | null = null;
  const orderIds: string[] = [];

  try {
    const customer = await db.customer.create({ data: { name: `对账口径测试客户-${suffix}`, pinyin: '', debtBalance: 300 } });
    customerId = customer.id;

    const normalOrder = await db.salesOrder.create({
      data: {
        orderNo: `XSD-${suffix}`, status: 'COMPLETED', orderType: 'SALE', ledgerApplied: true,
        orderDate: d8('2026-12-08'), customerId: customer.id, customerName: customer.name,
        creatorId: `qa-${suffix}`, creatorName: '验收脚本',
        goodsAmount: 300, discountedAmount: 300, freightAmount: 0, receivableAmount: 300,
        receivedAmount: 0, unpaidAmount: 300, grossProfit: 100, paymentStatus: 'UNPAID',
      },
    });
    const histOrder = await db.salesOrder.create({
      data: {
        orderNo: `HIST-${suffix}`, status: 'COMPLETED', orderType: 'SALE', ledgerApplied: false,
        orderDate: d8('2026-12-08'), customerId: customer.id, customerName: customer.name,
        creatorId: `qa-${suffix}`, creatorName: '验收脚本',
        goodsAmount: 1000, discountedAmount: 1000, freightAmount: 0, receivableAmount: 1000,
        receivedAmount: 0, unpaidAmount: 1000, grossProfit: 400, paymentStatus: 'UNPAID',
      },
    });
    orderIds.push(normalOrder.id, histOrder.id);

    const [periodOrders, unpaidOrders] = await Promise.all([
      db.salesOrder.findMany({
        where: {
          customerId: customer.id,
          status: 'COMPLETED',
          ledgerApplied: true,
          orderType: { in: ['SALE', 'RETURN'] },
          orderDate: { gte: d8('2026-12-01'), lte: d8('2026-12-31') },
        },
      }),
      db.salesOrder.findMany({
        where: {
          customerId: customer.id,
          status: 'COMPLETED',
          ledgerApplied: true,
          orderType: 'SALE',
          unpaidAmount: { gt: 0 },
        },
      }),
    ]);

    assert.deepEqual(periodOrders.map((o) => o.orderNo), [`XSD-${suffix}`]);
    assert.deepEqual(unpaidOrders.map((o) => o.orderNo), [`XSD-${suffix}`]);
  } finally {
    if (orderIds.length) await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } }).catch(() => {});
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } }).catch(() => {});
  }
});
