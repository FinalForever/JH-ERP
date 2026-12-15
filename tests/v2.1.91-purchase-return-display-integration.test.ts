import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 27、29 项
 *
 *  1. 采购退货展示字段：按 `GET /api/purchases/returns` 的查询形状在真库上取一张退货单（含 items /
 *     supplier / sourcePurchaseOrder），经 `withReturnDisplayFields` 后 `returnAmount` / `supplierName` /
 *     `sourceOrderNo` / `totalQty` 全部正确（旧字段仍在）。
 *  2. 进货明细脱敏：同一张退货单经 `serializeForRole(..., PURCHASE_SERIALIZATION_OPTIONS)`，
 *     无 `sensitive.purchasePrice` 的员工拿不到明细 `unitPrice` / `amount`，有权限的照常拿到，
 *     单据级 `totalAmount` 始终可见（不能靠 `amount / qty` 反推单价）。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('采购退货展示字段与进货明细脱敏（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { withReturnDisplayFields } = await import('../src/lib/purchase-return-display');
  const { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } = await import('../src/lib/security');
  const { UserRole } = await import('../src/generated/prisma/enums');

  const db = getPrismaForSchema('public');
  const suffix = `v2191p${Date.now().toString(36)}`;
  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);
  const supplierIds: string[] = [];
  const productIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const returnIds: string[] = [];

  try {
    const supplier = await db.supplier.create({ data: { name: `验收退货供应商-${suffix}`, pinyin: '' } });
    supplierIds.push(supplier.id);
    const product = await db.product.create({
      data: { name: `验收退货商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 10, initialStock: 10, costPrice: 5, purchasePrice: 5, initialCost: 5 },
    });
    productIds.push(product.id);
    const purchase = await db.purchaseOrder.create({
      data: {
        orderNo: `JH-${suffix}`, status: 'COMPLETED', orderDate: d8('2026-12-01'),
        supplierId: supplier.id, supplierName: supplier.name, creatorId: `v2191-${suffix}`, creatorName: '验收脚本',
        totalQty: 3, payableAmount: 300, paidAmount: 0, unpaidAmount: 300, paymentStatus: 'UNPAID',
        items: { create: [{ lineNo: 1, productId: product.id, productName: product.name, unit: '件', unitRate: 1, qty: 3, unitPrice: 100, amount: 300 }] },
      },
      include: { items: true },
    });
    purchaseOrderIds.push(purchase.id);

    const purchaseReturn = await db.purchaseReturn.create({
      data: {
        returnNo: `CJTH-${suffix}`, sourcePurchaseOrderId: purchase.id, supplierId: supplier.id,
        orderDate: d8('2026-12-05'), totalAmount: 200, debtOffsetAmount: 200, cashRefundAmount: 0, status: 'COMPLETED',
        operatorId: `v2191-${suffix}`, operatorName: '验收脚本',
        items: {
          create: [{
            sourcePurchaseOrderItemId: purchase.items[0].id, productId: product.id, productName: product.name,
            unit: '件', unitRate: 1, qty: 2, unitPrice: 100, amount: 200,
          }],
        },
      },
    });
    returnIds.push(purchaseReturn.id);

    // 与 GET /api/purchases/returns 相同的查询形状
    const rows = await db.purchaseReturn.findMany({
      where: { id: purchaseReturn.id },
      include: { supplier: { select: { name: true } }, sourcePurchaseOrder: { select: { orderNo: true } }, account: { select: { name: true } }, items: true },
    });
    assert.equal(rows.length, 1);
    const display = withReturnDisplayFields(rows[0]);
    assert.equal(Number(display.returnAmount), 200, '接口层 returnAmount 与 totalAmount 同值');
    assert.equal(display.supplierName, supplier.name);
    assert.equal(display.sourceOrderNo, purchase.orderNo);
    assert.equal(display.totalQty, 2);
    assert.equal(Number(rows[0].totalAmount), 200, '原字段仍在');

    // 脱敏：员工无 sensitive.purchasePrice
    const staffView = serializeForRole(withReturnDisplayFields(rows[0]), UserRole.STAFF, {}, PURCHASE_SERIALIZATION_OPTIONS) as unknown as {
      items: Array<Record<string, unknown>>;
      totalAmount: number;
      returnAmount: number;
    };
    assert.equal('unitPrice' in staffView.items[0], false, '明细单价不下发');
    assert.equal('amount' in staffView.items[0], false, '明细金额不下发（否则 amount / qty 反推单价）');
    assert.equal(Number(staffView.totalAmount), 200, '单据级合计可见');

    const adminView = serializeForRole(withReturnDisplayFields(rows[0]), UserRole.STAFF, { 'sensitive.purchasePrice': true }, PURCHASE_SERIALIZATION_OPTIONS) as unknown as {
      items: Array<Record<string, unknown>>;
    };
    assert.equal(adminView.items[0].unitPrice, 100);
    assert.equal(adminView.items[0].amount, 200);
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

    assert.deepEqual(
      { purchaseReturns: await db.purchaseReturn.count(), purchaseOrders: await db.purchaseOrder.count(), products: await db.product.count(), suppliers: await db.supplier.count() },
      { purchaseReturns: 0, purchaseOrders: 0, products: 0, suppliers: 0 },
      '验收数据必须清理干净',
    );
  }
});
