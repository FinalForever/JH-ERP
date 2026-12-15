import assert from 'node:assert/strict';
import test from 'node:test';
import ExcelJS from 'exceljs';

/**
 * v2.1.87 真库集成（PGlite / PostgreSQL）：供应商对账补上采购退货、跨期不再回溯篡改历史应付
 *
 * 场景 A（计划书同一组数字，跨月退货）：
 *   三月 10 日给供应商 S 进货 B：100 件 × ¥10 = ¥1,000，一分未付 → 应付 ¥1,000。
 *   四月 5 日进货 A：60 件 × ¥10 = ¥600，随单付清 → 应付不变。
 *   四月 20 日对 A 退 30 件（¥300），退款不出现金，按 FIFO 冲最早未付单 B → B 的 payable/unpaid 1,000 → 700，
 *   供应商应付 1,000 → 700。
 *   然后回看：
 *     · 三月对账单：期初 ¥0、本期 ¥1,000、期末 ¥1,000；B 行应付 ¥1,000 与明细商品合计（¥1,000）平账。
 *     · 四月对账单：期初 ¥1,000、本期 −¥300、期末 ¥700；含「采购退货单」一行（应付 −300、实付 0、欠款 −300）
 *       + 退货商品明细；A 行 600/600/0。
 *     · 汇总接口（`loadSupplierDebtMovements`）在同一区间给出与明细完全相同的期初/本期/累计，且累计 = 供应商应付余额。
 *     · 导出 Excel：真实对账单数据进同一份渲染代码，采购退货单行与负数金额原样落地。
 *
 * 场景 B（无单据期初应付 + 现金退款组合）：
 *   供应商 T 只有期初应付 ¥200（没有任何单据）；五月 5 日进货 C ¥100 随单付清；
 *   五月 10 日对 C 退 30 件（¥300）：冲抵应付 ¥200（没有未付单据可分摊 → 全部冲期初应付），现金退回账户 ¥100。
 *   五月对账单：期初 ¥200、本期 −¥200、期末 ¥0 = 供应商应付余额；退货行 应付 −300 / 实付 −100 / 欠款 −200。
 *
 * 场景 C（作废退货）：作废四月那张退货单后，B 与供应商应付回到 ¥1,000。
 *   分摊行不会被删除（只改状态），所以三月对账单必须回到 期初 0 / 本期 1,000 / 期末 1,000，
 *   四月对账单必须变成 期初 1,000 / 本期 0 / 期末 1,000（退货行消失）。
 *
 * 反向对照（修复前的算法，同一份数据）：本期只加进货单**当前** `payable_amount`、且完全不看 `purchase_returns`，
 *   三月对账单会算出 本期 ¥700 / 期末 ¥700，四月算出 期初 ¥700 / 本期 ¥0 / 期末 ¥700——两处都错，且四月那 ¥300 的退货
 *   在账上凭空消失。这里直接用同一批数据跑一遍旧公式，钉住差额确实是 ¥300。
 *
 * 说明：对账口径是生产代码 `src/lib/supplier-reconciliation.ts`（对账路由调用的就是它），本测试只负责按建单路由的
 * 记账顺序铺数据（同 `POST /api/purchases`、`POST /api/purchases/returns`、`PATCH /api/purchases/returns/[id]`）。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('供应商对账含采购退货：跨月退货不回溯篡改历史应付，任意区间与应付余额恒等闭合（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { loadReturnOffsetByPurchaseOrder, loadSupplierDebtMovements, loadSupplierStatement } = await import(
    '../src/lib/supplier-reconciliation'
  );
  const { buildReconciliationStatementWorkbook } = await import('../src/lib/reconciliation-export');
  const { round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2187${Date.now().toString(36)}`;
  const supplierIds: string[] = [];
  const productIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const returnIds: string[] = [];
  const flowIds: string[] = [];
  const accountIds: string[] = [];

  const day = (value: string) => new Date(`${value}T04:00:00.000Z`);
  const rangeOf = (from: string, to: string) => ({
    startDt: new Date(`${from}T00:00:00+08:00`),
    endDt: new Date(`${to}T23:59:59.999+08:00`),
  });
  const paymentStatusOf = (payable: number, paid: number) =>
    paid <= 0 ? 'UNPAID' : paid + 0.005 >= payable ? 'PAID' : 'PARTIAL';

  const makeAccount = async (label: string) => {
    const account = await db.fundAccount.create({ data: { name: `对账账户-${label}-${suffix}`, balance: 0 } });
    accountIds.push(account.id);
    return account;
  };

  const makeSupplier = async (label: string, payable: number) => {
    const supplier = await db.supplier.create({
      data: { name: `对账供应商-${label}-${suffix}`, pinyin: '', payableBalance: payable },
    });
    supplierIds.push(supplier.id);
    return supplier;
  };

  const product = await db.product.create({
    data: {
      name: `对账商品-${suffix}`,
      pinyin: '',
      primaryUnit: '件',
      stockQty: 1000,
      purchasePrice: 10,
      costPrice: 10,
      wholesalePrice: 15,
      retailPrice: 20,
    },
  });
  productIds.push(product.id);
  const account = await makeAccount('A');

  /** 按 `POST /api/purchases` 的记账顺序建进货单：单据行 + 供应商应付 += 未付；随单付款时补一条 PURCHASE_PAYMENT 流水 */
  const makePurchase = async (options: {
    supplierId: string;
    label: string;
    payable: number;
    paid: number;
    orderDate: string;
    qty: number;
  }) => {
    const unpaidAmount = round2(options.payable - options.paid);
    const order = await db.purchaseOrder.create({
      data: {
        orderNo: `JHC-${options.label}-${suffix}`,
        status: 'COMPLETED',
        orderDate: day(options.orderDate),
        supplierId: options.supplierId,
        supplierName: `对账供应商-${options.label}-${suffix}`,
        creatorId: 'v2187-tester',
        creatorName: '验收脚本',
        totalQty: options.qty,
        payableAmount: options.payable,
        paidAmount: options.paid,
        unpaidAmount,
        paymentStatus: paymentStatusOf(options.payable, options.paid),
        accountId: options.paid > 0 ? account.id : null,
        items: {
          create: [
            {
              lineNo: 1,
              productId: product.id,
              productName: product.name,
              unit: '件',
              unitRate: 1,
              qty: options.qty,
              unitPrice: round2(options.payable / options.qty),
              amount: options.payable,
            },
          ],
        },
      },
      include: { items: true },
    });
    purchaseOrderIds.push(order.id);
    if (unpaidAmount > 0) {
      await db.supplier.update({ where: { id: options.supplierId }, data: { payableBalance: { increment: unpaidAmount } } });
    }
    if (options.paid > 0) {
      const flow = await db.fundFlow.create({
        data: {
          flowNo: `FKD-${options.label}-${suffix}`,
          flowType: 'PURCHASE_PAYMENT',
          status: 'COMPLETED',
          direction: 'OUT',
          accountId: account.id,
          amount: options.paid,
          supplierId: options.supplierId,
          purchaseOrderId: order.id,
          bizDate: day(options.orderDate),
          operatorName: '验收脚本',
          remark: `随单付款 ${order.orderNo}`,
        },
      });
      flowIds.push(flow.id);
    }
    return order;
  };

  /** 按 `POST /api/purchases/returns` 的记账顺序建退货单：退货单行 + FIFO 冲应付分摊 + 供应商应付 −冲抵额（+ 现金退款流水） */
  const createReturn = async (options: {
    sourceOrderId: string;
    qty: number;
    orderDate: string;
    remark: string;
    idempotencyKey: string;
  }) => {
    return db.$transaction(async (tx) => {
      const header = await tx.purchaseOrder.findUnique({ where: { id: options.sourceOrderId }, select: { supplierId: true } });
      assert.ok(header, '来源进货单必须存在');
      const debtOrders = await tx.purchaseOrder.findMany({
        where: { supplierId: header.supplierId, status: 'COMPLETED', unpaidAmount: { gt: 0 } },
        orderBy: [{ orderDate: 'asc' }, { createdAt: 'asc' }, { id: 'asc' }],
      });
      const source = await tx.purchaseOrder.findUnique({ where: { id: options.sourceOrderId }, include: { items: true } });
      assert.ok(source && source.status === 'COMPLETED');
      const line = source.items[0];
      const qty = round2(options.qty);
      const total = round2(Number(line.unitPrice) * qty);

      const supplierRow = await tx.supplier.findUnique({ where: { id: source.supplierId } });
      assert.ok(supplierRow);
      const payable = Number(supplierRow.payableBalance);
      const debtOffset = round2(Math.min(total, Math.max(0, payable)));
      const cashRefund = round2(total - debtOffset);

      const orderDate = day(options.orderDate);
      const created = await tx.purchaseReturn.create({
        data: {
          returnNo: `PDD-${suffix}-${options.idempotencyKey}`,
          idempotencyKey: options.idempotencyKey,
          requestHash: `hash-${options.idempotencyKey}`,
          sourcePurchaseOrderId: source.id,
          supplierId: source.supplierId,
          accountId: cashRefund > 0 ? account.id : null,
          orderDate,
          totalAmount: total,
          debtOffsetAmount: debtOffset,
          cashRefundAmount: cashRefund,
          status: 'COMPLETED',
          remark: options.remark,
          operatorId: 'v2187-tester',
          operatorName: '验收脚本',
          items: {
            create: [
              {
                sourcePurchaseOrderItemId: line.id,
                productId: line.productId,
                variantId: line.variantId,
                productName: line.productName,
                spec: line.spec,
                unit: line.unit,
                unitRate: line.unitRate,
                qty,
                unitPrice: line.unitPrice,
                amount: total,
              },
            ],
          },
        },
      });
      returnIds.push(created.id);

      let remainingOffset = debtOffset;
      for (const debtOrder of debtOrders) {
        if (remainingOffset <= 0) break;
        const allocation = round2(Math.min(remainingOffset, Number(debtOrder.unpaidAmount)));
        if (allocation <= 0) continue;
        const payableAmount = round2(Number(debtOrder.payableAmount) - allocation);
        const unpaidAmount = round2(Number(debtOrder.unpaidAmount) - allocation);
        await tx.purchaseOrder.update({
          where: { id: debtOrder.id },
          data: { payableAmount, unpaidAmount, paymentStatus: paymentStatusOf(payableAmount, Number(debtOrder.paidAmount)) },
        });
        await tx.purchaseReturnDebtAllocation.create({
          data: { returnId: created.id, purchaseOrderId: debtOrder.id, amount: allocation },
        });
        remainingOffset = round2(remainingOffset - allocation);
      }
      await tx.supplier.update({ where: { id: source.supplierId }, data: { payableBalance: { decrement: debtOffset } } });

      if (cashRefund > 0) {
        const flow = await tx.fundFlow.create({
          data: {
            flowNo: `FKD-REFUND-${suffix}-${options.idempotencyKey}`,
            flowType: 'SUPPLIER_REFUND',
            status: 'COMPLETED',
            direction: 'IN',
            accountId: account.id,
            amount: cashRefund,
            supplierId: source.supplierId,
            purchaseOrderId: source.id,
            purchaseReturnId: created.id,
            bizDate: orderDate,
            operatorName: '验收脚本',
            remark: `采购退货退款 ${created.returnNo}`,
          },
        });
        flowIds.push(flow.id);
      }

      return created;
    });
  };

  /** 按 `PATCH /api/purchases/returns/[id]` 的记账顺序作废退货：分摊原样加回各进货单 → 供应商应付 += 冲抵额 → 置作废 */
  const voidReturn = async (returnId: string) =>
    db.$transaction(async (tx) => {
      const order = await tx.purchaseReturn.findUnique({ where: { id: returnId }, include: { allocations: true } });
      assert.ok(order && order.status !== 'VOIDED');
      for (const allocation of order.allocations) {
        const purchaseOrder = await tx.purchaseOrder.findUnique({
          where: { id: allocation.purchaseOrderId },
          select: { payableAmount: true, paidAmount: true },
        });
        assert.ok(purchaseOrder);
        const payableAmount = round2(Number(purchaseOrder.payableAmount) + Number(allocation.amount));
        await tx.purchaseOrder.update({
          where: { id: allocation.purchaseOrderId },
          data: {
            payableAmount,
            unpaidAmount: round2(Number(purchaseOrder.payableAmount) + Number(allocation.amount) - Number(purchaseOrder.paidAmount)),
            paymentStatus: paymentStatusOf(payableAmount, Number(purchaseOrder.paidAmount)),
          },
        });
      }
      await tx.supplier.update({ where: { id: order.supplierId }, data: { payableBalance: { increment: order.debtOffsetAmount } } });
      if (Number(order.cashRefundAmount) > 0) {
        await tx.fundFlow.updateMany({ where: { purchaseReturnId: order.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
      }
      return tx.purchaseReturn.update({ where: { id: order.id }, data: { status: 'VOIDED', voidedAt: new Date() } });
    });

  const supplierBalance = async (supplierId: string) => {
    const row = await db.supplier.findUnique({ where: { id: supplierId } });
    assert.ok(row);
    return round2(Number(row.payableBalance));
  };

  /** 明细对账单（路由 detail 分支：`loadSupplierStatement` + 供应商当前应付） */
  const statementOf = async (supplierId: string, from: string, to: string) =>
    loadSupplierStatement(db, { supplierId, startDt: rangeOf(from, to).startDt, endDt: rangeOf(from, to).endDt, payableBalance: await supplierBalance(supplierId) });

  /** 汇总对账单（路由 summary 分支：`loadSupplierDebtMovements` + 供应商当前应付） */
  const summaryOf = async (supplierId: string, from: string, to: string) => {
    const { startDt, endDt } = rangeOf(from, to);
    const movements = await loadSupplierDebtMovements(db, { supplierIds: [supplierId], startDt, endDt });
    const balance = await supplierBalance(supplierId);
    const cumulativeDebt = round2(balance - (movements.after.get(supplierId) || 0));
    const periodDebt = round2(movements.period.get(supplierId) || 0);
    return { openingDebt: round2(cumulativeDebt - periodDebt), periodDebt, cumulativeDebt };
  };

  const entrySummary = (statement: Awaited<ReturnType<typeof statementOf>>) =>
    statement.entries.map((entry) => ({
      docType: entry.docType,
      docNo: entry.docNo,
      bizDate: entry.bizDate,
      receivableAmount: round2(entry.receivableAmount),
      receivedAmount: round2(entry.receivedAmount),
      debtDelta: round2(entry.debtDelta),
      cumulativeDebt: round2(entry.cumulativeDebt),
      itemAmount: round2(entry.items.reduce((sum, item) => sum + item.amount, 0)),
    }));

  try {
    // ================================================================ 场景 A：三月进货、四月退货冲抵
    const supplier = await makeSupplier('S', 0);
    const orderB = await makePurchase({ supplierId: supplier.id, label: 'B', payable: 1000, paid: 0, orderDate: '2026-03-10', qty: 100 });
    const orderA = await makePurchase({ supplierId: supplier.id, label: 'A', payable: 600, paid: 600, orderDate: '2026-04-05', qty: 60 });
    assert.equal(await supplierBalance(supplier.id), 1000, '三月进货 ¥1,000 未付 → 应付 ¥1,000（A 随单付清不增加应付）');

    const returnOnA = await createReturn({
      sourceOrderId: orderA.id,
      qty: 30,
      orderDate: '2026-04-20',
      remark: '验收：退回残次品',
      idempotencyKey: `idemA-${suffix}`,
    });
    assert.equal(round2(Number(returnOnA.totalAmount)), 300);
    assert.equal(round2(Number(returnOnA.debtOffsetAmount)), 300, '退款不出现金，¥300 全额冲应付');
    assert.equal(round2(Number(returnOnA.cashRefundAmount)), 0);
    assert.equal(await supplierBalance(supplier.id), 700, '供应商应付 1,000 → 700');

    const orderBAfterReturn = await db.purchaseOrder.findUnique({ where: { id: orderB.id } });
    assert.ok(orderBAfterReturn);
    assert.equal(round2(Number(orderBAfterReturn.payableAmount)), 700, 'B 的当前应付已被四月的退货改写成 700（这正是历史对账单被篡改的来源）');
    assert.deepEqual(
      [...(await loadReturnOffsetByPurchaseOrder(db, [orderB.id])).entries()].map(([id, amount]) => ({ id, amount: round2(amount) })),
      [{ id: orderB.id, amount: 300 }],
      'B 身上挂着「未作废退货」的 ¥300 冲抵分摊',
    );

    // ---------------------------------------------------------------- 三月对账单：期末仍是 1,000
    const march = await statementOf(supplier.id, '2026-03-01', '2026-03-31');
    assert.deepEqual(
      { openingDebt: march.openingDebt, periodDebt: march.periodDebt, cumulativeDebt: march.cumulativeDebt },
      { openingDebt: 0, periodDebt: 1000, cumulativeDebt: 1000 },
      '三月：期初 0 / 本期 1,000 / 期末 1,000（四月的退货不能回溯改三月的数）',
    );
    assert.deepEqual(entrySummary(march), [
      { docType: '进货入库单', docNo: orderB.orderNo, bizDate: '2026-03-10', receivableAmount: 1000, receivedAmount: 0, debtDelta: 1000, cumulativeDebt: 1000, itemAmount: 1000 },
    ], 'B 行应付 ¥1,000 且与商品明细合计（¥1,000）平账');
    assert.equal(march.totals.receivableAmount, 1000);
    assert.equal(march.totals.goodsAmount, 1000, '总计行商品金额与应付金额对齐（明细不再是 700 加 300 的错位）');

    // ---------------------------------------------------------------- 四月对账单：本期 −300、期末 700
    const april = await statementOf(supplier.id, '2026-04-01', '2026-04-30');
    assert.deepEqual(
      { openingDebt: april.openingDebt, periodDebt: april.periodDebt, cumulativeDebt: april.cumulativeDebt },
      { openingDebt: 1000, periodDebt: -300, cumulativeDebt: 700 },
      '四月：期初 1,000 / 本期 −300 / 期末 700',
    );
    assert.deepEqual(entrySummary(april), [
      { docType: '进货入库单', docNo: orderA.orderNo, bizDate: '2026-04-05', receivableAmount: 600, receivedAmount: 600, debtDelta: 0, cumulativeDebt: 1000, itemAmount: 600 },
      { docType: '采购退货单', docNo: returnOnA.returnNo, bizDate: '2026-04-20', receivableAmount: -300, receivedAmount: 0, debtDelta: -300, cumulativeDebt: 700, itemAmount: 300 },
    ], '四月流水：A 全付清 0 变动 + 采购退货单 −300');
    const returnEntry = april.entries.find((entry) => entry.docType === '采购退货单');
    assert.ok(returnEntry);
    assert.equal(returnEntry.items.length, 1, '退货单行带退货商品明细');
    assert.equal(returnEntry.items[0].qty, 30);
    assert.equal(round2(returnEntry.items[0].amount), 300);
    assert.match(returnEntry.remark, /验收：退回残次品/);
    assert.equal(returnEntry.cumulativeDebt, 700, '最后一行累计 = 期末 = 供应商应付');

    // ---------------------------------------------------------------- 汇总接口与明细完全一致，且累计 = 应付余额
    assert.deepEqual(await summaryOf(supplier.id, '2026-03-01', '2026-03-31'), { openingDebt: 0, periodDebt: 1000, cumulativeDebt: 1000 });
    assert.deepEqual(await summaryOf(supplier.id, '2026-04-01', '2026-04-30'), { openingDebt: 1000, periodDebt: -300, cumulativeDebt: 700 });
    assert.equal((await summaryOf(supplier.id, '2026-01-01', '2026-12-31')).cumulativeDebt, await supplierBalance(supplier.id));

    // ---------------------------------------------------------------- 反向对照：旧算法（只看当前应付、不看退货单）
    const oldMarchPeriod = round2(
      (await db.purchaseOrder.findMany({ where: { supplierId: supplier.id, status: 'COMPLETED', orderDate: { gte: rangeOf('2026-03-01', '2026-03-31').startDt, lte: rangeOf('2026-03-01', '2026-03-31').endDt } } }))
        .reduce((sum, row) => sum + Number(row.payableAmount), 0)
    );
    const oldAprilPeriod = round2(
      (await db.purchaseOrder.findMany({ where: { supplierId: supplier.id, status: 'COMPLETED', orderDate: { gte: rangeOf('2026-04-01', '2026-04-30').startDt, lte: rangeOf('2026-04-01', '2026-04-30').endDt } } }))
        .reduce((sum, row) => sum + Number(row.payableAmount), 0)
      - 600 // 四月随单付款按旧算法照扣
    );
    assert.equal(oldMarchPeriod, 700, '旧算法三月本期 ¥700（真实 1,000，少算 ¥300）');
    assert.equal(round2(1000 - oldMarchPeriod), 300, '差额正是四月那张退货的冲抵额');
    assert.equal(oldAprilPeriod, 0, '旧算法四月本期 ¥0（真实 −300，退货单在账上凭空消失）');

    // ---------------------------------------------------------------- 导出 Excel：同一份渲染代码，负数与退货单行原样落地
    const aprilWorkbook = buildReconciliationStatementWorkbook({
      isCustomer: false,
      showItems: true,
      canExportUnitPrice: true,
      dateFrom: '2026-04-01',
      dateTo: '2026-04-30',
      party: { name: `对账供应商-S-${suffix}`, openingDebt: april.openingDebt, periodDebt: april.periodDebt, cumulativeDebt: april.cumulativeDebt },
      entries: april.entries,
      totals: april.totals,
    });
    const buffer = await aprilWorkbook.xlsx.writeBuffer();
    const reloaded = new ExcelJS.Workbook();
    await reloaded.xlsx.load(buffer as unknown as Parameters<typeof reloaded.xlsx.load>[0]);
    const sheet = reloaded.getWorksheet('供应商对账单明细');
    assert.ok(sheet, '导出工作表存在');
    const exportedRows: Array<{ docType: string; receivable: unknown; received: unknown; debt: unknown; cumulative: unknown; remark: unknown }> = [];
    sheet.eachRow((row) => {
      exportedRows.push({
        docType: String(row.getCell(4).value ?? ''),
        receivable: row.getCell(13).value,
        received: row.getCell(14).value,
        debt: row.getCell(15).value,
        cumulative: row.getCell(16).value,
        remark: row.getCell(17).value,
      });
    });
    assert.equal(exportedRows[3].cumulative, 1000, '第 4 行是期初欠款 1,000');
    const exportedReturn = exportedRows.find((row) => row.docType === '采购退货单');
    assert.ok(exportedReturn, '导出里能找到「采购退货单」行');
    assert.deepEqual(
      { receivable: exportedReturn.receivable, received: exportedReturn.received, debt: exportedReturn.debt, cumulative: exportedReturn.cumulative },
      { receivable: -300, received: 0, debt: -300, cumulative: 700 },
      '导出负数金额原样落地（应付 −300 / 实付 0 / 欠款 −300 / 累计 700）',
    );
    const exportedTotal = exportedRows.find((row) => String(row.docType) === '总计');
    assert.ok(exportedTotal, '导出含总计行');
    assert.equal(exportedTotal.receivable, 300, '总计应付 = 600 − 300');
    assert.equal(exportedTotal.debt, -300);
    assert.equal(exportedTotal.cumulative, 700);

    // ================================================================ 场景 B：无单据期初应付 + 现金退款
    const supplierWithOpening = await makeSupplier('T', 200);
    const orderC = await makePurchase({ supplierId: supplierWithOpening.id, label: 'C', payable: 100, paid: 100, orderDate: '2026-05-05', qty: 10 });
    assert.equal(await supplierBalance(supplierWithOpening.id), 200, 'C 随单付清：期初应付 ¥200 不变');

    const returnOnC = await createReturn({
      sourceOrderId: orderC.id,
      qty: 30,
      orderDate: '2026-05-10',
      remark: '验收：部分退货款回账户',
      idempotencyKey: `idemC-${suffix}`,
    });
    assert.equal(round2(Number(returnOnC.totalAmount)), 300);
    assert.equal(round2(Number(returnOnC.debtOffsetAmount)), 200, '应付只有 ¥200，冲抵上限就是它（没有未付单据 → 全部冲期初应付）');
    assert.equal(round2(Number(returnOnC.cashRefundAmount)), 100, '剩下 ¥100 现金退回账户');
    assert.equal(await db.purchaseReturnDebtAllocation.count({ where: { returnId: returnOnC.id } }), 0, '没有未付进货单可分摊');
    assert.equal(await supplierBalance(supplierWithOpening.id), 0, '供应商应付 200 → 0');

    const may = await statementOf(supplierWithOpening.id, '2026-05-01', '2026-05-31');
    assert.deepEqual(
      { openingDebt: may.openingDebt, periodDebt: may.periodDebt, cumulativeDebt: may.cumulativeDebt },
      { openingDebt: 200, periodDebt: -200, cumulativeDebt: 0 },
      '五月：期初 200（无单据）/ 本期 −200 / 期末 0 = 应付余额',
    );
    assert.deepEqual(entrySummary(may), [
      { docType: '进货入库单', docNo: orderC.orderNo, bizDate: '2026-05-05', receivableAmount: 100, receivedAmount: 100, debtDelta: 0, cumulativeDebt: 200, itemAmount: 100 },
      { docType: '采购退货单', docNo: returnOnC.returnNo, bizDate: '2026-05-10', receivableAmount: -300, receivedAmount: -100, debtDelta: -200, cumulativeDebt: 0, itemAmount: 300 },
    ], '退货行：应付 −300、实付 −100（钱回账户）、欠款 −200');
    assert.deepEqual(await summaryOf(supplierWithOpening.id, '2026-05-01', '2026-05-31'), { openingDebt: 200, periodDebt: -200, cumulativeDebt: 0 });
    assert.equal(may.totals.debtDelta, -200);
    assert.equal(round2(may.totals.receivableAmount), -200, '总计应付 = 100 − 300');
    assert.equal(may.totals.receivedAmount, 0, '总计实付 = 100 − 100（付款与退款相抵）');
    // 现金退款流水（SUPPLIER_REFUND）不能被当成付款重复计入
    assert.equal(
      await db.fundFlow.count({ where: { supplierId: supplierWithOpening.id, flowType: 'SUPPLIER_REFUND', status: 'COMPLETED' } }),
      1,
      '真库里确实存在一笔采购退款流水，但上面对账单只让退货行承担它',
    );

    // ================================================================ 场景 C：作废退货单，历史与当前都应回到 1,000
    const voided = await voidReturn(returnOnA.id);
    assert.equal(voided.status, 'VOIDED');
    assert.equal(await supplierBalance(supplier.id), 1000, '作废退货后供应商应付回到 1,000');
    assert.equal(
      await db.purchaseReturnDebtAllocation.count({ where: { returnId: returnOnA.id } }),
      1,
      '作废退货单不删分摊行（只改状态），所以对账必须按 return.status 过滤',
    );
    assert.equal((await loadReturnOffsetByPurchaseOrder(db, [orderB.id])).size, 0, '已作废退货的分摊不再计入原应付还原');

    const marchAfterVoid = await statementOf(supplier.id, '2026-03-01', '2026-03-31');
    assert.deepEqual(
      { openingDebt: marchAfterVoid.openingDebt, periodDebt: marchAfterVoid.periodDebt, cumulativeDebt: marchAfterVoid.cumulativeDebt },
      { openingDebt: 0, periodDebt: 1000, cumulativeDebt: 1000 },
      '三月对账单不受影响',
    );
    const aprilAfterVoid = await statementOf(supplier.id, '2026-04-01', '2026-04-30');
    assert.deepEqual(
      { openingDebt: aprilAfterVoid.openingDebt, periodDebt: aprilAfterVoid.periodDebt, cumulativeDebt: aprilAfterVoid.cumulativeDebt },
      { openingDebt: 1000, periodDebt: 0, cumulativeDebt: 1000 },
      '四月：退货行消失，期初 1,000 / 本期 0 / 期末 1,000',
    );
    assert.equal(aprilAfterVoid.entries.some((entry) => entry.docType === '采购退货单'), false);
    assert.deepEqual(await summaryOf(supplier.id, '2026-04-01', '2026-04-30'), { openingDebt: 1000, periodDebt: 0, cumulativeDebt: 1000 });
    assert.equal((await summaryOf(supplier.id, '2026-01-01', '2026-12-31')).cumulativeDebt, await supplierBalance(supplier.id));
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    if (returnIds.length) {
      await db.fundFlow.deleteMany({ where: { purchaseReturnId: { in: returnIds } } });
      await db.purchaseReturnDebtAllocation.deleteMany({ where: { returnId: { in: returnIds } } });
      await db.purchaseReturnItem.deleteMany({ where: { returnId: { in: returnIds } } });
      await db.purchaseReturn.deleteMany({ where: { id: { in: returnIds } } });
    }
    if (flowIds.length) await db.fundFlow.deleteMany({ where: { id: { in: flowIds } } });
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
    if (accountIds.length) await db.fundAccount.deleteMany({ where: { id: { in: accountIds } } });

    const leftovers = {
      returns: returnIds.length ? await db.purchaseReturn.count({ where: { id: { in: returnIds } } }) : 0,
      returnItems: returnIds.length ? await db.purchaseReturnItem.count({ where: { returnId: { in: returnIds } } }) : 0,
      allocations: returnIds.length ? await db.purchaseReturnDebtAllocation.count({ where: { returnId: { in: returnIds } } }) : 0,
      purchaseOrders: purchaseOrderIds.length ? await db.purchaseOrder.count({ where: { id: { in: purchaseOrderIds } } }) : 0,
      purchaseItems: purchaseOrderIds.length ? await db.purchaseOrderItem.count({ where: { orderId: { in: purchaseOrderIds } } }) : 0,
      flows: flowIds.length ? await db.fundFlow.count({ where: { id: { in: flowIds } } }) : 0,
      products: productIds.length ? await db.product.count({ where: { id: { in: productIds } } }) : 0,
      suppliers: supplierIds.length ? await db.supplier.count({ where: { id: { in: supplierIds } } }) : 0,
      accounts: accountIds.length ? await db.fundAccount.count({ where: { id: { in: accountIds } } }) : 0,
      inventoryLogs: productIds.length ? await db.inventoryLog.count({ where: { productId: { in: productIds } } }) : 0,
    };
    assert.deepEqual(
      leftovers,
      { returns: 0, returnItems: 0, allocations: 0, purchaseOrders: 0, purchaseItems: 0, flows: 0, products: 0, suppliers: 0, accounts: 0, inventoryLogs: 0 },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});
