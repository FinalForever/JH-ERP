import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.86 真库集成（PGlite / PostgreSQL）：采购退货 FIFO 冲抵过的进货单，改单与作废都必须被拦下
 *
 * 场景（与计划书同一组数字）：
 *   供应商 S 名下有两张进货单——旧单 B（¥500 未付，2026-12-01）、新单 A（¥500 已付，2026-12-05），
 *   供应商应付 = ¥500。对 A 退 ¥300 货：退款不出现金，按 FIFO 冲供应商应付，落到日期最早的未付单 B 上，
 *   写一条 `purchaseReturnDebtAllocation(return=A 的退货单, purchaseOrder=B, 300)`，于是
 *   B 的 payable/unpaid 500 → 200、供应商应付 500 → 200。
 *
 *   此时 B 的「应付」已经不是它自己明细算出来的数，而是被别人的退货单改过：
 *     · 改单 B → 必须被拒，且 B 的金额、明细、供应商应付一字不动；
 *     · 作废 B → 必须被拒，且 B 状态与供应商应付一字不动；
 *     · 作废 A 的退货单（B 回 500/500、供应商回 500）后，改单/作废 B → 放行且账实一致。
 *
 *   反向对照（同一走向，不带闸门 = 修复前）：改单 B 会把冲减抹平，供应商应付按「已被冲小的」unpaid 结算，
 *   同一笔 ¥300 被算了两遍；再去作废那张退货单，allocation 又补一次，B 与供应商合计虚增 ¥300。
 *
 * 说明：路由本身带登录态与权限，这里按路由内的同一顺序、同一组共享 helper 与同一段 SQL 在真实引擎上跑；
 * 闸门本身是生产代码 `src/lib/purchase-return-offset.ts`（两条路由调用的就是它），不是复制品。
 * 源码契约由 `tests/v2.1.86-purchase-return-offset-guards.test.ts` 钉住。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('采购退货 FIFO 冲抵过的进货单改单/作废被拦，作废退货单后放行（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { hasActivePurchaseReturnOffset, PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE } = await import('../src/lib/purchase-return-offset');
  const { round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2186${Date.now().toString(36)}`;
  const supplierIds: string[] = [];
  const productIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const returnIds: string[] = [];

  const paymentStatusOf = (payable: number, paid: number) =>
    paid <= 0 ? 'UNPAID' : paid + 0.005 >= payable ? 'PAID' : 'PARTIAL';

  const makeSupplier = async (label: string, payable: number) => {
    const supplier = await db.supplier.create({ data: { name: `冲抵供应商-${label}-${suffix}`, pinyin: '', payableBalance: payable } });
    supplierIds.push(supplier.id);
    return supplier;
  };

  const product = await db.product.create({
    data: {
      name: `冲抵商品-${suffix}`,
      pinyin: '',
      primaryUnit: '件',
      stockQty: 200,
      purchasePrice: 10,
      costPrice: 10,
      wholesalePrice: 15,
      retailPrice: 20,
    },
  });
  productIds.push(product.id);

  const makePurchase = async (options: {
    supplierId: string;
    supplierName: string;
    label: string;
    payable: number;
    paid: number;
    day: string;
    qty?: number;
  }) => {
    const qty = options.qty ?? options.payable / 10;
    const unpaid = round2(options.payable - options.paid);
    const order = await db.purchaseOrder.create({
      data: {
        orderNo: `JHC-${options.label}-${suffix}`,
        status: 'COMPLETED',
        orderDate: new Date(`${options.day}T04:00:00.000Z`),
        supplierId: options.supplierId,
        supplierName: options.supplierName,
        creatorId: 'v2186-tester',
        creatorName: '验收脚本',
        totalQty: qty,
        payableAmount: options.payable,
        paidAmount: options.paid,
        unpaidAmount: unpaid,
        paymentStatus: paymentStatusOf(options.payable, options.paid),
        items: {
          create: [{
            lineNo: 1,
            productId: product.id,
            productName: product.name,
            unit: '件',
            unitRate: 1,
            qty,
            unitPrice: 10,
            amount: options.payable,
          }],
        },
      },
      include: { items: true },
    });
    purchaseOrderIds.push(order.id);
    return order;
  };

  /**
   * 按 `POST /api/purchases/returns` 的同一顺序跑一次退货（无现金退款分支）：
   *   读来源单 → 读 FIFO 候选 → 按 id 升序锁齐 → 锁供应商 → 锁后复查候选集 → 锁来源明细
   *   → 校验可退数量 → 算应付冲减/现金退款 → 锁商品 → 建退货单与明细 → FIFO 冲应付并写分摊 → 减库存。
   */
  const createReturn = async (options: { sourceOrderId: string; qty: number; remark: string }) => {
    return db.$transaction(async (tx) => {
      const header = await tx.purchaseOrder.findUnique({ where: { id: options.sourceOrderId }, select: { supplierId: true } });
      assert.ok(header, '来源进货单必须存在');
      const candidateDebtOrders = await tx.purchaseOrder.findMany({
        where: { supplierId: header.supplierId, status: 'COMPLETED', unpaidAmount: { gt: 0 } },
        select: { id: true },
      });
      const purchaseOrderIdsToLock = [...new Set([options.sourceOrderId, ...candidateDebtOrders.map((order) => order.id)])].sort();
      for (const id of purchaseOrderIdsToLock) {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`;
      }
      const lockedOrderIds = new Set(purchaseOrderIdsToLock);
      const suppliers = await tx.$queryRaw<Array<{ id: string; payable_balance: number }>>`
        SELECT id, payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${header.supplierId} FOR UPDATE
      `;
      assert.equal(suppliers.length, 1, '供应商必须存在并已加锁');

      const debtOrders = await tx.purchaseOrder.findMany({
        where: { supplierId: header.supplierId, status: 'COMPLETED', unpaidAmount: { gt: 0 } },
        orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      assert.equal(debtOrders.every((order) => lockedOrderIds.has(order.id)), true, 'FIFO 候选集必须全部已加锁');

      const source = await tx.purchaseOrder.findUnique({ where: { id: options.sourceOrderId }, include: { items: true } });
      assert.ok(source && source.status === 'COMPLETED');
      const sourceItemIds = source.items.map((item) => item.id).sort();
      for (const id of sourceItemIds) {
        await tx.$queryRaw`SELECT id FROM purchase_order_items WHERE id = ${id} FOR UPDATE`;
      }
      const allReturns = await tx.purchaseReturn.findMany({
        where: { sourcePurchaseOrderId: source.id, status: { not: 'VOIDED' } },
        include: { items: true },
      });
      const returnedByItem = new Map<string, number>();
      for (const ret of allReturns) {
        for (const item of ret.items) {
          returnedByItem.set(item.sourcePurchaseOrderItemId, (returnedByItem.get(item.sourcePurchaseOrderItemId) || 0) + Number(item.qty));
        }
      }
      const lines = source.items.map((item) => {
        const qty = round2(options.qty);
        assert.ok(qty <= round2(Number(item.qty) - (returnedByItem.get(item.id) || 0)), '退货数量不得超过可退数量');
        return { source: item, qty, amount: round2(Number(item.unitPrice) * qty) };
      });
      const total = round2(lines.reduce((sum, line) => sum + line.amount, 0));
      const payable = Number(suppliers[0].payable_balance);
      const debtOffset = round2(Math.min(total, Math.max(0, payable)));
      const cashRefund = round2(total - debtOffset);
      assert.equal(cashRefund, 0, '本用例供应商应付足够，不产生现金退款');

      const productIdsToLock = [...new Set(lines.map((line) => line.source.productId))].sort();
      for (const id of productIdsToLock) {
        await tx.$queryRaw`SELECT id FROM products WHERE id = ${id} FOR UPDATE`;
      }

      const orderDate = new Date();
      const returnNo = `PDD-${suffix}-${Math.random().toString(36).slice(2, 8)}`;
      const created = await tx.purchaseReturn.create({
        data: {
          returnNo,
          idempotencyKey: `idem-${returnNo}`,
          requestHash: `hash-${returnNo}`,
          sourcePurchaseOrderId: source.id,
          supplierId: source.supplierId,
          orderDate,
          totalAmount: total,
          debtOffsetAmount: debtOffset,
          cashRefundAmount: cashRefund,
          status: 'COMPLETED',
          remark: options.remark,
          operatorName: '验收脚本',
          items: {
            create: lines.map((line) => ({
              sourcePurchaseOrderItemId: line.source.id,
              productId: line.source.productId,
              variantId: line.source.variantId,
              productName: line.source.productName,
              spec: line.source.spec,
              unit: line.source.unit,
              unitRate: line.source.unitRate,
              qty: line.qty,
              unitPrice: line.source.unitPrice,
              amount: line.amount,
            })),
          },
        },
      });
      returnIds.push(created.id);

      let remainingOffset = debtOffset;
      for (const debtOrder of debtOrders) {
        if (remainingOffset <= 0) break;
        const allocation = round2(Math.min(remainingOffset, Number(debtOrder.unpaidAmount)));
        if (allocation <= 0) continue;
        const unpaidAmount = round2(Number(debtOrder.unpaidAmount) - allocation);
        const payableAmount = round2(Number(debtOrder.payableAmount) - allocation);
        await tx.purchaseOrder.update({
          where: { id: debtOrder.id },
          data: { payableAmount, unpaidAmount, paymentStatus: paymentStatusOf(payableAmount, Number(debtOrder.paidAmount)) },
        });
        await tx.purchaseReturnDebtAllocation.create({ data: { returnId: created.id, purchaseOrderId: debtOrder.id, amount: allocation } });
        remainingOffset = round2(remainingOffset - allocation);
      }
      await tx.supplier.update({ where: { id: source.supplierId }, data: { payableBalance: { decrement: debtOffset } } });

      for (const line of lines) {
        const [row] = await tx.$queryRaw<Array<{ stock_qty: number }>>`
          SELECT stock_qty::float8 AS stock_qty FROM products WHERE id = ${line.source.productId}
        `;
        const beforeQty = Number(row.stock_qty || 0);
        const afterQty = round2(beforeQty - line.qty);
        await tx.product.update({ where: { id: line.source.productId }, data: { stockQty: afterQty } });
        await tx.inventoryLog.create({
          data: {
            productId: line.source.productId,
            changeQty: -line.qty,
            beforeQty,
            afterQty,
            unitCost: 0,
            bizType: 'PURCHASE_RETURN',
            bizId: created.id,
            bizNo: returnNo,
            operatorName: '验收脚本',
            remark: `采购退货 ${returnNo}`,
          },
        });
      }

      return tx.purchaseReturn.findUnique({ where: { id: created.id }, include: { items: true, allocations: true } });
    });
  };

  /** 按 `PATCH /api/purchases/returns/[id]` 的顺序作废退货单：锁单据/供应商/退货单 → 回补各单 → 回补供应商 → 置作废 */
  const voidReturn = async (returnId: string) => {
    return db.$transaction(async (tx) => {
      const header = await tx.purchaseReturn.findUnique({
        where: { id: returnId },
        select: { supplierId: true, sourcePurchaseOrderId: true, accountId: true },
      });
      assert.ok(header);
      const allocationHeaders = await tx.purchaseReturnDebtAllocation.findMany({ where: { returnId }, select: { purchaseOrderId: true } });
      const ids = [...new Set([header.sourcePurchaseOrderId, ...allocationHeaders.map((row) => row.purchaseOrderId)])].sort();
      for (const id of ids) {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`;
      }
      await tx.$queryRaw`SELECT id FROM suppliers WHERE id = ${header.supplierId} FOR UPDATE`;
      await tx.$queryRaw`SELECT id FROM purchase_returns WHERE id = ${returnId} FOR UPDATE`;
      const order = await tx.purchaseReturn.findUnique({ where: { id: returnId }, include: { items: true, allocations: true } });
      assert.ok(order && order.status !== 'VOIDED');

      for (const allocation of order.allocations) {
        const purchaseOrder = await tx.purchaseOrder.findUnique({
          where: { id: allocation.purchaseOrderId },
          select: { payableAmount: true, paidAmount: true, unpaidAmount: true },
        });
        assert.ok(purchaseOrder);
        const payableAmount = round2(Number(purchaseOrder.payableAmount) + Number(allocation.amount));
        const unpaidAmount = round2(Number(purchaseOrder.unpaidAmount) + Number(allocation.amount));
        await tx.purchaseOrder.update({
          where: { id: allocation.purchaseOrderId },
          data: { payableAmount, unpaidAmount, paymentStatus: paymentStatusOf(payableAmount, Number(purchaseOrder.paidAmount)) },
        });
      }
      await tx.supplier.update({ where: { id: order.supplierId }, data: { payableBalance: { increment: order.debtOffsetAmount } } });
      for (const item of order.items) {
        const [row] = await tx.$queryRaw<Array<{ stock_qty: number }>>`
          SELECT stock_qty::float8 AS stock_qty FROM products WHERE id = ${item.productId}
        `;
        const beforeQty = Number(row.stock_qty || 0);
        const afterQty = round2(beforeQty + Number(item.qty) * Number(item.unitRate));
        await tx.product.update({ where: { id: item.productId }, data: { stockQty: afterQty } });
      }
      return tx.purchaseReturn.update({ where: { id: returnId }, data: { status: 'VOIDED', voidedAt: new Date() } });
    });
  };

  /**
   * 按 `PUT /api/purchases/[id]` 的闸门段 + 应付重算段改单：
   *   行锁 → 持锁重读 → 已作废/有效退货/按单付款核销三条旧校验 → **冲抵闸门** → 回滚旧应付 → 重算并落库。
   * `guard: false` 复现修复前的写法（没有冲抵闸门）。
   */
  const attemptEdit = async (options: { orderId: string; items: Array<{ qty: number; unitPrice: number }>; guard: boolean }) => {
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${options.orderId} FOR UPDATE`;
      const existing = await tx.purchaseOrder.findUnique({ where: { id: options.orderId }, include: { items: true } });
      assert.ok(existing);
      if (existing.status === 'VOIDED') throw new Error('已作废的进货单不可修改');
      if (await tx.purchaseReturn.count({ where: { sourcePurchaseOrderId: existing.id, status: { not: 'VOIDED' } } })) {
        throw new Error('该进货单已有有效退货，不能修改');
      }
      if (options.guard && (await hasActivePurchaseReturnOffset(tx, existing.id))) {
        throw new Error(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE);
      }
      const oldUnpaid = round2(Number(existing.unpaidAmount));
      if (oldUnpaid > 0) {
        await tx.supplier.update({ where: { id: existing.supplierId }, data: { payableBalance: { decrement: oldUnpaid } } });
      }
      const itemsData = options.items.map((row, index) => ({
        lineNo: index + 1,
        productId: product.id,
        productName: product.name,
        unit: '件',
        unitRate: 1,
        qty: round2(row.qty),
        unitPrice: round2(row.unitPrice),
        amount: round2(row.qty * row.unitPrice),
      }));
      const payableAmount = round2(itemsData.reduce((sum, row) => sum + row.amount, 0));
      const paidAmount = round2(Number(existing.paidAmount));
      assert.ok(paidAmount <= payableAmount + 0.005, '实付金额不能超过进货单应付金额');
      const unpaidAmount = round2(Math.max(0, payableAmount - paidAmount));
      await tx.purchaseOrderItem.deleteMany({ where: { orderId: existing.id } });
      const saved = await tx.purchaseOrder.update({
        where: { id: existing.id },
        data: {
          totalQty: round2(itemsData.reduce((sum, row) => sum + row.qty, 0)),
          payableAmount,
          unpaidAmount,
          paymentStatus: paymentStatusOf(payableAmount, paidAmount),
          remark: '验收：改单',
          items: { create: itemsData },
        },
      });
      if (unpaidAmount > 0) {
        await tx.supplier.update({ where: { id: existing.supplierId }, data: { payableBalance: { increment: unpaidAmount } } });
      }
      return saved;
    });
  };

  /** 按 `PATCH /api/purchases/[id]` 的闸门段 + 作废段：行锁 → 旧校验 → **冲抵闸门** → 回滚库存/应付 → 置作废 */
  const attemptVoid = async (options: { orderId: string; guard: boolean }) => {
    return db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${options.orderId} FOR UPDATE`;
      const existing = await tx.purchaseOrder.findUnique({ where: { id: options.orderId }, include: { items: true } });
      assert.ok(existing);
      if (existing.status === 'VOIDED') throw new Error('该进货单已作废');
      if (await tx.purchaseReturn.count({ where: { sourcePurchaseOrderId: existing.id, status: { not: 'VOIDED' } } })) {
        throw new Error('该进货单已有有效退货，不能作废');
      }
      if (options.guard && (await hasActivePurchaseReturnOffset(tx, existing.id))) {
        throw new Error(PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE);
      }
      for (const item of existing.items) {
        const [row] = await tx.$queryRaw<Array<{ stock_qty: number }>>`
          SELECT stock_qty::float8 AS stock_qty FROM products WHERE id = ${item.productId}
        `;
        const beforeQty = Number(row.stock_qty || 0);
        const afterQty = round2(beforeQty - round2(Number(item.qty) * Number(item.unitRate)));
        assert.ok(afterQty >= 0, '商品库存不足，不能作废进货单');
        await tx.product.update({ where: { id: item.productId }, data: { stockQty: afterQty } });
      }
      const oldUnpaid = round2(Number(existing.unpaidAmount));
      if (oldUnpaid > 0) {
        await tx.supplier.update({ where: { id: existing.supplierId }, data: { payableBalance: { decrement: oldUnpaid } } });
      }
      return tx.purchaseOrder.update({ where: { id: existing.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
    });
  };

  const readOrder = async (id: string) => {
    const row = await db.purchaseOrder.findUnique({ where: { id }, include: { items: { orderBy: { lineNo: 'asc' } } } });
    assert.ok(row);
    return {
      status: row.status,
      payable: round2(Number(row.payableAmount)),
      unpaid: round2(Number(row.unpaidAmount)),
      paid: round2(Number(row.paidAmount)),
      lines: row.items.map((item) => ({ qty: round2(Number(item.qty)), amount: round2(Number(item.amount)) })),
    };
  };
  const readSupplier = async (id: string) => {
    const row = await db.supplier.findUnique({ where: { id } });
    assert.ok(row);
    return round2(Number(row.payableBalance));
  };
  const offsetState = async (purchaseOrderId: string) =>
    db.$transaction((tx) => hasActivePurchaseReturnOffset(tx, purchaseOrderId));
  /** 供应商应付 = 名下所有有效进货单的未付合计（单据侧口径），用来对账 */
  const ordersUnpaidTotal = async (supplierId: string) => {
    const rows = await db.purchaseOrder.findMany({ where: { supplierId, status: 'COMPLETED' }, select: { unpaidAmount: true } });
    return round2(rows.reduce((sum, row) => sum + Number(row.unpaidAmount), 0));
  };

  try {
    // ================================================================ 建场景：B 旧单未付 500，A 新单已付 500
    const supplier = await makeSupplier('S', 500);
    const orderB = await makePurchase({ supplierId: supplier.id, supplierName: supplier.name, label: 'B', payable: 500, paid: 0, day: '2026-12-01', qty: 50 });
    const orderA = await makePurchase({ supplierId: supplier.id, supplierName: supplier.name, label: 'A', payable: 500, paid: 500, day: '2026-12-05', qty: 50 });

    assert.deepEqual(await readOrder(orderB.id), { status: 'COMPLETED', payable: 500, unpaid: 500, paid: 0, lines: [{ qty: 50, amount: 500 }] });
    assert.equal(await readSupplier(supplier.id), 500);

    // ================================================================ 对 A 退 300 → FIFO 冲到 B
    const purchaseReturn = await createReturn({ sourceOrderId: orderA.id, qty: 30, remark: '验收：退回残次品' });
    assert.ok(purchaseReturn);
    assert.equal(round2(Number(purchaseReturn.totalAmount)), 300);
    assert.equal(round2(Number(purchaseReturn.debtOffsetAmount)), 300);
    assert.equal(round2(Number(purchaseReturn.cashRefundAmount)), 0);
    assert.deepEqual(
      purchaseReturn.allocations.map((row) => ({ purchaseOrderId: row.purchaseOrderId, amount: round2(Number(row.amount)) })),
      [{ purchaseOrderId: orderB.id, amount: 300 }],
      '¥300 按 FIFO 落到日期最早的未付单 B（不是来源单 A）',
    );
    assert.deepEqual(await readOrder(orderB.id), { status: 'COMPLETED', payable: 200, unpaid: 200, paid: 0, lines: [{ qty: 50, amount: 500 }] }, 'B 的应付 500 → 200（明细行没变）');
    assert.deepEqual(await readOrder(orderA.id), { status: 'COMPLETED', payable: 500, unpaid: 0, paid: 500, lines: [{ qty: 50, amount: 500 }] }, 'A 自身未被冲账');
    assert.equal(await readSupplier(supplier.id), 200, '供应商应付 500 → 200');
    assert.equal(await offsetState(orderB.id), true, 'B 身上确实挂着有效退货单的冲抵分摊');
    assert.equal(await offsetState(orderA.id), false, 'A 只是退货来源，不是冲抵对象');

    // ================================================================ 1. 改单 B → 拒绝，账实一字不动
    await assert.rejects(
      attemptEdit({ orderId: orderB.id, items: [{ qty: 40, unitPrice: 10 }], guard: true }),
      (error: Error) => error.message === PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE,
      '已被冲抵的进货单改单必须被灵门拦下，并给出下一步提示',
    );
    assert.deepEqual(await readOrder(orderB.id), { status: 'COMPLETED', payable: 200, unpaid: 200, paid: 0, lines: [{ qty: 50, amount: 500 }] }, '改单被拒后 B 的金额与明细保持原样');
    assert.equal(await readSupplier(supplier.id), 200, '改单被拒后供应商应付保持原样');
    assert.deepEqual(await ordersUnpaidTotal(supplier.id), 200, '单据侧未付合计仍为 200，与供应商应付一致');

    // ================================================================ 2. 作废 B → 拒绝，状态与应付不动
    await assert.rejects(
      attemptVoid({ orderId: orderB.id, guard: true }),
      (error: Error) => error.message === PURCHASE_RETURN_OFFSET_BLOCKED_MESSAGE,
      '已被冲抵的进货单作废必须被闸门拦下',
    );
    assert.deepEqual(await readOrder(orderB.id), { status: 'COMPLETED', payable: 200, unpaid: 200, paid: 0, lines: [{ qty: 50, amount: 500 }] }, '作废被拒后 B 仍为 COMPLETED 且金额不变');
    assert.equal(await readSupplier(supplier.id), 200, '作废被拒后供应商应付保持原样');

    // ================================================================ 3. 未被冲抵的单据不受误拦（另一个供应商，不影响 S 的对账数字）
    const otherSupplier = await makeSupplier('D', 0);
    const orderC = await makePurchase({ supplierId: otherSupplier.id, supplierName: otherSupplier.name, label: 'C', payable: 100, paid: 100, day: '2026-12-06', qty: 10 });
    assert.equal(await offsetState(orderC.id), false);
    const editedC = await attemptEdit({ orderId: orderC.id, items: [{ qty: 12, unitPrice: 10 }], guard: true });
    assert.equal(round2(Number(editedC.payableAmount)), 120, '未被冲抵的单据照常可改（闸门不是一律封死）');
    assert.equal(round2(Number(editedC.unpaidAmount)), 20);
    assert.equal(await readSupplier(otherSupplier.id), 20, '另一供应商应付 = 新明细差额');

    // ================================================================ 4. 作废退货单 → B 与供应商恢复，分摊行仍在但已失效
    const voidedReturn = await voidReturn(purchaseReturn.id);
    assert.equal(voidedReturn.status, 'VOIDED');
    assert.deepEqual(await readOrder(orderB.id), { status: 'COMPLETED', payable: 500, unpaid: 500, paid: 0, lines: [{ qty: 50, amount: 500 }] }, '作废退货单后 B 恢复 500/500');
    assert.equal(await readSupplier(supplier.id), 500, '供应商应付恢复 500');
    assert.equal(
      await db.purchaseReturnDebtAllocation.count({ where: { purchaseOrderId: orderB.id } }),
      1,
      '作废退货单不会删掉分摊行（靠状态区分），所以闸门必须按 return.status 过滤',
    );
    assert.equal(await offsetState(orderB.id), false, '已作废退货单的分摊不阻拦改单/作废');

    // ================================================================ 5. 现在改单 B → 放行，账实一致
    const editedB = await attemptEdit({ orderId: orderB.id, items: [{ qty: 40, unitPrice: 10 }], guard: true });
    assert.equal(round2(Number(editedB.payableAmount)), 400);
    assert.equal(round2(Number(editedB.unpaidAmount)), 400);
    assert.deepEqual(await readOrder(orderB.id), { status: 'COMPLETED', payable: 400, unpaid: 400, paid: 0, lines: [{ qty: 40, amount: 400 }] });
    assert.equal(await readSupplier(supplier.id), 400, '供应商应付 500 → 400（按新明细差额回补，没有被冲减抹平）');
    assert.equal(await ordersUnpaidTotal(supplier.id), 400, '单据侧未付合计与供应商应付一致');

    // ================================================================ 6. 作废 B → 放行，供应商应付回到 0
    const voidedB = await attemptVoid({ orderId: orderB.id, guard: true });
    assert.equal(voidedB.status, 'VOIDED');
    assert.equal(await readSupplier(supplier.id), 0, '作废 B 回减 400，供应商应付归零');
    assert.equal(await ordersUnpaidTotal(supplier.id), 0, '已作废单据不计入未付合计');

    // ================================================================ 7. 反向对照：没有闸门的旧写法（同一走向）
    const reverseSupplier = await makeSupplier('R', 500);
    const reverseB = await makePurchase({ supplierId: reverseSupplier.id, supplierName: reverseSupplier.name, label: 'R-B', payable: 500, paid: 0, day: '2026-12-01', qty: 50 });
    const reverseA = await makePurchase({ supplierId: reverseSupplier.id, supplierName: reverseSupplier.name, label: 'R-A', payable: 500, paid: 500, day: '2026-12-05', qty: 50 });
    const reverseReturn = await createReturn({ sourceOrderId: reverseA.id, qty: 30, remark: '验收：反向对照' });
    assert.ok(reverseReturn);
    assert.deepEqual(await readOrder(reverseB.id), { status: 'COMPLETED', payable: 200, unpaid: 200, paid: 0, lines: [{ qty: 50, amount: 500 }] });
    assert.equal(await readSupplier(reverseSupplier.id), 200);

    // 旧代码：改单直接把 payable/unpaid 重算成 400/400，供应商按「已被冲小的」200 回滚再加 400
    const oldEdit = await attemptEdit({ orderId: reverseB.id, items: [{ qty: 40, unitPrice: 10 }], guard: false });
    assert.equal(round2(Number(oldEdit.payableAmount)), 400, '旧代码改单成功（没有任何提示）');
    assert.equal(await readSupplier(reverseSupplier.id), 400, '旧代码把供应商应付写成 400——退货那 ¥300 的冲减被抹平了，实际只该欠 100');
    assert.equal(
      await db.purchaseReturnDebtAllocation.count({ where: { returnId: reverseReturn.id, purchaseOrderId: reverseB.id } }),
      1,
      '而指向 B 的 ¥300 分摊还挂着',
    );

    // 旧代码：作废那张退货单 → 分摊再补一次，B 与供应商同时虚增 ¥300
    await voidReturn(reverseReturn.id);
    assert.deepEqual(await readOrder(reverseB.id), { status: 'COMPLETED', payable: 700, unpaid: 700, paid: 0, lines: [{ qty: 40, amount: 400 }] }, '旧代码：B 变 700，比真实的 400 多出 300');
    assert.equal(await readSupplier(reverseSupplier.id), 700, '旧代码：供应商应付 700，比真实的 400 多出 300（同一笔 ¥300 被算两遍）');
    assert.equal(
      round2(await ordersUnpaidTotal(reverseSupplier.id) - 400),
      300,
      `反向对照：单据侧未付合计比真实的 ¥400 虚增 ¥${round2(await ordersUnpaidTotal(reverseSupplier.id) - 400)}`,
    );

    // 新代码下这组数据在第一步就被拦，走不到「改单 → 作废退货单」这条虚增路径；
    // 而退货单已作废后闸门应当放行（否则会把正常改单也一并封死）——这一点已在第 5 步验证。
    assert.equal(await offsetState(reverseB.id), false, '已作废的退货单不再阻挡改单（此处仅确认闸门口径，不再重复改单）');
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    if (returnIds.length) {
      await db.purchaseReturnDebtAllocation.deleteMany({ where: { returnId: { in: returnIds } } });
      await db.purchaseReturnItem.deleteMany({ where: { returnId: { in: returnIds } } });
      await db.purchaseReturn.deleteMany({ where: { id: { in: returnIds } } });
    }
    if (purchaseOrderIds.length) {
      await db.purchaseOrderItem.deleteMany({ where: { orderId: { in: purchaseOrderIds } } });
      await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } });
    }
    if (productIds.length) {
      await db.inventoryLog.deleteMany({ where: { productId: { in: productIds } } });
      await db.productVariant.deleteMany({ where: { productId: { in: productIds } } });
      await db.product.deleteMany({ where: { id: { in: productIds } } });
    }
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });

    const leftovers = {
      returns: returnIds.length ? await db.purchaseReturn.count({ where: { id: { in: returnIds } } }) : 0,
      returnItems: await db.purchaseReturnItem.count({ where: { return: { returnNo: { contains: suffix } } } }),
      allocations: await db.purchaseReturnDebtAllocation.count({ where: { return: { returnNo: { contains: suffix } } } }),
      purchaseOrders: purchaseOrderIds.length ? await db.purchaseOrder.count({ where: { id: { in: purchaseOrderIds } } }) : 0,
      purchaseItems: await db.purchaseOrderItem.count({ where: { productId: { in: productIds } } }),
      products: productIds.length ? await db.product.count({ where: { id: { in: productIds } } }) : 0,
      suppliers: supplierIds.length ? await db.supplier.count({ where: { id: { in: supplierIds } } }) : 0,
      inventoryLogs: await db.inventoryLog.count({ where: { productId: { in: productIds } } }),
    };
    assert.deepEqual(
      leftovers,
      { returns: 0, returnItems: 0, allocations: 0, purchaseOrders: 0, purchaseItems: 0, products: 0, suppliers: 0, inventoryLogs: 0 },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});
