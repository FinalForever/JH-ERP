import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.90 真库集成（PGlite / PostgreSQL 17.5 WASM，全新库 + `prisma db push`）
 *
 * 跑的是生产代码：
 *   · `src/lib/analytics-summary.ts`：`loadSalesTotals` / `loadTopProductSales` / `loadTopCustomerSales` /
 *     `loadDashboardSalesSummary`（`GET /api/analytics` 与 `GET /api/dashboard` 调的就是它们）；
 *   · `src/lib/business-date.ts`：UTC+8 业务日期；
 *   · `src/lib/party-document-guards.ts`：`voidPartyBlockReason`，按 4 条作废路由的锁序在真库上复现；
 *   · `src/lib/product-item-snapshots.ts`：商品改档级联。
 *
 * 覆盖场景：
 *   1. 分析榜单：18 个商品 / 18 个客户、含退货。毛销售第 16 名之后的商品（净额 900）必须进前 15；
 *      毛销售第 1 名但发生大额退货（净额 50）必须被挤出；净额为负（退货多于销售）的必须如实为负。
 *      反面对照：旧写法（销售聚合提前 `take: 15` 再扣退货）在同一批数据上确实漏掉第 16 名、留下净额 50 的商品。
 *   2. 仪表盘：今日开单 ¥10,000 + 退货 ¥10,000 → 净销售 / 净毛利归零；旧写法仍然显示 ¥10,000 / ¥4,000。
 *   3. 业务日期：北京时间 00:30 的单据（UTC 前一天 16:30）格式化回读为当天，旧 `toISOString().slice` 给前一天。
 *   4. 作废闸门：客户/供应商已软删除且作废会改动余额时拒绝；启用中或余额不变（已结清）照常放行。
 *   5. 商品改档级联：多规格明细的专属规格名与盘点规格后缀不被覆盖；旧写法确实会覆盖（反面对照）。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('v2.1.90 分析榜单净额、仪表盘净额、UTC+8 日期、作废闸门与商品级联（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { loadDashboardSalesSummary, loadTopCustomerSales, loadTopProductSales, loadSalesTotals } = await import('../src/lib/analytics-summary');
  const { formatBusinessDate } = await import('../src/lib/business-date');
  const { voidPartyBlockReason } = await import('../src/lib/party-document-guards');
  const { syncProductItemSnapshots } = await import('../src/lib/product-item-snapshots');
  const { lockCustomers, lockSuppliers } = await import('../src/lib/row-locks');
  const { round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2190${Date.now().toString(36)}`;
  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);

  const productIds: string[] = [];
  const customerIds: string[] = [];
  const supplierIds: string[] = [];
  const salesOrderIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const purchaseReturnIds: string[] = [];
  const fundFlowIds: string[] = [];
  const fundAccountIds: string[] = [];
  const stocktakeOrderIds: string[] = [];

  const createSale = async (input: {
    orderNo: string; customerId: string; customerName: string; orderType?: 'SALE' | 'RETURN'; date: Date;
    amount: number; qty: number; received?: number; productId: string; productName: string; unitPrice?: number;
  }) => {
    const received = input.received ?? 0;
    const order = await db.salesOrder.create({
      data: {
        orderNo: `${input.orderNo}-${suffix}`,
        orderType: input.orderType ?? 'SALE',
        status: 'COMPLETED',
        orderDate: input.date,
        customerId: input.customerId,
        customerName: input.customerName,
        creatorId: `v2190-${suffix}`,
        creatorName: '验收脚本',
        totalQty: input.qty,
        goodsAmount: input.amount,
        discountedAmount: input.amount,
        receivableAmount: input.amount,
        receivedAmount: received,
        unpaidAmount: round2(input.amount - received),
        paymentStatus: received >= input.amount ? 'PAID' : received > 0 ? 'PARTIAL' : 'UNPAID',
        costAmount: round2(input.amount * 0.6),
        grossProfit: round2(input.amount * 0.4),
        items: {
          create: [{
            lineNo: 1,
            productId: input.productId,
            productName: input.productName,
            unit: '件',
            unitRate: 1,
            qty: input.qty,
            unitPrice: input.unitPrice ?? round2(input.amount / Math.max(input.qty, 1)),
            amount: input.amount,
            costAmount: round2(input.amount * 0.6),
            grossProfit: round2(input.amount * 0.4),
          }],
        },
      },
    });
    salesOrderIds.push(order.id);
    return order;
  };

  try {
    // ================================================================ 0. 造数：18 商品 / 18 客户
    const periodFrom = new Date('2026-11-01T00:00:00+08:00');
    const periodTo = new Date('2026-11-30T23:59:59+08:00');

    const products: Array<{ id: string; name: string }> = [];
    const customers: Array<{ id: string; name: string }> = [];
    for (let i = 1; i <= 18; i += 1) {
      const product = await db.product.create({
        data: { name: `验收榜商品${i}-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 0, initialStock: 0, costPrice: 0, purchasePrice: 0, initialCost: 0 },
      });
      productIds.push(product.id);
      products.push({ id: product.id, name: product.name });
      const customer = await db.customer.create({ data: { name: `验收榜客户${i}-${suffix}`, pinyin: '', debtBalance: 0 } });
      customerIds.push(customer.id);
      customers.push({ id: customer.id, name: customer.name });
    }

    // 毛销售 / 退货设计（金额为明细金额）：
    //   p1..p14  销售 ¥1,000、无退货         → 净 ¥1,000
    //   p15      销售 ¥1,000、退货 ¥950      → 净 ¥50（毛销售并列前 15）
    //   p16      销售 ¥900、无退货           → 净 ¥900（毛销售第 16 名，净额反超 p15）
    //   p17      销售 ¥100,000、退货 ¥99,950 → 净 ¥50（毛销售第 1 名，净额被挤出前 15）
    //   p18      销售 ¥200、退货 ¥500        → 净 −¥300（退货多于销售，必须如实为负）
    const plan: Array<{ sale: number; return: number }> = [
      ...Array.from({ length: 14 }, () => ({ sale: 1000, return: 0 })),
      { sale: 1000, return: 950 },
      { sale: 900, return: 0 },
      { sale: 100000, return: 99950 },
      { sale: 200, return: 500 },
    ];
    for (let i = 0; i < 18; i += 1) {
      const product = products[i];
      const customer = customers[i];
      const { sale, return: returned } = plan[i];
      await createSale({
        orderNo: `XSD-A${i + 1}`, customerId: customer.id, customerName: customer.name,
        date: d8(`2026-11-${String(3 + (i % 20)).padStart(2, '0')}`),
        amount: sale, qty: Math.round(sale / 100), productId: product.id, productName: product.name, unitPrice: 100,
      });
      if (returned > 0) {
        await createSale({
          orderNo: `XST-A${i + 1}`, customerId: customer.id, customerName: customer.name, orderType: 'RETURN',
          date: d8(`2026-11-${String(5 + (i % 20)).padStart(2, '0')}`),
          amount: returned, qty: Math.round(returned / 100), received: returned, productId: product.id, productName: product.name, unitPrice: 100,
        });
      }
    }

    // ================================================================ 1. 商品榜：净额排序 + 前 15
    const rankedProducts = await loadTopProductSales(db, { startDate: periodFrom, endDate: periodTo, limit: 100 });
    const productRankById = new Map(rankedProducts.map((row) => [row.productId, row]));
    assert.equal(productRankById.get(products[15].id)!.amount, 900, '第 16 名净额 900');
    assert.equal(productRankById.get(products[14].id)!.amount, 50, '前 15 名发生大额退货后净额 50');
    assert.equal(productRankById.get(products[16].id)!.amount, 50, '毛销售第 1 名扣掉退货后净额只有 50');
    assert.equal(productRankById.get(products[17].id)!.amount, -300, '退货多于销售必须如实为负数（旧代码整条丢掉）');

    const topProducts = await loadTopProductSales(db, { startDate: periodFrom, endDate: periodTo, limit: 15 });
    const topProductIds = topProducts.map((row) => row.productId);
    assert.equal(topProducts.length, 15);
    assert.ok(topProductIds.includes(products[15].id), '第 16 名净额 900 必须进榜（旧代码被提前 take 截掉）');
    assert.ok(!topProductIds.includes(products[14].id), '净额 50 被挤出前 15');
    assert.ok(!topProductIds.includes(products[16].id), '净额 50 被挤出前 15（毛销售第 1 名也一样）');
    assert.equal(topProducts[14].productId, products[15].id, '第 15 名是净额 900 的商品');
    assert.deepEqual(
      topProducts.slice(0, 14).map((row) => row.amount),
      Array(14).fill(1000),
      '前 14 名都是净额 1000（按净额降序）',
    );

    // 反面对照：旧写法（销售明细聚合提前 take: 15，再扣退货）在同一批真实数据上
    const legacySalesRows = await db.salesOrderItem.groupBy({
      by: ['productId'],
      where: { order: { orderType: 'SALE', status: 'COMPLETED', orderDate: { gte: periodFrom, lte: periodTo } } },
      _sum: { amount: true },
      orderBy: { _sum: { amount: 'desc' } },
      take: 15,
    });
    const legacyReturnRows = await db.salesOrderItem.groupBy({
      by: ['productId'],
      where: { order: { orderType: 'RETURN', status: 'COMPLETED', orderDate: { gte: periodFrom, lte: periodTo } } },
      _sum: { amount: true },
    });
    const legacyReturnById = new Map(legacyReturnRows.map((row) => [row.productId, Number(row._sum.amount ?? 0)]));
    const legacyRanked = legacySalesRows
      .map((row) => ({ productId: row.productId, amount: round2(Number(row._sum.amount ?? 0) - (legacyReturnById.get(row.productId) ?? 0)) }))
      .sort((left, right) => right.amount - left.amount);
    const legacyIds = legacyRanked.map((row) => row.productId);
    assert.ok(legacyIds.includes(products[16].id), '旧写法保留毛销售第 1 名');
    assert.ok(!legacyIds.includes(products[15].id), '旧写法把净额 900 的第 16 名整条丢掉');
    assert.equal(legacyRanked.find((row) => row.productId === products[16].id)!.amount, 50);
    assert.ok(!legacyIds.includes(products[17].id), '旧写法永远看不到净额为负的商品');

    // ================================================================ 2. 客户榜：同一批数据
    const rankedCustomers = await loadTopCustomerSales(db, { startDate: periodFrom, endDate: periodTo, limit: 100 });
    const customerRankById = new Map(rankedCustomers.map((row) => [row.customerId, row]));
    assert.equal(customerRankById.get(customers[15].id)!.salesAmount, 900);
    assert.equal(customerRankById.get(customers[16].id)!.salesAmount, 50);
    assert.equal(customerRankById.get(customers[17].id)!.salesAmount, -300);
    const topCustomers = await loadTopCustomerSales(db, { startDate: periodFrom, endDate: periodTo, limit: 15 });
    const topCustomerIds = topCustomers.map((row) => row.customerId);
    assert.equal(topCustomers.length, 15);
    assert.ok(topCustomerIds.includes(customers[15].id), '客户榜同样不能被毛销售前 15 截断');
    assert.ok(!topCustomerIds.includes(customers[16].id));
    assert.equal(topCustomers[14].customerId, customers[15].id);
    assert.equal(customerRankById.get(customers[15].id)!.orderCount, 1);
    assert.equal(customerRankById.get(customers[17].id)!.orderCount, 2, '退货单也算一笔（销售 1 + 退货 1）');

    // ================================================================ 3. 仪表盘：今日/本月净额
    const now = new Date('2026-12-15T19:24:21+08:00');
    await createSale({
      orderNo: 'XSD-TODAY', customerId: customers[0].id, customerName: customers[0].name,
      date: new Date('2026-12-15T12:00:00+08:00'),
      amount: 10000, qty: 100, received: 5000, productId: products[0].id, productName: products[0].name,
    });
    await createSale({
      orderNo: 'XST-TODAY', customerId: customers[0].id, customerName: customers[0].name, orderType: 'RETURN',
      date: new Date('2026-12-15T15:00:00+08:00'),
      amount: 10000, qty: 100, received: 10000, productId: products[0].id, productName: products[0].name,
    });
    await createSale({
      orderNo: 'XSD-YESTERDAY', customerId: customers[1].id, customerName: customers[1].name,
      date: new Date('2026-12-14T12:00:00+08:00'),
      amount: 3000, qty: 30, productId: products[1].id, productName: products[1].name,
    });

    const summary = await loadDashboardSalesSummary(db, now);
    assert.equal(summary.today.salesAmount, 0, '今日开单 10,000 + 退货 10,000 → 净销售 0');
    assert.equal(summary.today.grossProfit, 0, '净毛利同样归零');
    assert.equal(summary.today.receivedAmount, -5000, '净实收 = 收 5,000 − 退 10,000');
    assert.equal(summary.today.unpaidAmount, 5000);
    assert.equal(summary.today.totalQty, 0);
    assert.equal(summary.today.saleOrderCount, 1);
    assert.equal(summary.today.returnOrderCount, 1);
    assert.equal(summary.today.orderCount, 2, '单据笔数 = 销售 1 + 退货 1');
    assert.equal(summary.month.salesAmount, 3000, '本月还包含昨天的 3,000');
    assert.equal(summary.month.saleOrderCount, 2);
    assert.equal(summary.month.returnOrderCount, 1);

    const totals = await loadSalesTotals(db, { startDate: new Date('2026-12-15T00:00:00+08:00'), endDate: now });
    assert.equal(totals.salesAmount, summary.today.salesAmount);

    // 反面对照：旧写法只聚合 SALE 单
    const legacyToday = await db.salesOrder.aggregate({
      where: { orderType: 'SALE', status: 'COMPLETED', orderDate: { gte: new Date('2026-12-15T00:00:00+08:00'), lte: now } },
      _sum: { receivableAmount: true, grossProfit: true },
    });
    assert.equal(Number(legacyToday._sum.receivableAmount), 10000, '旧写法今天仍显示 10,000');
    assert.equal(Number(legacyToday._sum.grossProfit), 4000, '旧写法今天毛利仍显示 4,000');

    // ================================================================ 4. UTC+8 业务日期
    const midnightSale = await createSale({
      orderNo: 'XSD-MIDNIGHT', customerId: customers[2].id, customerName: customers[2].name,
      date: new Date('2026-12-15T00:30:00+08:00'),
      amount: 500, qty: 5, productId: products[2].id, productName: products[2].name,
    });
    const reread = await db.salesOrder.findUniqueOrThrow({ where: { id: midnightSale.id }, select: { orderDate: true } });
    assert.equal(reread.orderDate.toISOString(), '2026-12-14T16:30:00.000Z', '北京时间 00:30 落库是 UTC 前一天 16:30');
    assert.equal(formatBusinessDate(reread.orderDate), '2026-12-15', '业务日期必须是当天');
    assert.equal(reread.orderDate.toISOString().slice(0, 10), '2026-12-14', '旧写法确实会导出成前一天');

    // ================================================================ 5. 作废闸门（真库，按路由锁序）
    const deletedCustomer = await db.customer.create({ data: { name: `验收已删客户-${suffix}`, pinyin: '', debtBalance: 120, isActive: false } });
    customerIds.push(deletedCustomer.id);
    const activeCustomer = await db.customer.create({ data: { name: `验收在用客户-${suffix}`, pinyin: '', debtBalance: 120 } });
    customerIds.push(activeCustomer.id);
    const settledCustomer = await db.customer.create({ data: { name: `验收已结清客户-${suffix}`, pinyin: '', debtBalance: 0, isActive: false } });
    customerIds.push(settledCustomer.id);

    const voidSaleByRouteOrder = (orderId: string) =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`;
        const order = await tx.salesOrder.findUnique({ where: { id: orderId }, select: { id: true, customerId: true, orderType: true, unpaidAmount: true } });
        if (!order) throw new Error('单据不存在');
        await lockCustomers(tx, [order.customerId]);
        const voidDebtDelta = order.orderType === 'RETURN' ? round2(Number(order.unpaidAmount)) : -round2(Number(order.unpaidAmount));
        const lockedCustomer = await tx.customer.findUnique({ where: { id: order.customerId }, select: { isActive: true } });
        const block = voidPartyBlockReason('customer', lockedCustomer, voidDebtDelta);
        if (block) throw new Error(block);
        if (voidDebtDelta !== 0) {
          await tx.customer.update({ where: { id: order.customerId }, data: { debtBalance: { increment: voidDebtDelta } } });
        }
        return tx.salesOrder.update({ where: { id: order.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
      });

    const deletedCustomerOrder = await createSale({
      orderNo: 'XSD-VOID-DEL', customerId: deletedCustomer.id, customerName: deletedCustomer.name,
      date: d8('2026-12-10'), amount: 120, qty: 1, productId: products[3].id, productName: products[3].name,
    });
    await assert.rejects(
      voidSaleByRouteOrder(deletedCustomerOrder.id),
      /客户已删除，请先恢复客户档案后再作废相关单据/,
      '客户已软删除：作废会把欠款写回看不见的档案，必须拒绝',
    );
    assert.equal(Number((await db.customer.findUniqueOrThrow({ where: { id: deletedCustomer.id } })).debtBalance), 120, '欠款没有被写回');
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: deletedCustomerOrder.id } })).status, 'COMPLETED', '单据没有作废');

    const activeCustomerOrder = await createSale({
      orderNo: 'XSD-VOID-ACTIVE', customerId: activeCustomer.id, customerName: activeCustomer.name,
      date: d8('2026-12-10'), amount: 120, qty: 1, productId: products[3].id, productName: products[3].name,
    });
    await voidSaleByRouteOrder(activeCustomerOrder.id);
    assert.equal(Number((await db.customer.findUniqueOrThrow({ where: { id: activeCustomer.id } })).debtBalance), 0, '启用中的客户照常作废并回滚欠款');
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: activeCustomerOrder.id } })).status, 'VOIDED');

    const settledOrder = await createSale({
      orderNo: 'XSD-VOID-SETTLED', customerId: settledCustomer.id, customerName: settledCustomer.name,
      date: d8('2026-12-10'), amount: 500, qty: 5, received: 500, productId: products[3].id, productName: products[3].name,
    });
    await voidSaleByRouteOrder(settledOrder.id);
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: settledOrder.id } })).status, 'VOIDED', '不改往来余额的单据照常可作废（闸门不误拦）');

    // 采购单作废
    const deletedSupplier = await db.supplier.create({ data: { name: `验收已删供应商-${suffix}`, pinyin: '', payableBalance: 60, isActive: false } });
    supplierIds.push(deletedSupplier.id);
    const purchase = await db.purchaseOrder.create({
      data: {
        orderNo: `JHD-VOID-${suffix}`, status: 'COMPLETED', orderDate: d8('2026-12-09'),
        supplierId: deletedSupplier.id, supplierName: deletedSupplier.name,
        creatorId: `v2190-${suffix}`, creatorName: '验收脚本',
        totalQty: 1, payableAmount: 60, paidAmount: 0, unpaidAmount: 60, paymentStatus: 'UNPAID',
        items: { create: [{ lineNo: 1, productId: products[4].id, productName: products[4].name, unit: '件', unitRate: 1, qty: 1, unitPrice: 60, amount: 60 }] },
      },
    });
    purchaseOrderIds.push(purchase.id);
    await assert.rejects(
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${purchase.id} FOR UPDATE`;
        const existing = await tx.purchaseOrder.findUniqueOrThrow({ where: { id: purchase.id }, select: { supplierId: true, unpaidAmount: true } });
        await lockSuppliers(tx, [existing.supplierId]);
        const lockedSupplier = await tx.supplier.findUnique({ where: { id: existing.supplierId }, select: { isActive: true } });
        const block = voidPartyBlockReason('supplier', lockedSupplier, -round2(Number(existing.unpaidAmount)));
        if (block) throw new Error(block);
        await tx.supplier.update({ where: { id: existing.supplierId }, data: { payableBalance: { decrement: round2(Number(existing.unpaidAmount)) } } });
        return tx.purchaseOrder.update({ where: { id: purchase.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
      }),
      /供应商已删除，请先恢复供应商档案后再作废相关单据/,
    );
    assert.equal(Number((await db.supplier.findUniqueOrThrow({ where: { id: deletedSupplier.id } })).payableBalance), 60, '供应商应付没有变动');
    assert.equal((await db.purchaseOrder.findUniqueOrThrow({ where: { id: purchase.id } })).status, 'COMPLETED');

    // 采购退货作废
    const returnOrder = await db.purchaseReturn.create({
      data: {
        returnNo: `CJTH-${suffix}`, sourcePurchaseOrderId: purchase.id, supplierId: deletedSupplier.id,
        orderDate: d8('2026-12-11'), totalAmount: 300, debtOffsetAmount: 300, cashRefundAmount: 0, status: 'COMPLETED',
        operatorId: `v2190-${suffix}`, operatorName: '验收脚本',
        items: {
          create: [{
            sourcePurchaseOrderItemId: (await db.purchaseOrderItem.findFirstOrThrow({ where: { orderId: purchase.id }, select: { id: true } })).id,
            productId: products[4].id, productName: products[4].name, unit: '件', unitRate: 1, qty: 1, unitPrice: 300, amount: 300,
          }],
        },
      },
    });
    purchaseReturnIds.push(returnOrder.id);
    await assert.rejects(
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${purchase.id} FOR UPDATE`;
        const suppliers = await tx.$queryRaw<Array<{ id: string; is_active: boolean }>>`
          SELECT id, is_active FROM suppliers WHERE id = ${deletedSupplier.id} FOR UPDATE
        `;
        if (!suppliers.length) throw new Error('供应商不存在');
        await tx.$queryRaw`SELECT id FROM purchase_returns WHERE id = ${returnOrder.id} FOR UPDATE`;
        const order = await tx.purchaseReturn.findUniqueOrThrow({ where: { id: returnOrder.id }, select: { debtOffsetAmount: true } });
        const block = voidPartyBlockReason('supplier', { isActive: suppliers[0].is_active }, round2(Number(order.debtOffsetAmount)));
        if (block) throw new Error(block);
        await tx.supplier.update({ where: { id: deletedSupplier.id }, data: { payableBalance: { increment: round2(Number(order.debtOffsetAmount)) } } });
        return tx.purchaseReturn.update({ where: { id: returnOrder.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
      }),
      /供应商已删除，请先恢复供应商档案后再作废相关单据/,
      '采购退货作废同样不能把冲抵额写回已删除供应商',
    );
    assert.equal(Number((await db.supplier.findUniqueOrThrow({ where: { id: deletedSupplier.id } })).payableBalance), 60);

    // 资金单据作废（收款单）
    const account = await db.fundAccount.create({ data: { name: `验收现金-${suffix}`, type: 'CASH', balance: 500, isActive: true } });
    fundAccountIds.push(account.id);
    const receipt = await db.fundFlow.create({
      data: {
        flowNo: `SKD-${suffix}`, flowType: 'CUSTOMER_RECEIPT', status: 'COMPLETED', direction: 'IN', accountId: account.id,
        amount: 500, discountAmount: 0, prepayDeduct: 0, customerId: deletedCustomer.id, bizDate: d8('2026-12-12'), operatorName: '验收脚本',
      },
    });
    fundFlowIds.push(receipt.id);
    await assert.rejects(
      db.$transaction(async (tx) => {
        await lockCustomers(tx, [deletedCustomer.id]);
        const lockedCustomer = await tx.customer.findUnique({ where: { id: deletedCustomer.id }, select: { isActive: true } });
        const settled = round2(Number(receipt.amount) + Number(receipt.discountAmount) + Number(receipt.prepayDeduct));
        const block = voidPartyBlockReason('customer', lockedCustomer, settled);
        if (block) throw new Error(block);
        await tx.customer.update({ where: { id: deletedCustomer.id }, data: { debtBalance: { increment: settled } } });
        return tx.fundFlow.update({ where: { id: receipt.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
      }),
      /客户已删除，请先恢复客户档案后再作废相关单据/,
    );
    assert.equal((await db.fundFlow.findUniqueOrThrow({ where: { id: receipt.id } })).status, 'COMPLETED');
    assert.equal(Number((await db.customer.findUniqueOrThrow({ where: { id: deletedCustomer.id } })).debtBalance), 120);

    // ================================================================ 6. 商品改档级联
    const multi = await db.product.create({
      data: {
        name: `验收多规格旧名-${suffix}`, pinyin: '', hasMultiSpec: true, specLabel: '颜色', spec: '红 / 蓝',
        primaryUnit: '件', stockQty: 3, initialStock: 3, costPrice: 10, purchasePrice: 10, initialCost: 10,
        variants: { create: [
          { specName: '红', skuCode: null, stockQty: 2, initialStock: 2, sortOrder: 0 },
          { specName: '蓝', skuCode: null, stockQty: 1, initialStock: 1, sortOrder: 1 },
        ] },
      },
      include: { variants: true },
    });
    productIds.push(multi.id);
    const redVariant = multi.variants.find((variant) => variant.specName === '红')!;
    const blueVariant = multi.variants.find((variant) => variant.specName === '蓝')!;

    const cascadeSale = await db.salesOrder.create({
      data: {
        orderNo: `XSD-CASCADE-${suffix}`, orderType: 'SALE', status: 'COMPLETED', orderDate: d8('2026-12-01'),
        customerId: customers[3].id, customerName: customers[3].name, creatorId: `v2190-${suffix}`, creatorName: '验收脚本',
        totalQty: 2, goodsAmount: 100, discountedAmount: 100, receivableAmount: 100, receivedAmount: 0, unpaidAmount: 100, paymentStatus: 'UNPAID',
        items: { create: [
          { lineNo: 1, productId: multi.id, variantId: redVariant.id, productName: multi.name, spec: '专属红', unit: '件', unitRate: 1, qty: 1, unitPrice: 50, amount: 50 },
          { lineNo: 2, productId: multi.id, variantId: null, productName: multi.name, spec: '旧规格', unit: '件', unitRate: 1, qty: 1, unitPrice: 50, amount: 50 },
        ] },
      },
      include: { items: true },
    });
    salesOrderIds.push(cascadeSale.id);

    const cascadePurchase = await db.purchaseOrder.create({
      data: {
        orderNo: `JHD-CASCADE-${suffix}`, status: 'COMPLETED', orderDate: d8('2026-12-01'),
        supplierId: deletedSupplier.id, supplierName: deletedSupplier.name, creatorId: `v2190-${suffix}`, creatorName: '验收脚本',
        totalQty: 2, payableAmount: 100, paidAmount: 100, unpaidAmount: 0, paymentStatus: 'PAID',
        items: { create: [
          { lineNo: 1, productId: multi.id, variantId: redVariant.id, productName: multi.name, spec: '专属红', unit: '件', unitRate: 1, qty: 1, unitPrice: 50, amount: 50 },
          { lineNo: 2, productId: multi.id, variantId: null, productName: multi.name, spec: '旧规格', unit: '件', unitRate: 1, qty: 1, unitPrice: 50, amount: 50 },
        ] },
      },
      include: { items: true },
    });
    purchaseOrderIds.push(cascadePurchase.id);

    const stocktake = await db.stocktakeOrder.create({
      data: {
        orderNo: `PDD-${suffix}`, orderDate: d8('2026-12-02'), operatorId: `v2190-${suffix}`, operatorName: '验收脚本',
        items: { create: [
          { productId: multi.id, variantId: null, productName: multi.name, bookQty: 1, actualQty: 1, diffQty: 0 },
          { productId: multi.id, variantId: redVariant.id, productName: `${multi.name} - 红`, bookQty: 1, actualQty: 1, diffQty: 0 },
          { productId: multi.id, variantId: blueVariant.id, productName: `${multi.name} - 蓝`, bookQty: 1, actualQty: 1, diffQty: 0 },
        ] },
      },
    });
    stocktakeOrderIds.push(stocktake.id);

    // 反面对照：旧写法（规格塞进按 productId 全量更新；盘点名一律改商品名）确实会覆盖多规格快照
    await db.salesOrderItem.updateMany({ where: { productId: multi.id }, data: { spec: '500g' } });
    await db.purchaseOrderItem.updateMany({ where: { productId: multi.id }, data: { spec: '500g' } });
    await db.stocktakeItem.updateMany({ where: { productId: multi.id }, data: { productName: `验收多规格新名-${suffix}` } });
    assert.equal((await db.salesOrderItem.findFirstOrThrow({ where: { productId: multi.id, variantId: redVariant.id } })).spec, '500g', '旧写法把多规格销售明细的专属规格覆盖掉');
    assert.equal((await db.stocktakeItem.findFirstOrThrow({ where: { productId: multi.id, variantId: blueVariant.id } })).productName, `验收多规格新名-${suffix}`, '旧写法把盘点规格后缀抹掉');

    // 还原旧值，再跑生产 helper
    await db.salesOrderItem.updateMany({ where: { productId: multi.id }, data: { productName: multi.name } });
    await db.purchaseOrderItem.updateMany({ where: { productId: multi.id }, data: { productName: multi.name } });
    await db.salesOrderItem.update({ where: { id: cascadeSale.items.find((item) => item.variantId)!.id }, data: { spec: '专属红' } });
    await db.salesOrderItem.update({ where: { id: cascadeSale.items.find((item) => !item.variantId)!.id }, data: { spec: '旧规格' } });
    await db.purchaseOrderItem.update({ where: { id: cascadePurchase.items.find((item) => item.variantId)!.id }, data: { spec: '专属红' } });
    await db.purchaseOrderItem.update({ where: { id: cascadePurchase.items.find((item) => !item.variantId)!.id }, data: { spec: '旧规格' } });
    await db.stocktakeItem.updateMany({ where: { productId: multi.id, variantId: null }, data: { productName: multi.name } });
    await db.stocktakeItem.updateMany({ where: { productId: multi.id, variantId: redVariant.id }, data: { productName: `${multi.name} - 红` } });
    await db.stocktakeItem.updateMany({ where: { productId: multi.id, variantId: blueVariant.id }, data: { productName: `${multi.name} - 蓝` } });

    const newName = `验收多规格新名-${suffix}`;
    await db.$transaction(async (tx) => {
      await syncProductItemSnapshots(tx, {
        productId: multi.id,
        rename: { from: multi.name, to: newName },
        specChange: { from: '旧规格', to: '500g' },
        variantSpecNames: [{ id: redVariant.id, specName: '红' }, { id: blueVariant.id, specName: '蓝' }],
      });
    });

    const saleItems = await db.salesOrderItem.findMany({ where: { productId: multi.id } });
    assert.equal(saleItems.every((item) => item.productName === newName), true, '销售明细商品名同步');
    assert.equal(saleItems.find((item) => item.variantId === redVariant.id)!.spec, '专属红', '多规格销售明细的专属规格不被覆盖');
    assert.equal(saleItems.find((item) => !item.variantId)!.spec, '500g', '无规格明细同步新规格');

    const purchaseItems = await db.purchaseOrderItem.findMany({ where: { productId: multi.id } });
    assert.equal(purchaseItems.every((item) => item.productName === newName), true);
    assert.equal(purchaseItems.find((item) => item.variantId === redVariant.id)!.spec, '专属红', '多规格采购明细的专属规格不被覆盖（旧代码会覆盖）');
    assert.equal(purchaseItems.find((item) => !item.variantId)!.spec, '500g');

    const stocktakeItems = await db.stocktakeItem.findMany({ where: { productId: multi.id } });
    assert.equal(stocktakeItems.find((item) => !item.variantId)!.productName, newName, '盘点无规格行只写新商品名');
    assert.equal(stocktakeItems.find((item) => item.variantId === redVariant.id)!.productName, `${newName} - 红`, '多规格盘点行保留规格后缀');
    assert.equal(stocktakeItems.find((item) => item.variantId === blueVariant.id)!.productName, `${newName} - 蓝`);
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    const safe = async (label: string, run: () => Promise<unknown>) => {
      try {
        await run();
      } catch (err) {
        console.error(`cleanup step failed: ${label}`, err);
      }
    };
    await safe('inventoryLog', () => db.inventoryLog.deleteMany({ where: { productId: { in: productIds } } }));
    await safe('stocktakeItem', () => (stocktakeOrderIds.length ? db.stocktakeItem.deleteMany({ where: { orderId: { in: stocktakeOrderIds } } }) : Promise.resolve()));
    await safe('stocktakeOrder', () => (stocktakeOrderIds.length ? db.stocktakeOrder.deleteMany({ where: { id: { in: stocktakeOrderIds } } }) : Promise.resolve()));
    await safe('paymentAllocation', () => db.paymentAllocation.deleteMany({ where: { fundFlowId: { in: fundFlowIds } } }));
    await safe('paymentAllocation.sales', () => db.paymentAllocation.deleteMany({ where: { salesOrderId: { in: salesOrderIds } } }));
    await safe('fundFlow', () => db.fundFlow.deleteMany({ where: { id: { in: fundFlowIds } } }));
    await safe('fundFlow.purchaseReturn', () => db.fundFlow.deleteMany({ where: { purchaseReturnId: { in: purchaseReturnIds } } }));
    await safe('purchaseReturnAllocation', () => (purchaseReturnIds.length ? db.purchaseReturnDebtAllocation.deleteMany({ where: { returnId: { in: purchaseReturnIds } } }) : Promise.resolve()));
    await safe('purchaseReturnItem', () => (purchaseReturnIds.length ? db.purchaseReturnItem.deleteMany({ where: { returnId: { in: purchaseReturnIds } } }) : Promise.resolve()));
    await safe('purchaseReturn', () => (purchaseReturnIds.length ? db.purchaseReturn.deleteMany({ where: { id: { in: purchaseReturnIds } } }) : Promise.resolve()));
    await safe('salesOrderItem', () => db.salesOrderItem.deleteMany({ where: { orderId: { in: salesOrderIds } } }));
    await safe('salesOrder', () => db.salesOrder.deleteMany({ where: { id: { in: salesOrderIds } } }));
    await safe('purchaseOrderItem', () => db.purchaseOrderItem.deleteMany({ where: { orderId: { in: purchaseOrderIds } } }));
    await safe('purchaseOrder', () => db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } }));
    await safe('productVariant', () => db.productVariant.deleteMany({ where: { productId: { in: productIds } } }));
    await safe('product', () => db.product.deleteMany({ where: { id: { in: productIds } } }));
    await safe('customerOpeningDebt', () => db.customerOpeningDebt.deleteMany({ where: { customerId: { in: customerIds } } }));
    await safe('customer', () => db.customer.deleteMany({ where: { id: { in: customerIds } } }));
    await safe('supplier', () => db.supplier.deleteMany({ where: { id: { in: supplierIds } } }));
    await safe('fundAccount', () => db.fundAccount.deleteMany({ where: { id: { in: fundAccountIds } } }));

    const leftovers = {
      products: await db.product.count(),
      variants: await db.productVariant.count(),
      customers: await db.customer.count(),
      suppliers: await db.supplier.count(),
      salesOrders: await db.salesOrder.count(),
      salesOrderItems: await db.salesOrderItem.count(),
      purchaseOrders: await db.purchaseOrder.count(),
      purchaseOrderItems: await db.purchaseOrderItem.count(),
      purchaseReturns: await db.purchaseReturn.count(),
      fundFlows: await db.fundFlow.count(),
      fundAccounts: await db.fundAccount.count(),
      stocktakeOrders: await db.stocktakeOrder.count(),
      stocktakeItems: await db.stocktakeItem.count(),
      inventoryLogs: await db.inventoryLog.count(),
    };
    assert.deepEqual(
      leftovers,
      {
        products: 0, variants: 0, customers: 0, suppliers: 0, salesOrders: 0, salesOrderItems: 0,
        purchaseOrders: 0, purchaseOrderItems: 0, purchaseReturns: 0, fundFlows: 0, fundAccounts: 0,
        stocktakeOrders: 0, stocktakeItems: 0, inventoryLogs: 0,
      },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});

test('v2.1.90 采购退货/期初欠款字段级加密与退货闸门（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const db = getPrismaForSchema('public');
  const suffix = `v2190enc${Date.now().toString(36)}`;
  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);
  const supplierIds: string[] = [];
  const productIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const purchaseReturnIds: string[] = [];
  const openingDebtIds: string[] = [];
  const customerIds: string[] = [];

  try {
    const supplier = await db.supplier.create({ data: { name: `验收加密供应商-${suffix}`, pinyin: '', payableBalance: 500 } });
    supplierIds.push(supplier.id);
    const product = await db.product.create({
      data: { name: `验收加密商品-${suffix}`, pinyin: '', spec: '500g', primaryUnit: '件', stockQty: 5, initialStock: 5, costPrice: 10, purchasePrice: 10, initialCost: 10 },
    });
    productIds.push(product.id);
    const purchase = await db.purchaseOrder.create({
      data: {
        orderNo: `JHD-ENC-${suffix}`, status: 'COMPLETED', orderDate: d8('2026-12-01'),
        supplierId: supplier.id, supplierName: supplier.name,
        creatorId: `v2190-${suffix}`, creatorName: '验收脚本',
        totalQty: 2, payableAmount: 200, paidAmount: 0, unpaidAmount: 200, paymentStatus: 'UNPAID',
        items: { create: [{ lineNo: 1, productId: product.id, productName: product.name, spec: '500g', unit: '件', unitRate: 1, qty: 2, unitPrice: 100, amount: 200 }] },
      },
      include: { items: true },
    });
    purchaseOrderIds.push(purchase.id);

    const returnOrder = await db.purchaseReturn.create({
      data: {
        returnNo: `CJTH-ENC-${suffix}`, sourcePurchaseOrderId: purchase.id, supplierId: supplier.id,
        orderDate: d8('2026-12-05'), totalAmount: 100, debtOffsetAmount: 100, cashRefundAmount: 0, status: 'COMPLETED',
        remark: '内部备注：包装破损',
        operatorId: `v2190-${suffix}`, operatorName: '张三',
        ipAddress: '203.0.113.9',
        items: {
          create: [{
            sourcePurchaseOrderItemId: purchase.items[0].id,
            productId: product.id, productName: product.name, spec: '500g',
            unit: '件', unitRate: 1, qty: 1, unitPrice: 100, amount: 100,
          }],
        },
      },
      include: { items: true },
    });
    purchaseReturnIds.push(returnOrder.id);

    // Prisma 读回：全部自动解密
    const reread = await db.purchaseReturn.findUniqueOrThrow({ where: { id: returnOrder.id }, include: { items: true } });
    assert.equal(reread.remark, '内部备注：包装破损');
    assert.equal(reread.operatorName, '张三');
    assert.equal(reread.ipAddress, '203.0.113.9');
    assert.equal(reread.items[0].productName, product.name);
    assert.equal(reread.items[0].spec, '500g');

    // 裸 SQL：库里确实是密文（不是明文）
    const rawReturn = (await db.$queryRaw<Array<{ remark: string; operator_name: string; ip_address: string }>>`
      SELECT remark, operator_name, ip_address FROM purchase_returns WHERE id = ${returnOrder.id}
    `)[0];
    assert.ok(rawReturn.remark.startsWith('enc:v1:'), '采购退货备注必须密文落库');
    assert.ok(rawReturn.operator_name.startsWith('enc:v1:'), '经办人必须密文落库');
    assert.ok(rawReturn.ip_address.startsWith('enc:v1:'), 'IP 必须密文落库');
    const rawItem = (await db.$queryRaw<Array<{ product_name: string; spec: string }>>`
      SELECT product_name, spec FROM purchase_return_items WHERE return_id = ${returnOrder.id}
    `)[0];
    assert.ok(rawItem.product_name.startsWith('enc:v1:'), '退货明细商品名必须密文落库');
    assert.ok(rawItem.spec.startsWith('enc:v1:'), '退货明细规格必须密文落库');

    // 期初欠款单的经办人 / 备注
    const customer = await db.customer.create({ data: { name: `验收加密客户-${suffix}`, pinyin: '', debtBalance: 300 } });
    customerIds.push(customer.id);
    const opening = await db.customerOpeningDebt.create({
      data: { docNo: `QC-ENC-${suffix}`, customerId: customer.id, amount: 300, bizDate: d8('2026-11-20'), operatorName: '李四', remark: '期初结转' },
    });
    openingDebtIds.push(opening.id);
    const openingReread = await db.customerOpeningDebt.findUniqueOrThrow({ where: { id: opening.id } });
    assert.equal(openingReread.operatorName, '李四');
    assert.equal(openingReread.remark, '期初结转');
    const rawOpening = (await db.$queryRaw<Array<{ operator_name: string; remark: string }>>`
      SELECT operator_name, remark FROM customer_opening_debts WHERE id = ${opening.id}
    `)[0];
    assert.ok(rawOpening.operator_name.startsWith('enc:v1:'));
    assert.ok(rawOpening.remark.startsWith('enc:v1:'));

    // 按加密列过滤仍走受控的解密筛选路径（不报错、结果正确）
    const byOperator = await db.purchaseReturn.findMany({ where: { operatorName: '张三' }, select: { id: true } });
    assert.deepEqual(byOperator.map((row) => row.id), [returnOrder.id], '加密字段筛选仍能命中（不是 SQL 明文比较）');

    // 退货闸门：按路由同序在真库上复现（锁供应商与商品后读 is_active / has_multi_spec）
    await db.supplier.update({ where: { id: supplier.id }, data: { isActive: false } });
    await assert.rejects(
      db.$transaction(async (tx) => {
        const suppliers = await tx.$queryRaw<Array<{ id: string; is_active: boolean }>>`
          SELECT id, is_active FROM suppliers WHERE id = ${supplier.id} FOR UPDATE
        `;
        if (!suppliers.length) throw new Error('供应商不存在');
        if (!suppliers[0].is_active) throw new Error('供应商已删除，请先恢复供应商档案后再退货');
        return null;
      }),
      /供应商已删除，请先恢复供应商档案后再退货/,
    );
    await db.supplier.update({ where: { id: supplier.id }, data: { isActive: true } });

    await db.product.update({ where: { id: product.id }, data: { isActive: false } });
    await assert.rejects(
      db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string; is_active: boolean; has_multi_spec: boolean }>>`
          SELECT id, is_active, has_multi_spec FROM products WHERE id = ${product.id} FOR UPDATE
        `;
        const state = { isActive: rows[0].is_active, hasMultiSpec: rows[0].has_multi_spec };
        if (!state.isActive) throw new Error(`商品“${product.name}”已删除，请先恢复商品档案后再退货`);
        return null;
      }),
      /已删除，请先恢复商品档案后再退货/,
    );
    await db.product.update({ where: { id: product.id }, data: { isActive: true, hasMultiSpec: true } });
    await assert.rejects(
      db.$transaction(async (tx) => {
        const rows = await tx.$queryRaw<Array<{ id: string; is_active: boolean; has_multi_spec: boolean }>>`
          SELECT id, is_active, has_multi_spec FROM products WHERE id = ${product.id} FOR UPDATE
        `;
        const state = { isActive: rows[0].is_active, hasMultiSpec: rows[0].has_multi_spec };
        // 原明细没有 variantId，但商品已变成多规格 → 形态不一致
        if (state.hasMultiSpec) throw new Error(`商品“${product.name}”是多规格商品但原明细没有规格编号，无法安全退货`);
        return null;
      }),
      /多规格商品但原明细没有规格编号/,
    );
  } finally {
    if (purchaseReturnIds.length) {
      await db.purchaseReturnItem.deleteMany({ where: { returnId: { in: purchaseReturnIds } } }).catch(() => {});
      await db.purchaseReturnDebtAllocation.deleteMany({ where: { returnId: { in: purchaseReturnIds } } }).catch(() => {});
      await db.purchaseReturn.deleteMany({ where: { id: { in: purchaseReturnIds } } }).catch(() => {});
    }
    if (purchaseOrderIds.length) {
      await db.purchaseOrderItem.deleteMany({ where: { orderId: { in: purchaseOrderIds } } }).catch(() => {});
      await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } }).catch(() => {});
    }
    if (openingDebtIds.length) await db.customerOpeningDebt.deleteMany({ where: { id: { in: openingDebtIds } } }).catch(() => {});
    if (productIds.length) {
      await db.productVariant.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {});
      await db.inventoryLog.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {});
      await db.product.deleteMany({ where: { id: { in: productIds } } }).catch(() => {});
    }
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } }).catch(() => {});
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } }).catch(() => {});

    assert.deepEqual(
      {
        purchaseReturns: await db.purchaseReturn.count(),
        purchaseReturnItems: await db.purchaseReturnItem.count(),
        purchaseOrders: await db.purchaseOrder.count(),
        products: await db.product.count(),
        customers: await db.customer.count(),
        suppliers: await db.supplier.count(),
        openingDebts: await db.customerOpeningDebt.count(),
      },
      { purchaseReturns: 0, purchaseReturnItems: 0, purchaseOrders: 0, products: 0, customers: 0, suppliers: 0, openingDebts: 0 },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});
