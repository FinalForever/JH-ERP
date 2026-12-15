import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '../src/generated/prisma/client';

/**
 * v2.1.83 真库集成（PGlite / PostgreSQL）：
 *
 *  1. 供应商付款单改单的余额判定（`PUT /api/finance/orders/[id]` 的真实取锁/回滚/判定顺序）：
 *     账户余额 100、原付款 80（真实可用 180），
 *     - 改到 250：抛「付款金额超过锁定后的账户可用余额」，事务整笔回滚，账户仍是 100、付款单仍是 80、
 *       核销仍是 PO-1 的 80（v2.1.82 会把 180 算成 260 放行，落库后余额 -70）；
 *     - 改到 180：放行，账户 100→0、付款单 80→180、核销拆成 PO-1 80 + PO-2 100、供应商应付 480→300；
 *     - 再改到 180.01：余额 0 + 回滚 180 = 180，差一分就拒，落库状态保持上一步。
 *  2. 客户快捷收款指定单据的加锁后复查（`POST /api/customers/[id]/collect`）：
 *     「读候选 → 加锁」窗口里指定单据被结清或作废时，复查必须抛错拦截，
 *     不静默改核销其余单据，也不留下任何资金流水/核销记录；
 *     指定单据仍然可核销时照常整笔核销（证明复查不会误拦）。
 *
 * 说明：路由本身带登录态与权限，这里按路由内的同一顺序、同一组共享 helper
 * （`applyRolledBackSplits` / `assertLockedBalancesCoverPayments` / `validateLockedAllocations` /
 * `planFifoAllocations` / 行锁 helper）在真实引擎上跑，路由源码契约由
 * `tests/v2.1.83-payment-balance-recheck.test.ts` 钉住。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('付款改单余额判定与指定单据加锁后复查（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { lockFundAccounts, lockFundFlows } = await import('../src/lib/row-locks');
  const {
    applyRolledBackSplits,
    assertLockedBalancesCoverPayments,
    lockAllocationOrderRows,
    lockAllocationParty,
    normalizeAllocations,
    planFifoAllocations,
    validateLockedAllocations,
  } = await import('../src/lib/payment-allocation');
  const { calcPaymentStatus, round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2183${Date.now().toString(36)}`;
  const customerIds: string[] = [];
  const supplierIds: string[] = [];
  const accountIds: string[] = [];
  const salesOrderIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const flowNos: string[] = [];

  try {
    // ================================================================ 造数：付款改单
    const supplier = await db.supplier.create({ data: { name: `改单供应商-${suffix}`, pinyin: '', payableBalance: 400 } });
    supplierIds.push(supplier.id);
    const payAccount = await db.fundAccount.create({ data: { name: `改单账户-${suffix}`, balance: 100 } });
    accountIds.push(payAccount.id);

    const makePurchase = async (label: string, payable: number, paid: number, day: string) => {
      const status = paid >= payable ? 'PAID' : paid > 0 ? 'PARTIAL' : 'UNPAID';
      return db.purchaseOrder.create({
        data: {
          orderNo: `JHD-${label}-${suffix}`,
          status: 'COMPLETED',
          orderDate: new Date(`${day}T04:00:00.000Z`),
          supplierId: supplier.id,
          supplierName: supplier.name,
          creatorId: 'v2183-tester',
          creatorName: '验收脚本',
          totalQty: 1,
          payableAmount: payable,
          paidAmount: paid,
          unpaidAmount: round2(payable - paid),
          paymentStatus: status as 'PAID' | 'PARTIAL' | 'UNPAID',
        },
      });
    };
    // PO-1 已被这张付款单结清（80）；PO-2 是供应商其余未付欠款（320），
    // 让「供应商应付余额」不成为拦截点，本用例只盯账户余额这条判定。
    const po1 = await makePurchase('P1', 80, 80, '2026-12-02');
    const po2 = await makePurchase('P2', 320, 0, '2026-12-06');
    purchaseOrderIds.push(po1.id, po2.id);

    const paymentNo = `FKD-${suffix}`;
    flowNos.push(paymentNo);
    const paymentFlow = await db.fundFlow.create({
      data: {
        flowNo: paymentNo,
        flowType: 'SUPPLIER_PAYMENT',
        status: 'COMPLETED',
        direction: 'OUT',
        accountId: payAccount.id,
        amount: 80,
        receiptMode: 'BY_ORDER',
        supplierId: supplier.id,
        bizDate: new Date('2026-12-10T04:00:00.000Z'),
        operatorName: '验收脚本',
      },
    });
    await db.paymentAllocation.create({ data: { fundFlowId: paymentFlow.id, purchaseOrderId: po1.id, amount: 80 } });

    /** 按 `PUT /api/finance/orders/[id]` 的同一顺序跑一次改单；返回落库后的付款单 */
    const attemptEdit = (newSplits: Array<{ accountId: string; amount: number }>, allocations: Array<{ orderId: string; amount: number }>) =>
      db.$transaction(async (tx) => {
        const snapshot = await tx.fundFlow.findUnique({ where: { id: paymentFlow.id }, include: { allocations: true } });
        assert.ok(snapshot);

        // ② 核销单据（旧 + 新，去重升序）→ ③ 往来方 → ④ 账户 → ⑤ 资金单据本身
        await lockAllocationOrderRows(tx, 'PAYMENT', [
          ...snapshot.allocations.map((allocation) => allocation.purchaseOrderId),
          ...allocations.map((allocation) => allocation.orderId),
        ]);
        await lockAllocationParty(tx, 'PAYMENT', [snapshot.supplierId]);
        const accountIdsToLock = await lockFundAccounts(tx, [...new Set([snapshot.accountId, ...newSplits.map((split) => split.accountId)])]);
        const lockedBalance = new Map<string, number>();
        for (const accountId of accountIdsToLock) {
          const rows = await tx.$queryRaw<Array<{ balance: number }>>`SELECT balance::float8 AS balance FROM fund_accounts WHERE id = ${accountId}`;
          if (rows.length === 0) throw new Error('结算账户不存在');
          lockedBalance.set(accountId, Number(rows[0].balance));
        }
        await lockFundFlows(tx, [paymentFlow.id]);
        const existing = await tx.fundFlow.findUnique({ where: { id: paymentFlow.id }, include: { allocations: true } });
        assert.ok(existing);

        // 回滚旧账（与 rollbackFlowEffects 同样的顺序与共享算法）
        const oldSplits = [{ accountId: existing.accountId, amount: round2(Number(existing.amount)) }];
        applyRolledBackSplits(lockedBalance, oldSplits, existing.direction);
        for (const split of oldSplits) {
          await tx.fundAccount.update({ where: { id: split.accountId }, data: { balance: { increment: split.amount } } });
        }
        const oldTotalSettled = round2(Number(existing.amount) + Number(existing.discountAmount) + Number(existing.prepayDeduct));
        await tx.supplier.update({ where: { id: existing.supplierId! }, data: { payableBalance: { increment: oldTotalSettled } } });
        for (const allocation of existing.allocations) {
          const po = await tx.purchaseOrder.findUnique({ where: { id: allocation.purchaseOrderId! } });
          const amount = round2(Number(allocation.amount));
          const newPaid = round2(Math.max(0, Number(po!.paidAmount) - amount));
          await tx.purchaseOrder.update({
            where: { id: po!.id },
            data: {
              paidAmount: newPaid,
              unpaidAmount: round2(Math.max(0, Number(po!.payableAmount) - newPaid)),
              paymentStatus: newPaid <= 0 ? 'UNPAID' : newPaid >= Number(po!.payableAmount) ? 'PAID' : 'PARTIAL',
            },
          });
        }
        await tx.paymentAllocation.deleteMany({ where: { fundFlowId: existing.id } });

        const totalSettled = round2(newSplits.reduce((sum, split) => sum + split.amount, 0));
        const normalized = normalizeAllocations(allocations, totalSettled);
        await validateLockedAllocations(tx, 'PAYMENT', existing.supplierId!, normalized, totalSettled);
        // 本次修复的那一步：只按回滚后的锁定余额判定，不再叠加旧拆分明细
        assertLockedBalancesCoverPayments(newSplits, lockedBalance);

        // 应用新拆分
        for (const split of newSplits) {
          await tx.fundAccount.update({ where: { id: split.accountId }, data: { balance: { decrement: split.amount } } });
        }
        await tx.supplier.update({ where: { id: existing.supplierId! }, data: { payableBalance: { decrement: totalSettled } } });
        for (const allocation of normalized) {
          const po = await tx.purchaseOrder.findUnique({ where: { id: allocation.orderId } });
          const newPaid = round2(Number(po!.paidAmount) + allocation.amount);
          await tx.purchaseOrder.update({
            where: { id: po!.id },
            data: {
              paidAmount: newPaid,
              unpaidAmount: round2(Math.max(0, Number(po!.payableAmount) - newPaid)),
              paymentStatus: newPaid >= Number(po!.payableAmount) ? 'PAID' : 'PARTIAL',
            },
          });
          await tx.paymentAllocation.create({ data: { fundFlowId: existing.id, purchaseOrderId: po!.id, amount: allocation.amount } });
        }
        return tx.fundFlow.update({ where: { id: existing.id }, data: { amount: totalSettled } });
      });

    const readState = async () => {
      const flow = await db.fundFlow.findUnique({ where: { id: paymentFlow.id }, include: { allocations: true } });
      const account = await db.fundAccount.findUnique({ where: { id: payAccount.id } });
      const party = await db.supplier.findUnique({ where: { id: supplier.id } });
      const [first, second] = await Promise.all([po1, po2].map((order) => db.purchaseOrder.findUnique({ where: { id: order.id } })));
      return {
        flowAmount: round2(Number(flow!.amount)),
        allocationAmounts: flow!.allocations.map((row) => round2(Number(row.amount))).sort((a, b) => a - b),
        balance: round2(Number(account!.balance)),
        payable: round2(Number(party!.payableBalance)),
        po1Paid: round2(Number(first!.paidAmount)),
        po2Paid: round2(Number(second!.paidAmount)),
      };
    };

    // ---------------------------------------------------------------- 1. 余额 100 + 原付款 80 改到 250 必须被拦
    await assert.rejects(
      attemptEdit([{ accountId: payAccount.id, amount: 250 }], [
        { orderId: po1.id, amount: 80 },
        { orderId: po2.id, amount: 170 },
      ]),
      /付款金额超过锁定后的账户可用余额/,
      '真实可用 180，250 必须拒绝（v2.1.82 把旧付款叠了两次，会误放行成 -70）',
    );
    assert.deepEqual(await readState(), {
      flowAmount: 80,
      allocationAmounts: [80],
      balance: 100,
      payable: 400,
      po1Paid: 80,
      po2Paid: 0,
    }, '被拦下后账户余额保持 100、原付款单保持 80、供应商应付与核销全部原样');

    // ---------------------------------------------------------------- 2. 改到 180（正好花光真实可用）放行
    const edited = await attemptEdit([{ accountId: payAccount.id, amount: 180 }], [
      { orderId: po1.id, amount: 80 },
      { orderId: po2.id, amount: 100 },
    ]);
    assert.equal(round2(Number(edited.amount)), 180);
    assert.deepEqual(await readState(), {
      flowAmount: 180,
      allocationAmounts: [80, 100],
      balance: 0,
      payable: 300,
      po1Paid: 80,
      po2Paid: 100,
    }, '余额 100 + 回滚 80 = 180 全部付出：账户 0、应付 480-180=300、核销 80+100');

    // ---------------------------------------------------------------- 3. 再改到 180.01：差一分就拒，状态不变
    await assert.rejects(
      attemptEdit([{ accountId: payAccount.id, amount: 180.01 }], [
        { orderId: po1.id, amount: 80 },
        { orderId: po2.id, amount: 100.01 },
      ]),
      /付款金额超过锁定后的账户可用余额/,
      '余额 0 + 回滚 180 = 180，180.01 必须拒绝',
    );
    assert.deepEqual(await readState(), {
      flowAmount: 180,
      allocationAmounts: [80, 100],
      balance: 0,
      payable: 300,
      po1Paid: 80,
      po2Paid: 100,
    }, '被拒后账户余额与付款单保持上一步的落库值');

    // ================================================================ 造数：客户快捷收款
    const customer = await db.customer.create({ data: { name: `收款客户-${suffix}`, pinyin: '', debtBalance: 180 } });
    customerIds.push(customer.id);
    const collectAccount = await db.fundAccount.create({ data: { name: `收款账户-${suffix}`, balance: 500 } });
    accountIds.push(collectAccount.id);

    const makeSale = async (label: string, amount: number, day: string) =>
      db.salesOrder.create({
        data: {
          orderNo: `XSD-${label}-${suffix}`,
          orderType: 'SALE',
          status: 'COMPLETED',
          orderDate: new Date(`${day}T04:00:00.000Z`),
          customerId: customer.id,
          customerName: customer.name,
          creatorId: 'v2183-tester',
          creatorName: '验收脚本',
          totalQty: 1,
          goodsAmount: amount,
          discountedAmount: amount,
          receivableAmount: amount,
          receivedAmount: 0,
          unpaidAmount: amount,
          paymentStatus: 'UNPAID',
        },
      });
    const so1 = await makeSale('S1', 100, '2026-12-01');
    const so2 = await makeSale('S2', 50, '2026-12-05');
    const so3 = await makeSale('S3', 30, '2026-12-09');
    salesOrderIds.push(so1.id, so2.id, so3.id);

    /**
     * 按 `POST /api/customers/[id]/collect` 的同一顺序跑一次收款：
     * 第一步读候选 → 第二步按 id 升序锁齐 → 第三步复查（变大重试 / 指定单据消失即拒）→
     * 第四步锁客户 → 第五步锁账户 → FIFO 核销写库。
     * `insideWindow` 用来模拟「读候选之后、复查之前」的并发写入。
     */
    const attemptCollect = (
      selectedOrderIds: string[],
      payAmount: number,
      insideWindow: (tx: Prisma.TransactionClient) => Promise<void>,
    ) =>
      db.$transaction(async (tx) => {
        const unpaidOrderWhere = {
          customerId: customer.id,
          status: 'COMPLETED' as const,
          orderType: 'SALE' as const,
          unpaidAmount: { gt: 0 },
        };
        const candidates = await tx.salesOrder.findMany({ where: unpaidOrderWhere, orderBy: [{ orderDate: 'asc' }, { id: 'asc' }], select: { id: true } });
        if (selectedOrderIds.length > 0) {
          const candidateIds = new Set(candidates.map((order) => order.id));
          if (selectedOrderIds.some((orderId) => !candidateIds.has(orderId))) {
            throw new Error('所选销售单不属于该客户、未完成或已结清');
          }
        }

        await lockAllocationOrderRows(tx, 'RECEIPT', candidates.map((order) => order.id));
        await insideWindow(tx);

        const targetOrders = await tx.salesOrder.findMany({ where: unpaidOrderWhere, orderBy: [{ orderDate: 'asc' }, { id: 'asc' }] });
        const lockedOrderIds = new Set(candidates.map((order) => order.id));
        if (targetOrders.some((order) => !lockedOrderIds.has(order.id))) throw new Error('候选集变大，需要整笔重试');
        // 本次修复的那一步：指定单据在窗口里失效时立刻拒绝
        if (selectedOrderIds.length > 0) {
          const targetIds = new Set(targetOrders.map((order) => order.id));
          if (selectedOrderIds.some((orderId) => !targetIds.has(orderId))) {
            throw new Error('所选销售单不属于该客户、未完成或已结清');
          }
        }

        await lockAllocationParty(tx, 'RECEIPT', [customer.id]);
        const lockedCustomer = await tx.customer.findUnique({ where: { id: customer.id }, select: { debtBalance: true } });
        assert.ok(lockedCustomer);
        await lockFundAccounts(tx, [collectAccount.id]);
        const collectedAccount = await tx.fundAccount.findUnique({ where: { id: collectAccount.id }, select: { isActive: true } });
        assert.equal(collectedAccount?.isActive, true);

        const selectedSet = new Set(selectedOrderIds);
        const allocationOrder = selectedOrderIds.length > 0
          ? [
              ...targetOrders.filter((order) => selectedSet.has(order.id)),
              ...targetOrders.filter((order) => !selectedSet.has(order.id)),
            ]
          : targetOrders;
        const plan = planFifoAllocations(
          allocationOrder.map((order) => ({ id: order.id, orderNo: order.orderNo, unpaidAmount: order.unpaidAmount })),
          payAmount,
        );

        const collectNo = `SKD-${suffix}-${Math.random().toString(36).slice(2, 6)}`;
        flowNos.push(collectNo);
        const flow = await tx.fundFlow.create({
          data: {
            flowNo: collectNo,
            flowType: 'CUSTOMER_RECEIPT',
            status: 'COMPLETED',
            direction: 'IN',
            accountId: collectAccount.id,
            amount: payAmount,
            receiptMode: plan.items.length > 0 ? 'BY_ORDER' : 'DIRECT',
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
        await tx.fundAccount.update({ where: { id: collectAccount.id }, data: { balance: { increment: payAmount } } });
        return { flow, plan };
      });

    const readCollectState = async () => {
      const orders = await db.salesOrder.findMany({ where: { id: { in: [so1.id, so2.id, so3.id] } }, orderBy: { orderDate: 'asc' } });
      const flows = await db.fundFlow.findMany({ where: { customerId: customer.id } });
      const allocations = await db.paymentAllocation.findMany({ where: { fundFlowId: { in: flows.map((flow) => flow.id) } } });
      return {
        unpaid: orders.map((order) => round2(Number(order.unpaidAmount))),
        statuses: orders.map((order) => order.status),
        debt: round2(Number((await db.customer.findUnique({ where: { id: customer.id }, select: { debtBalance: true } }))!.debtBalance)),
        balance: round2(Number((await db.fundAccount.findUnique({ where: { id: collectAccount.id }, select: { balance: true } }))!.balance)),
        flows: flows.length,
        allocatedTotal: round2(allocations.reduce((sum, row) => sum + Number(row.amount), 0)),
      };
    };

    const untouched = {
      unpaid: [100, 50, 30],
      statuses: ['COMPLETED', 'COMPLETED', 'COMPLETED'],
      debt: 180,
      balance: 500,
      flows: 0,
      allocatedTotal: 0,
    };

    // ---------------------------------------------------------------- 4. 窗口里指定单据被结清 → 拒绝，不静默核销其他单
    await assert.rejects(
      attemptCollect([so1.id, so2.id], 150, async (tx) => {
        // 模拟并发：另一笔收款在「读候选 → 加锁」之间把 SO-2 结清
        await tx.salesOrder.update({
          where: { id: so2.id },
          data: { receivedAmount: 50, unpaidAmount: 0, paymentStatus: 'PAID' },
        });
      }),
      /所选销售单不属于该客户、未完成或已结清/,
      '指定了 SO-2 但它已结清：必须抛错，不能只核销 SO-1',
    );
    assert.deepEqual(await readCollectState(), untouched, '拒绝后整笔回滚：单据、欠款、账户、流水全部原样');

    // ---------------------------------------------------------------- 5. 窗口里指定单据被作废 → 同样拒绝
    await assert.rejects(
      attemptCollect([so1.id, so3.id], 130, async (tx) => {
        await tx.salesOrder.update({ where: { id: so3.id }, data: { status: 'VOIDED' } });
      }),
      /所选销售单不属于该客户、未完成或已结清/,
    );
    assert.deepEqual(await readCollectState(), untouched, '作废同样整笔回滚');

    // ---------------------------------------------------------------- 6. 对照：指定单据仍可核销时照常放行
    const collected = await attemptCollect([so1.id], 100, async () => {});
    assert.deepEqual(collected.plan.items.map((item) => ({ orderId: item.orderId, amount: item.amount })), [{ orderId: so1.id, amount: 100 }]);
    assert.deepEqual(await readCollectState(), {
      unpaid: [0, 50, 30],
      statuses: ['COMPLETED', 'COMPLETED', 'COMPLETED'],
      debt: 80,
      balance: 600,
      flows: 1,
      allocatedTotal: 100,
    }, '指定 SO-1 收 100：SO-1 结清、欠款 180→80、账户 500→600，复查没有误拦');
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    const flowIds = (await db.fundFlow.findMany({ where: { flowNo: { in: flowNos } }, select: { id: true } })).map((flow) => flow.id);
    if (flowIds.length) await db.paymentAllocation.deleteMany({ where: { fundFlowId: { in: flowIds } } });
    if (salesOrderIds.length) await db.paymentAllocation.deleteMany({ where: { salesOrderId: { in: salesOrderIds } } });
    if (purchaseOrderIds.length) await db.paymentAllocation.deleteMany({ where: { purchaseOrderId: { in: purchaseOrderIds } } });
    if (flowIds.length) await db.fundFlow.deleteMany({ where: { id: { in: flowIds } } });
    if (salesOrderIds.length) await db.salesOrder.deleteMany({ where: { id: { in: salesOrderIds } } });
    if (purchaseOrderIds.length) await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } });
    if (accountIds.length) await db.fundAccount.deleteMany({ where: { id: { in: accountIds } } });
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } });

    const leftovers = {
      salesOrders: salesOrderIds.length ? await db.salesOrder.count({ where: { id: { in: salesOrderIds } } }) : 0,
      purchaseOrders: purchaseOrderIds.length ? await db.purchaseOrder.count({ where: { id: { in: purchaseOrderIds } } }) : 0,
      flows: await db.fundFlow.count({ where: { flowNo: { contains: suffix } } }),
      allocations: await db.paymentAllocation.count({ where: { fundFlow: { flowNo: { contains: suffix } } } }),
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
