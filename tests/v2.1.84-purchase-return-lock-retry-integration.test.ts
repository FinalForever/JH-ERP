import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.84 真库集成（PGlite / PostgreSQL）：
 *
 *  1. `POST /api/purchases/returns` 的锁覆盖复查（本次修复的核心）：
 *     「读候选 → 按 id 升序锁齐 → 锁供应商」之后重查 FIFO 候选集。若窗口里有并发提交的未付进货单，
 *     它不在已锁集合里，事务必须抛 `AllocationRetryError` 放弃本次、由 `withAllocationRetry` 重跑；
 *     重跑后新单进入候选集、被锁上，冲应付按 FIFO 落到它身上，账实一致。
 *     反向对照：同一走向但不复查的旧代码会把钱冲到一张从未加锁的 `purchase_orders` 行上
 *     （正是「持供应商锁反向抢单据锁」的死锁来源）。
 *  2. 幂等快路径脱敏：从真库里读回 `purchase_return`（含 `unit_price` 的 Decimal），
 *     经 `serializeForRole(..., PURCHASE_SERIALIZATION_OPTIONS)` 后员工看不到进货单价与备注。
 *
 * 说明：路由本身带登录态与权限，这里按路由内的同一顺序、同一组共享 helper
 * （`withAllocationRetry` / `AllocationRetryError` / 行锁 SQL）在真实引擎上跑；
 * 源码契约由 `tests/v2.1.84-lock-order-and-return-guards.test.ts` 钉住。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('采购退货候选集并发新增触发重查重试 + 幂等快路径脱敏（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { AllocationRetryError, withAllocationRetry } = await import('../src/lib/payment-allocation');
  const { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } = await import('../src/lib/security');
  const { UserRole } = await import('../src/generated/prisma/enums');
  const { round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2184${Date.now().toString(36)}`;
  const supplierIds: string[] = [];
  const productIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const returnIds: string[] = [];

  const makeSupplier = async (label: string, payable: number) => {
    const supplier = await db.supplier.create({ data: { name: `退货供应商-${label}-${suffix}`, pinyin: '', payableBalance: payable } });
    supplierIds.push(supplier.id);
    return supplier;
  };

  const product = await db.product.create({
    data: {
      name: `退货商品-${suffix}`,
      pinyin: '',
      primaryUnit: '件',
      stockQty: 100,
      purchasePrice: 20,
      costPrice: 20,
      wholesalePrice: 30,
      retailPrice: 40,
    },
  });
  productIds.push(product.id);

  const makePurchase = async (
    supplierId: string,
    supplierName: string,
    label: string,
    payable: number,
    paid: number,
    day: string,
  ) => {
    const unpaid = round2(payable - paid);
    const order = await db.purchaseOrder.create({
      data: {
        orderNo: `JHD-${label}-${suffix}`,
        status: 'COMPLETED',
        orderDate: new Date(`${day}T04:00:00.000Z`),
        supplierId,
        supplierName,
        creatorId: 'v2184-tester',
        creatorName: '验收脚本',
        totalQty: 10,
        payableAmount: payable,
        paidAmount: paid,
        unpaidAmount: unpaid,
        paymentStatus: unpaid <= 0 ? 'PAID' : paid > 0 ? 'PARTIAL' : 'UNPAID',
        items: {
          create: [{
            lineNo: 1,
            productId: product.id,
            productName: product.name,
            unit: '件',
            unitRate: 1,
            qty: 10,
            unitPrice: 10,
            amount: 100,
          }],
        },
      },
      include: { items: true },
    });
    purchaseOrderIds.push(order.id);
    return order;
  };

  /**
   * 按 `POST /api/purchases/returns` 的同一顺序跑一次退货：
   *   读来源单 → 读 FIFO 候选 → 按 id 升序锁齐 → 锁供应商 → 重查候选集并复查
   *   → 锁来源明细 → 校验可退数量 → 算应付/退款 → 锁商品 → 建退货单 → FIFO 冲应付 → 减库存。
   *
   * `staleCandidateExclude` 模拟真并发下的可见性时序：那张单已 committed，但「读候选」发生得更早，
   * 当时的快照里还没有它（READ COMMITTED 下后续语句的 it 可见）。PGlite 是单连接，无法在同一事务外
   * 真实并发提交，所以把它从**第一次尝试的候选查询**里排掉——对复查来说效果与「读候选后才提交」一致。
   *
   * `recheck: false` 复现修复前的写法（不复查、不重试）。
   */
  const simulateReturn = async (options: {
    sourceOrderId: string;
    qty: number;
    staleCandidateExclude?: string;
    recheck?: boolean;
  }) => {
    const state = { attempts: 0, lockedOrderIds: [] as string[], allocatedTo: [] as string[] };
    const run = () =>
      db.$transaction(async (tx) => {
        state.attempts += 1;
        state.allocatedTo = [];
        const header = await tx.purchaseOrder.findUnique({ where: { id: options.sourceOrderId }, select: { supplierId: true } });
        assert.ok(header, '来源进货单必须存在');
        const staleId = state.attempts === 1 ? options.staleCandidateExclude : undefined;
        const candidateDebtOrders = await tx.purchaseOrder.findMany({
          where: {
            supplierId: header.supplierId,
            status: 'COMPLETED',
            unpaidAmount: { gt: 0 },
            ...(staleId ? { id: { not: staleId } } : {}),
          },
          select: { id: true },
        });
        const purchaseOrderIds = [...new Set([options.sourceOrderId, ...candidateDebtOrders.map((order) => order.id)])].sort();
        for (const id of purchaseOrderIds) {
          await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${id} FOR UPDATE`;
        }
        state.lockedOrderIds = [...purchaseOrderIds];
        const lockedOrderIds = new Set(purchaseOrderIds);

        const suppliers = await tx.$queryRaw<Array<{ id: string; payable_balance: number }>>`
          SELECT id, payable_balance::float8 AS payable_balance FROM suppliers WHERE id = ${header.supplierId} FOR UPDATE
        `;
        assert.equal(suppliers.length, 1, '供应商必须存在并已加锁');

        const debtOrders = await tx.purchaseOrder.findMany({
          where: { supplierId: header.supplierId, status: 'COMPLETED', unpaidAmount: { gt: 0 } },
          orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
        });
        if (options.recheck !== false && debtOrders.some((order) => !lockedOrderIds.has(order.id))) {
          throw new AllocationRetryError();
        }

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
          if (qty > round2(Number(item.qty) - (returnedByItem.get(item.id) || 0))) {
            throw new Error(`商品“${item.productName}”退货数量超过可退数量`);
          }
          return { source: item, qty, amount: round2(Number(item.unitPrice) * qty) };
        });
        const total = round2(lines.reduce((sum, line) => sum + line.amount, 0));
        const payable = Number(suppliers[0].payable_balance);
        const debtOffset = round2(Math.min(total, Math.max(0, payable)));
        const cashRefund = round2(total - debtOffset);
        assert.equal(cashRefund, 0, '本用例应付余额足够，不产生现金退款');

        const productIdsToLock = [...new Set(lines.map((line) => line.source.productId))].sort();
        for (const id of productIdsToLock) {
          await tx.$queryRaw`SELECT id FROM products WHERE id = ${id} FOR UPDATE`;
        }

        const orderDate = new Date();
        const returnNo = `PDD-${suffix}-${Math.random().toString(36).slice(2, 6)}`;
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
            remark: '验收：退回残次品',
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
            data: { payableAmount, unpaidAmount, paymentStatus: payableAmount <= Number(debtOrder.paidAmount) ? 'PAID' : Number(debtOrder.paidAmount) > 0 ? 'PARTIAL' : 'UNPAID' },
          });
          await tx.purchaseReturnDebtAllocation.create({ data: { returnId: created.id, purchaseOrderId: debtOrder.id, amount: allocation } });
          state.allocatedTo.push(debtOrder.id);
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

    const order = options.recheck === false ? await run() : await withAllocationRetry(run);
    return { order, ...state };
  };

  const readOrder = async (id: string) => {
    const row = await db.purchaseOrder.findUnique({ where: { id } });
    assert.ok(row);
    return { unpaid: round2(Number(row.unpaidAmount)), payable: round2(Number(row.payableAmount)) };
  };
  const readSupplier = async (id: string) => {
    const row = await db.supplier.findUnique({ where: { id } });
    assert.ok(row);
    return round2(Number(row.payableBalance));
  };

  try {
    // ================================================================ A. 窗口里新增未付进货单 → 复查触发重跑
    const supplierA = await makeSupplier('A', 300);
    const sourceA = await makePurchase(supplierA.id, supplierA.name, 'A-S', 100, 0, '2026-12-05');
    const existingDebtA = await makePurchase(supplierA.id, supplierA.name, 'A-2', 60, 0, '2026-12-04');
    const newOrderA = await makePurchase(supplierA.id, supplierA.name, 'A-3', 80, 0, '2026-12-01');

    const fixed = await simulateReturn({
      sourceOrderId: sourceA.id,
      qty: 5, // 5 × 10 = 50
      // 「读候选」发生在它提交之前（当时没有它），「锁后重查」才看到它
      staleCandidateExclude: newOrderA.id,
    });

    assert.equal(fixed.attempts, 2, '候选集变大必须整笔重跑一次：第一次复查抛 AllocationRetryError，第二次才拿干净的单向加锁');
    assert.equal(
      fixed.lockedOrderIds.includes(newOrderA.id),
      true,
      '重跑后的第二次加锁必须包含「读候选」后才出现的单据',
    );
    assert.deepEqual(
      fixed.allocatedTo,
      [newOrderA.id],
      '按 FIFO（日期最早）冲的是新单，且它已在锁集合内',
    );
    assert.deepEqual(await readOrder(newOrderA.id), { unpaid: 30, payable: 30 }, '新单应付 80 → 30');
    assert.deepEqual(await readOrder(existingDebtA.id), { unpaid: 60, payable: 60 }, '排在后面的欠款单不动');
    assert.deepEqual(await readOrder(sourceA.id), { unpaid: 100, payable: 100 }, '来源单未被冲账');
    assert.equal(await readSupplier(supplierA.id), 250, '供应商应付 300 → 250');

    const returnedA = fixed.order;
    assert.ok(returnedA);
    assert.equal(round2(Number(returnedA.totalAmount)), 50);
    assert.equal(round2(Number(returnedA.debtOffsetAmount)), 50);
    assert.equal(round2(Number(returnedA.cashRefundAmount)), 0);
    assert.equal(returnedA.allocations.length, 1);
    assert.equal(
      round2(Number((await db.product.findUnique({ where: { id: product.id } }))!.stockQty)),
      95,
      '退货 5 件后库存 100 → 95',
    );

    // ================================================================ B. 同一走向、不复查的旧写法（反向对照）
    const supplierD = await makeSupplier('D', 300);
    const sourceD = await makePurchase(supplierD.id, supplierD.name, 'D-S', 100, 0, '2026-12-05');
    await makePurchase(supplierD.id, supplierD.name, 'D-2', 60, 0, '2026-12-04');
    const newOrderD = await makePurchase(supplierD.id, supplierD.name, 'D-3', 80, 0, '2026-12-01');

    const defective = await simulateReturn({
      sourceOrderId: sourceD.id,
      qty: 5,
      recheck: false,
      staleCandidateExclude: newOrderD.id,
    });

    assert.equal(defective.attempts, 1, '旧写法治不了候选集变化：既不复查也不重跑');
    assert.equal(defective.lockedOrderIds.includes(newOrderD.id), false, '旧写法加锁集合里本来没有这张后出现的单');
    assert.deepEqual(defective.allocatedTo, [newOrderD.id], '旧写法照样把钱冲给未加锁的 purchase_orders 行——正是 AB/BA 死锁来源');

    // ================================================================ C. 对照：候选集没变化 → 复查不误拦
    const supplierB = await makeSupplier('B', 300);
    const sourceB = await makePurchase(supplierB.id, supplierB.name, 'B-S', 100, 0, '2026-12-05');
    const debtB = await makePurchase(supplierB.id, supplierB.name, 'B-2', 60, 0, '2026-12-04');

    const clean = await simulateReturn({ sourceOrderId: sourceB.id, qty: 5 });
    assert.equal(clean.attempts, 1, '候选集没变化时不许重跑');
    assert.deepEqual(clean.allocatedTo, [debtB.id], '按日期 FIFO 冲最早那张欠款单');
    assert.deepEqual(await readOrder(debtB.id), { unpaid: 10, payable: 10 }, '欠款单 60 → 10');
    assert.equal(await readSupplier(supplierB.id), 250);

    // ================================================================ D. 幂等快路径脱敏（真库记录）
    const replayedRow = await db.purchaseReturn.findUnique({
      where: { id: clean.order!.id },
      include: { items: true, allocations: true },
    });
    assert.ok(replayedRow);
    assert.equal(Number(replayedRow.items[0].unitPrice), 10, '库里确实存着进货单价（Decimal）');

    const staffResponse = serializeForRole({ order: replayedRow, replayed: true }, UserRole.STAFF, {}, PURCHASE_SERIALIZATION_OPTIONS);
    const rawFastPath = JSON.parse(JSON.stringify(replayedRow)) as { items: Array<Record<string, unknown>>; remark?: string };
    assert.equal('unitPrice' in rawFastPath.items[0], true, '未脱敏的旧快路径会把 unitPrice 原样回传');
    assert.equal('unitPrice' in (staffResponse.order.items[0] as unknown as Record<string, unknown>), false, '脱敏后的重放响应不含进货单价');
    assert.equal('remark' in (staffResponse.order as unknown as Record<string, unknown>), false, '脱敏后的重放响应不含备注');
    assert.equal(
      JSON.stringify(staffResponse).includes('验收：退回残次品'),
      false,
      '响应体里不得残留备注原文',
    );

    const adminResponse = serializeForRole({ order: replayedRow, replayed: true }, UserRole.ADMIN, {}, PURCHASE_SERIALIZATION_OPTIONS);
    assert.equal(Number(adminResponse.order.items[0].unitPrice), 10, '管理员仍能看到进货单价（脱敏只针对员工）');
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    if (returnIds.length) {
      await db.purchaseReturnDebtAllocation.deleteMany({ where: { returnId: { in: returnIds } } });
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
      stockQty: productIds.length ? round2(Number((await db.product.findUnique({ where: { id: productIds[0] } }))?.stockQty ?? 0)) : 0,
    };
    assert.deepEqual(
      leftovers,
      { returns: 0, returnItems: 0, allocations: 0, purchaseOrders: 0, purchaseItems: 0, products: 0, suppliers: 0, inventoryLogs: 0, stockQty: 0 },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});
