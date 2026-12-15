import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM，全新库 + `prisma db push`）
 *
 * 1. **客户导入更新批次：锁后重读 `is_active`**。`POST /api/customers/import` 的 `isActive` 判定原本只看
 *    事务外 `getCustomerSearchRows` 的快照。这里按路由的同一顺序在真库上复现：
 *    `lockCustomers(按 id 升序) → customer.findMany(select id,name,isActive) → 命中已删除即抛错 → 逐条 update`，
 *    并造出「事务外快照说还活着、进事务前被并发软删除」的窗口，验证：
 *      · 新写法整批回滚，三家客户一个字段都没被改；
 *      · 报错文案带上（密文解密后的）客户名，指出是哪一家；
 *      · 反面对照：旧写法只用事务外快照判定，确实会把 `creditLimit` 写进已删除客户——这就是本次要修的窗口；
 *      · 删除被撤销后同一批数据正常写入。
 * 2. **员工改名锁序**：按 `PATCH /api/users` 改名的同一顺序在真库上跑四条 `FOR UPDATE`
 *    （`sales_orders → purchase_orders → purchase_returns → fund_flows`）再改名级联，验证语句在真实引擎上可执行、
 *    `purchase_returns` 按 `operator_id` 锁到全部退货单且返回 id 升序、级联更新落到每一张单据。
 *
 * 说明：PGlite 单连接（查询在内部串行执行），无法制造两个事务真正互相等待，因此「AB/BA 死锁不再复现」
 * 在这里只能保证「四条语句可在同一事务内按序执行、锁到的行正确、级联写入正确」；锁序本身由
 * `tests/v2.1.91-mobile-discount-and-lock-guards.test.ts` 钉在源码形态上。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('客户导入锁后重读 is_active 与员工改名采购退货锁序（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { lockCustomers } = await import('../src/lib/row-locks');

  const db = getPrismaForSchema('public');
  const suffix = `v2191${Date.now().toString(36)}`;
  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);

  const customerIds: string[] = [];
  const salesOrderIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const purchaseReturnIds: string[] = [];
  const fundFlowIds: string[] = [];
  const fundAccountIds: string[] = [];
  const supplierIds: string[] = [];
  const userIds: string[] = [];

  /** 与 `POST /api/customers/import` 更新批次完全同序：排序 → 锁齐 → 持锁重读 is_active → 判定 → 逐条更新 */
  const runImportUpdateBatch = (rows: Array<{ id: string; creditLimit: number }>) =>
    db.$transaction(async (tx) => {
      const sorted = [...rows].sort((left, right) => left.id.localeCompare(right.id));
      await lockCustomers(tx, sorted.map((item) => item.id));
      const lockedRows = await tx.customer.findMany({
        where: { id: { in: sorted.map((item) => item.id) } },
        select: { id: true, name: true, isActive: true },
      });
      const deleted = lockedRows.find((row) => !row.isActive);
      if (deleted) throw new Error(`客户「${deleted.name}」已删除，请先在客户档案中恢复后再导入`);
      for (const item of sorted) {
        await tx.customer.update({ where: { id: item.id }, data: { creditLimit: item.creditLimit } });
      }
      return lockedRows.length;
    });

  /** 旧写法（反面对照）：只看事务外拿到的 isActive 快照，事务里只加锁、不重读 */
  const runLegacyImportUpdateBatch = (rows: Array<{ id: string; creditLimit: number }>, staleActive: Map<string, boolean>) =>
    db.$transaction(async (tx) => {
      const sorted = [...rows].sort((left, right) => left.id.localeCompare(right.id));
      await lockCustomers(tx, sorted.map((item) => item.id));
      for (const item of sorted) {
        if (staleActive.get(item.id) === false) continue;
        await tx.customer.update({ where: { id: item.id }, data: { creditLimit: item.creditLimit } });
      }
      return sorted.length;
    });

  const creditLimitOf = async (id: string) =>
    Number((await db.customer.findUniqueOrThrow({ where: { id }, select: { creditLimit: true } })).creditLimit);

  try {
    // ================================================================ 1. 客户导入：锁后重读 isActive
    const customers: Array<{ id: string; name: string }> = [];
    for (let i = 1; i <= 3; i += 1) {
      const customer = await db.customer.create({
        data: { name: `验收导入客户${i}-${suffix}`, pinyin: '', debtBalance: 0, creditLimit: 0 },
      });
      customerIds.push(customer.id);
      customers.push({ id: customer.id, name: customer.name });
    }
    const batch = customers.map((customer) => ({ id: customer.id, creditLimit: 500 }));

    // 事务外快照（即路由里的 getCustomerSearchRows）：三家都还在
    const snapshot = await db.customer.findMany({
      where: { id: { in: customers.map((c) => c.id) } },
      select: { id: true, name: true, isActive: true },
    });
    assert.equal(snapshot.length, 3);
    assert.ok(snapshot.every((row) => row.isActive), '快照里三家客户都还启用');
    const staleActive = new Map(snapshot.map((row) => [row.id, row.isActive]));

    // 窗口：另一笔请求把第二家软删除（快照之后、导入事务之前）
    const victim = customers[1];
    await db.customer.update({ where: { id: victim.id }, data: { isActive: false } });
    assert.equal(staleActive.get(victim.id), true, '旧判定拿到的仍是「启用」——过期快照');

    // 1.1 新写法：持锁重读命中已删除 → 整批回滚，三家都没被改
    let message = '';
    await assert.rejects(
      runImportUpdateBatch(batch),
      (err: Error) => {
        message = err.message;
        return /已删除/.test(err.message) && /请先在客户档案中恢复后再导入/.test(err.message);
      },
      '命中并发软删除的客户必须整批拒绝',
    );
    assert.ok(message.includes(victim.name), `报错要指出是哪一家客户（密文解密后回读），实际：${message}`);
    for (const customer of customers) {
      assert.equal(await creditLimitOf(customer.id), 0, `客户 ${customer.name} 不应被写入（整批回滚）`);
    }

    // 1.2 反面对照：旧写法只用过期快照，确实把数据写进了已删除客户
    await runLegacyImportUpdateBatch(batch, staleActive);
    assert.equal(await creditLimitOf(victim.id), 500, '旧写法会写进已删除客户——这正是本次修的窗口');
    for (const customer of customers.filter((c) => c.id !== victim.id)) {
      assert.equal(await creditLimitOf(customer.id), 500);
    }

    // 1.3 撤销删除后（先恢复档案）同一批数据正常写入
    await db.customer.update({ where: { id: victim.id }, data: { isActive: true, creditLimit: 0 } });
    for (const customer of customers.filter((c) => c.id !== victim.id)) {
      await db.customer.update({ where: { id: customer.id }, data: { creditLimit: 0 } });
    }
    const lockedCount = await runImportUpdateBatch(batch.map((row) => ({ ...row, creditLimit: 800 })));
    assert.equal(lockedCount, 3, '锁后重读拿到三家客户');
    for (const customer of customers) {
      assert.equal(await creditLimitOf(customer.id), 800, '恢复后正常写入');
    }

    // 1.4 lockCustomers 去重后按 id 升序返回（倒序传入）
    const lockOrder = await db.$transaction(async (tx) => {
      const reversed = customers.map((c) => c.id).sort().reverse();
      return lockCustomers(tx, reversed);
    });
    assert.deepEqual(lockOrder, customers.map((c) => c.id).sort(), '导入更新的锁顺序稳定为 id 升序');

    // ================================================================ 2. 员工改名锁序
    const user = await db.user.create({
      data: { username: `rename-${suffix}`, name: `验收员工-${suffix}`, passwordHash: 'not-a-real-hash', role: 'STAFF', isActive: true },
    });
    userIds.push(user.id);
    const customer = customers[0];
    const supplier = await db.supplier.create({ data: { name: `验收改名供应商-${suffix}`, pinyin: '' } });
    supplierIds.push(supplier.id);
    const account = await db.fundAccount.create({ data: { name: `验收改名现金-${suffix}`, type: 'CASH', balance: 0, isActive: true } });
    fundAccountIds.push(account.id);

    const salesOrder = await db.salesOrder.create({
      data: {
        orderNo: `XS-${suffix}`, orderType: 'SALE', status: 'COMPLETED', orderDate: d8('2026-12-10'),
        customerId: customer.id, customerName: customer.name,
        salespersonId: user.id, salespersonName: user.name,
        creatorId: user.id, creatorName: user.name,
        totalQty: 1, goodsAmount: 100, discountedAmount: 100, receivableAmount: 100,
      },
    });
    salesOrderIds.push(salesOrder.id);
    const purchaseOrder = await db.purchaseOrder.create({
      data: {
        orderNo: `JH-${suffix}`, status: 'COMPLETED', orderDate: d8('2026-12-09'),
        supplierId: supplier.id, supplierName: supplier.name,
        creatorId: user.id, creatorName: user.name,
        totalQty: 2, payableAmount: 200, paidAmount: 0, unpaidAmount: 200, paymentStatus: 'UNPAID',
      },
    });
    purchaseOrderIds.push(purchaseOrder.id);
    const returns = [];
    for (const [index, amount] of [50, 30].entries()) {
      const row = await db.purchaseReturn.create({
        data: {
          returnNo: `CJTH-${index}-${suffix}`, sourcePurchaseOrderId: purchaseOrder.id, supplierId: supplier.id,
          orderDate: d8('2026-12-11'), totalAmount: amount, debtOffsetAmount: amount, cashRefundAmount: 0,
          status: 'COMPLETED', operatorId: user.id, operatorName: user.name,
        },
      });
      purchaseReturnIds.push(row.id);
      returns.push(row);
    }
    const flow = await db.fundFlow.create({
      data: {
        flowNo: `SK-${suffix}`, flowType: 'CUSTOMER_RECEIPT', status: 'COMPLETED', direction: 'IN', accountId: account.id,
        amount: 100, discountAmount: 0, prepayDeduct: 0, customerId: customer.id, salesOrderId: salesOrder.id,
        salespersonId: user.id, salespersonName: user.name, operatorId: user.id, operatorName: user.name,
        bizDate: d8('2026-12-12'),
      },
    });
    fundFlowIds.push(flow.id);

    const newName = `改名后员工-${suffix}`;
    const locked = await db.$transaction(async (tx) => {
      // 与 PATCH /api/users 改名段完全同序：sales_orders → purchase_orders → purchase_returns → fund_flows
      const salesRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM sales_orders WHERE salesperson_id = ${user.id} OR creator_id = ${user.id} ORDER BY id FOR UPDATE
      `;
      const purchaseRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM purchase_orders WHERE creator_id = ${user.id} ORDER BY id FOR UPDATE
      `;
      const returnRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM purchase_returns WHERE operator_id = ${user.id} ORDER BY id FOR UPDATE
      `;
      const flowRows = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT id FROM fund_flows WHERE salesperson_id = ${user.id} OR operator_id = ${user.id} ORDER BY id FOR UPDATE
      `;
      await tx.user.update({ where: { id: user.id }, data: { name: newName } });
      await tx.salesOrder.updateMany({ where: { salespersonId: user.id }, data: { salespersonName: newName } });
      await tx.salesOrder.updateMany({ where: { creatorId: user.id }, data: { creatorName: newName } });
      await tx.purchaseOrder.updateMany({ where: { creatorId: user.id }, data: { creatorName: newName } });
      await tx.purchaseReturn.updateMany({ where: { operatorId: user.id }, data: { operatorName: newName } });
      await tx.fundFlow.updateMany({ where: { salespersonId: user.id }, data: { salespersonName: newName } });
      await tx.fundFlow.updateMany({ where: { operatorId: user.id }, data: { operatorName: newName } });
      return {
        sales: salesRows.map((row) => row.id),
        purchases: purchaseRows.map((row) => row.id),
        returns: returnRows.map((row) => row.id),
        flows: flowRows.map((row) => row.id),
      };
    });

    assert.deepEqual(locked.sales, [salesOrder.id], 'sales_orders 按 operator 关联锁到本单');
    assert.deepEqual(locked.purchases, [purchaseOrder.id]);
    assert.deepEqual(locked.returns, returns.map((row) => row.id).sort(), 'purchase_returns 按 operator_id 锁到全部退货单，且 id 升序');
    assert.deepEqual(locked.flows, [flow.id]);
    assert.equal(locked.returns.length, 2);

    // 级联更新落到每一张单据（含新增锁定的采购退货单）
    const savedUser = await db.user.findUniqueOrThrow({ where: { id: user.id }, select: { name: true } });
    assert.equal(savedUser.name, newName, '员工姓名（密文列）已更新');
    const savedReturns = await db.purchaseReturn.findMany({ where: { operatorId: user.id }, select: { operatorName: true } });
    assert.equal(savedReturns.length, 2);
    assert.ok(savedReturns.every((row) => row.operatorName === newName), 'purchase_returns.operator_name 全部同步');
    const savedSales = await db.salesOrder.findUniqueOrThrow({ where: { id: salesOrder.id }, select: { salespersonName: true, creatorName: true } });
    assert.deepEqual([savedSales.salespersonName, savedSales.creatorName], [newName, newName]);
    const savedPurchase = await db.purchaseOrder.findUniqueOrThrow({ where: { id: purchaseOrder.id }, select: { creatorName: true } });
    assert.equal(savedPurchase.creatorName, newName);
    const savedFlows = await db.fundFlow.findMany({ where: { id: flow.id }, select: { salespersonName: true, operatorName: true } });
    assert.deepEqual([savedFlows[0].salespersonName, savedFlows[0].operatorName], [newName, newName]);

    // 原本就在锁序里的两张单据表没有被这次改动挤错位置：三条 SELECT 都能在同一事务里连发（真引擎可执行性）
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE salesperson_id = ${user.id} OR creator_id = ${user.id} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE creator_id = ${user.id} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM purchase_returns WHERE operator_id = ${user.id} ORDER BY id FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM fund_flows WHERE salesperson_id = ${user.id} OR operator_id = ${user.id} ORDER BY id FOR UPDATE`;
    });
  } finally {
    if (fundFlowIds.length) await db.fundFlow.deleteMany({ where: { id: { in: fundFlowIds } } }).catch(() => {});
    if (purchaseReturnIds.length) {
      await db.purchaseReturnDebtAllocation.deleteMany({ where: { returnId: { in: purchaseReturnIds } } }).catch(() => {});
      await db.purchaseReturnItem.deleteMany({ where: { returnId: { in: purchaseReturnIds } } }).catch(() => {});
      await db.purchaseReturn.deleteMany({ where: { id: { in: purchaseReturnIds } } }).catch(() => {});
    }
    if (purchaseOrderIds.length) {
      await db.purchaseOrderItem.deleteMany({ where: { orderId: { in: purchaseOrderIds } } }).catch(() => {});
      await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } }).catch(() => {});
    }
    if (salesOrderIds.length) {
      await db.salesOrderItem.deleteMany({ where: { orderId: { in: salesOrderIds } } }).catch(() => {});
      await db.salesOrder.deleteMany({ where: { id: { in: salesOrderIds } } }).catch(() => {});
    }
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } }).catch(() => {});
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } }).catch(() => {});
    if (fundAccountIds.length) await db.fundAccount.deleteMany({ where: { id: { in: fundAccountIds } } }).catch(() => {});
    if (userIds.length) await db.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});

    assert.deepEqual(
      {
        customers: await db.customer.count(),
        suppliers: await db.supplier.count(),
        salesOrders: await db.salesOrder.count(),
        purchaseOrders: await db.purchaseOrder.count(),
        purchaseReturns: await db.purchaseReturn.count(),
        fundFlows: await db.fundFlow.count(),
        fundAccounts: await db.fundAccount.count(),
        users: await db.user.count(),
      },
      { customers: 0, suppliers: 0, salesOrders: 0, purchaseOrders: 0, purchaseReturns: 0, fundFlows: 0, fundAccounts: 0, users: 0 },
      '验收数据必须清理干净',
    );
  }
});
