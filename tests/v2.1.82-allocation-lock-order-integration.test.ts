import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.82 真库集成（PGlite / PostgreSQL）：
 *
 *  1. 新增的 `lockSalesOrders` / `lockPurchaseOrders` / `lockFundFlows` 在真引擎上确实锁得住行
 *     （表名、列名、`ORDER BY id FOR UPDATE` 都对），不在假 tx 上自说自话；
 *  2. 客户快捷收款的完整顺序「候选单据（按 id 升序锁齐）→ 客户 → 收款账户 → FIFO 核销」在真实行上
 *     跑通：核销顺序按单据日期、金额不超单笔未结额、`payment_allocations` 合计 = 本次实收；
 *  3. 「读候选 → 加锁」窗口里出现新欠款单时，加锁后复查确实能发现并抛 `AllocationRetryError`，
 *     整笔回滚、一行都不落库（不靠倒序取锁去补救）；
 *  4. 已持锁后的 `validateLockedAllocations` 用真实 `customers.debt_balance` / `unpaid_amount` 拦住
 *     超额核销与超额结算，付款侧同样用 `purchase_orders` / `suppliers` 走一遍。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('收付款核销链路锁序与 FIFO 核销（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { lockFundAccounts, lockFundFlows, lockPurchaseOrders, lockSalesOrders, sortedUniqueIds } = await import('../src/lib/row-locks');
  const {
    AllocationRetryError,
    lockAllocationOrderRows,
    lockAllocationParty,
    normalizeAllocations,
    planFifoAllocations,
    validateLockedAllocations,
  } = await import('../src/lib/payment-allocation');
  const { calcPaymentStatus, round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2182${Date.now().toString(36)}`;
  const customerIds: string[] = [];
  const supplierIds: string[] = [];
  const accountIds: string[] = [];
  const salesOrderIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const flowNos: string[] = [];

  try {
    // ---------------------------------------------------------------- 造数
    const customer = await db.customer.create({
      data: { name: `核销客户-${suffix}`, pinyin: '', debtBalance: 300 },
    });
    customerIds.push(customer.id);
    const supplier = await db.supplier.create({
      data: { name: `核销供应商-${suffix}`, pinyin: '', payableBalance: 150 },
    });
    supplierIds.push(supplier.id);
    const account = await db.fundAccount.create({ data: { name: `核销账户-${suffix}`, balance: 1000 } });
    const secondAccount = await db.fundAccount.create({ data: { name: `核销账户2-${suffix}`, balance: 500 } });
    accountIds.push(account.id, secondAccount.id);

    const orderSeed = [
      { no: `XSD-A-${suffix}`, date: '2026-12-01T04:00:00.000Z', amount: 100 },
      { no: `XSD-B-${suffix}`, date: '2026-12-05T04:00:00.000Z', amount: 50 },
      { no: `XSD-C-${suffix}`, date: '2026-12-09T04:00:00.000Z', amount: 30 },
    ];
    for (const seed of orderSeed) {
      const order = await db.salesOrder.create({
        data: {
          orderNo: seed.no,
          orderType: 'SALE',
          status: 'COMPLETED',
          orderDate: new Date(seed.date),
          customerId: customer.id,
          customerName: customer.name,
          creatorId: 'v2182-tester',
          creatorName: '验收脚本',
          totalQty: 1,
          goodsAmount: seed.amount,
          discountedAmount: seed.amount,
          receivableAmount: seed.amount,
          receivedAmount: 0,
          unpaidAmount: seed.amount,
          paymentStatus: 'UNPAID',
        },
      });
      salesOrderIds.push(order.id);
    }

    const purchase = await db.purchaseOrder.create({
      data: {
        orderNo: `JHD-A-${suffix}`,
        status: 'COMPLETED',
        orderDate: new Date('2026-12-03T04:00:00.000Z'),
        supplierId: supplier.id,
        supplierName: supplier.name,
        creatorId: 'v2182-tester',
        creatorName: '验收脚本',
        totalQty: 1,
        payableAmount: 150,
        paidAmount: 0,
        unpaidAmount: 150,
        paymentStatus: 'UNPAID',
      },
    });
    purchaseOrderIds.push(purchase.id);

    // ---------------------------------------------------------------- 1. 新表锁在真引擎上可用
    const lockedIds = await db.$transaction(async (tx) => {
      const salesLocks = await lockSalesOrders(tx, [salesOrderIds[2], salesOrderIds[0], salesOrderIds[2]]);
      const purchaseLocks = await lockPurchaseOrders(tx, [purchase.id]);
      await lockFundAccounts(tx, [secondAccount.id, account.id]);
      const salesRows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sales_orders WHERE id IN (${salesOrderIds[0]}, ${salesOrderIds[2]}) ORDER BY id`;
      return { salesLocks, purchaseLocks, salesRowIds: salesRows.map((row) => row.id) };
    });
    assert.deepEqual(lockedIds.salesLocks, sortedUniqueIds([salesOrderIds[0], salesOrderIds[2]]), '销售单锁去重升序');
    assert.deepEqual(lockedIds.purchaseLocks, [purchase.id], '进货单锁可用');
    assert.deepEqual(lockedIds.salesRowIds, sortedUniqueIds([salesOrderIds[0], salesOrderIds[2]]), '真库单据行确实存在且可锁');

    // ---------------------------------------------------------------- 2. 快捷收款：单据 → 客户 → 账户 → FIFO
    const collection = await db.$transaction(async (tx) => {
      const unpaidWhere = { customerId: customer.id, status: 'COMPLETED' as const, orderType: 'SALE' as const, unpaidAmount: { gt: 0 } };
      const candidates = await tx.salesOrder.findMany({
        where: unpaidWhere,
        orderBy: [{ orderDate: 'asc' }, { id: 'asc' }],
        select: { id: true },
      });
      assert.equal(candidates.length, 3);
      await lockAllocationOrderRows(tx, 'RECEIPT', candidates.map((order) => order.id));
      const targetOrders = await tx.salesOrder.findMany({ where: unpaidWhere, orderBy: [{ orderDate: 'asc' }, { id: 'asc' }] });
      const lockedOrderIds = new Set(candidates.map((order) => order.id));
      assert.ok(targetOrders.every((order) => lockedOrderIds.has(order.id)), '加锁后候选集必须与锁定集一致');

      const lockedCustomerIds = await lockAllocationParty(tx, 'RECEIPT', [customer.id]);
      assert.deepEqual(lockedCustomerIds, [customer.id]);
      const lockedCustomer = await tx.customer.findUnique({ where: { id: customer.id }, select: { debtBalance: true } });
      await lockFundAccounts(tx, [account.id]);

      const payAmount = 170;
      const plan = planFifoAllocations(
        targetOrders.map((order) => ({ id: order.id, orderNo: order.orderNo, unpaidAmount: order.unpaidAmount })),
        payAmount,
      );
      assert.equal(plan.allocated, 170);
      assert.equal(plan.remaining, 0);

      const flowNo = `SKD-${suffix}`;
      flowNos.push(flowNo);
      const flow = await tx.fundFlow.create({
        data: {
          flowNo,
          flowType: 'CUSTOMER_RECEIPT',
          status: 'COMPLETED',
          direction: 'IN',
          accountId: account.id,
          amount: payAmount,
          receiptMode: 'BY_ORDER',
          customerId: customer.id,
          bizDate: new Date('2026-12-15T04:00:00.000Z'),
          operatorName: '验收脚本',
        },
      });
      for (const item of plan.items) {
        const order = targetOrders.find((row) => row.id === item.orderId)!;
        const newReceived = round2(Number(order.receivedAmount) + item.amount);
        await tx.salesOrder.update({
          where: { id: order.id },
          data: {
            receivedAmount: newReceived,
            unpaidAmount: Math.max(0, round2(Number(order.receivableAmount) - newReceived)),
            paymentStatus: calcPaymentStatus(Number(order.receivableAmount), newReceived),
          },
        });
        await tx.paymentAllocation.create({ data: { fundFlowId: flow.id, salesOrderId: order.id, amount: item.amount } });
      }
      await tx.customer.update({ where: { id: customer.id }, data: { debtBalance: { decrement: payAmount } } });
      await tx.fundAccount.update({ where: { id: account.id }, data: { balance: { increment: payAmount } } });

      const allocations = await tx.paymentAllocation.findMany({ where: { fundFlowId: flow.id }, orderBy: { createdAt: 'asc' } });
      return { plan, allocations, debtBefore: Number(lockedCustomer?.debtBalance ?? 0), flowId: flow.id };
    });

    assert.deepEqual(
      collection.plan.items.map((item) => ({ no: item.orderNo, amount: item.amount })),
      [
        { no: `XSD-A-${suffix}`, amount: 100 },
        { no: `XSD-B-${suffix}`, amount: 50 },
        { no: `XSD-C-${suffix}`, amount: 20 },
      ],
      '按单据日期先后吃满，最后一单只吃剩下的 20',
    );
    assert.equal(round2(collection.allocations.reduce((sum, row) => sum + Number(row.amount), 0)), 170, '核销明细合计 = 本次实收');
    assert.equal(collection.debtBefore, 300, '锁到的客户余额就是收款前的欠款');

    const afterReceipt = await db.salesOrder.findMany({ where: { id: { in: salesOrderIds } }, orderBy: { orderDate: 'asc' } });
    assert.deepEqual(afterReceipt.map((order) => round2(Number(order.unpaidAmount))), [0, 0, 10], '未收余额逐单递减');
    assert.deepEqual(afterReceipt.map((order) => order.paymentStatus), ['PAID', 'PAID', 'PARTIAL']);
    assert.equal(round2(Number((await db.customer.findUnique({ where: { id: customer.id }, select: { debtBalance: true } }))!.debtBalance)), 130);
    assert.equal(round2(Number((await db.fundAccount.findUnique({ where: { id: account.id }, select: { balance: true } }))!.balance)), 1170);

    // ---------------------------------------------------------------- 3. 读→锁窗口出现新欠款单：复查发现并整笔回滚
    let insertedInsideWindow = '';
    await assert.rejects(
      db.$transaction(async (tx) => {
        const unpaidWhere = { customerId: customer.id, status: 'COMPLETED' as const, orderType: 'SALE' as const, unpaidAmount: { gt: 0 } };
        const candidates = await tx.salesOrder.findMany({ where: unpaidWhere, orderBy: [{ orderDate: 'asc' }, { id: 'asc' }], select: { id: true } });
        await lockAllocationOrderRows(tx, 'RECEIPT', candidates.map((order) => order.id));
        // 模拟「读候选之后、复查之前」有并发新增了一张更早日期的欠款单
        const intruder = await tx.salesOrder.create({
          data: {
            orderNo: `XSD-X-${suffix}`,
            orderType: 'SALE',
            status: 'COMPLETED',
            orderDate: new Date('2026-11-20T04:00:00.000Z'),
            customerId: customer.id,
            customerName: customer.name,
            creatorId: 'v2182-tester',
            creatorName: '验收脚本',
            totalQty: 1,
            goodsAmount: 40,
            discountedAmount: 40,
            receivableAmount: 40,
            receivedAmount: 0,
            unpaidAmount: 40,
            paymentStatus: 'UNPAID',
          },
        });
        insertedInsideWindow = intruder.id;
        const targetOrders = await tx.salesOrder.findMany({ where: unpaidWhere, orderBy: [{ orderDate: 'asc' }, { id: 'asc' }] });
        const lockedOrderIds = new Set(candidates.map((order) => order.id));
        if (targetOrders.some((order) => !lockedOrderIds.has(order.id))) throw new AllocationRetryError();
        await tx.salesOrder.update({ where: { id: candidates[0].id }, data: { unpaidAmount: 0 } });
      }),
      (error: unknown) => error instanceof AllocationRetryError,
    );
    if (insertedInsideWindow) salesOrderIds.push(insertedInsideWindow);
    assert.equal(await db.salesOrder.count({ where: { id: insertedInsideWindow } }), 0, '复查失败必须整笔回滚，新单不落库');
    assert.equal(round2(Number((await db.salesOrder.findUnique({ where: { id: salesOrderIds[0] }, select: { unpaidAmount: true } }))!.unpaidAmount)), 0, '事务内的写入同样被回滚');

    // ---------------------------------------------------------------- 4. 已持锁校验：超额核销 / 超额结算都被拦
    await db.$transaction(async (tx) => {
      await lockAllocationOrderRows(tx, 'RECEIPT', [salesOrderIds[2]]);
      await lockAllocationParty(tx, 'RECEIPT', [customer.id]);
      // 剩余未收 10，核销 11 必须被拦
      await assert.rejects(
        validateLockedAllocations(tx, 'RECEIPT', customer.id, [{ orderId: salesOrderIds[2], amount: 11 }], 11),
        /超过销售单/,
      );
      // 客户当前欠款 130，结算 131 必须被拦
      await assert.rejects(
        validateLockedAllocations(tx, 'RECEIPT', customer.id, [{ orderId: salesOrderIds[2], amount: 10 }], 131),
        /超过客户当前欠款余额/,
      );
      // 正好 10 通过
      assert.deepEqual(
        await validateLockedAllocations(tx, 'RECEIPT', customer.id, normalizeAllocations([{ orderId: salesOrderIds[2], amount: 10 }], 10), 10),
        [{ orderId: salesOrderIds[2], amount: 10 }],
      );
    });

    // ---------------------------------------------------------------- 5. 付款侧：进货单 → 供应商 → 账户
    const payment = await db.$transaction(async (tx) => {
      await lockAllocationOrderRows(tx, 'PAYMENT', [purchase.id]);
      await lockAllocationParty(tx, 'PAYMENT', [supplier.id]);
      const valid = await validateLockedAllocations(tx, 'PAYMENT', supplier.id, normalizeAllocations([{ orderId: purchase.id, amount: 150 }], 150), 150);
      await lockFundAccounts(tx, [account.id]);
      const flowNo = `FKD-${suffix}`;
      flowNos.push(flowNo);
      const flow = await tx.fundFlow.create({
        data: {
          flowNo,
          flowType: 'SUPPLIER_PAYMENT',
          status: 'COMPLETED',
          direction: 'OUT',
          accountId: account.id,
          amount: 150,
          receiptMode: 'BY_ORDER',
          supplierId: supplier.id,
          bizDate: new Date('2026-12-15T04:00:00.000Z'),
          operatorName: '验收脚本',
        },
      });
      const order = await tx.purchaseOrder.findUnique({ where: { id: purchase.id } });
      const newPaid = round2(Number(order!.paidAmount) + 150);
      await tx.purchaseOrder.update({
        where: { id: purchase.id },
        data: { paidAmount: newPaid, unpaidAmount: Math.max(0, round2(Number(order!.payableAmount) - newPaid)), paymentStatus: 'PAID' },
      });
      await tx.paymentAllocation.create({ data: { fundFlowId: flow.id, purchaseOrderId: purchase.id, amount: 150 } });
      await tx.supplier.update({ where: { id: supplier.id }, data: { payableBalance: { decrement: 150 } } });
      await tx.fundAccount.update({ where: { id: account.id }, data: { balance: { decrement: 150 } } });
      return { valid, flowId: flow.id };
    });
    assert.deepEqual(payment.valid, [{ orderId: purchase.id, amount: 150 }], '付款核销校验通过');
    assert.equal(round2(Number((await db.supplier.findUnique({ where: { id: supplier.id }, select: { payableBalance: true } }))!.payableBalance)), 0);

    // ---------------------------------------------------------------- 6. 资金单据最后锁：锁住流水再改状态
    const flowLocked = await db.$transaction(async (tx) => {
      await lockFundFlows(tx, [payment.flowId, collection.flowId]);
      const rows = await tx.$queryRaw<Array<{ id: string; status: string }>>`
        SELECT id, status FROM fund_flows WHERE id IN (${payment.flowId}, ${collection.flowId}) ORDER BY id
      `;
      return rows;
    });
    assert.equal(flowLocked.length, 2, '两条资金流水都能按 id 升序锁住');
    assert.deepEqual(flowLocked.map((row) => row.status), ['COMPLETED', 'COMPLETED']);
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    if (flowNos.length) await db.fundFlow.deleteMany({ where: { flowNo: { in: flowNos } } });
    if (salesOrderIds.length) await db.paymentAllocation.deleteMany({ where: { salesOrderId: { in: salesOrderIds } } });
    if (purchaseOrderIds.length) await db.paymentAllocation.deleteMany({ where: { purchaseOrderId: { in: purchaseOrderIds } } });
    if (salesOrderIds.length) await db.salesOrder.deleteMany({ where: { id: { in: salesOrderIds } } });
    if (purchaseOrderIds.length) await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } });
    if (accountIds.length) await db.fundAccount.deleteMany({ where: { id: { in: accountIds } } });
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } });

    const leftovers = {
      salesOrders: salesOrderIds.length ? await db.salesOrder.count({ where: { id: { in: salesOrderIds } } }) : 0,
      purchaseOrders: purchaseOrderIds.length ? await db.purchaseOrder.count({ where: { id: { in: purchaseOrderIds } } }) : 0,
      flows: await db.fundFlow.count({ where: { flowNo: { contains: suffix } } }),
      allocations: await db.paymentAllocation.count({
        where: { fundFlow: { flowNo: { contains: suffix } } },
      }),
      accounts: accountIds.length ? await db.fundAccount.count({ where: { id: { in: accountIds } } }) : 0,
      customers: customerIds.length ? await db.customer.count({ where: { id: { in: customerIds } } }) : 0,
      suppliers: supplierIds.length ? await db.supplier.count({ where: { id: { in: supplierIds } } }) : 0,
    };
    assert.deepEqual(
      leftovers,
      { salesOrders: 0, purchaseOrders: 0, flows: 0, allocations: 0, accounts: 0, customers: 0, suppliers: 0 },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});
