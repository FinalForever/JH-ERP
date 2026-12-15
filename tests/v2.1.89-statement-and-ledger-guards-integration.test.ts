import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.89 真库集成（PGlite / PostgreSQL 17.5 WASM）：
 *
 * 1. **客户对账单口径**：`tests` 里跑的是生产代码 `src/lib/customer-statement.ts` 的
 *    `loadCustomerStatement`（`GET /api/customers/[id]/statement` 就是调它）。
 *    在真实引擎上按销售/退货/收款的记账顺序铺数据（客户欠款用 `decrement/increment` 累加，
 *    与路由一致），验证：
 *      · 全额抹零（amount = 0, discount_amount = 50）、纯预收抵扣（amount = 0, prepay_deduct = 100）、
 *        退货 ¥300 现金退 ¥300（SALE_REFUND）三种流水都留在明细里；
 *      · 期初/本期/期末恒等闭合，期末 = `customers.debt_balance` 在区间末的值；
 *      · 明细逐行结余从期初滚到期末；
 *      · 反向对照：旧口径（`direction = IN && amount > 0` 且不含 SALE_REFUND）在同一批真实数据上
 *        少算 ¥150 收款并整行丢掉退款，恒等式不成立。
 * 2. **撞库软删除**：`resolveSalesOrderProductIds` 在真库上命中 `is_active = false` 的商品
 *    （单规格 / 多规格）时直接报错，且不新建、不修改任何档案。
 * 3. **导入与盘点闸门**：按路由同序（咨询锁 → 锁客户 → 锁商品 → 持锁读 is_active → 判定）在真库上复现，
 *    `applyLedger = true` 拒软删除客户/商品、`applyLedger = false` 兼容；盘点 `FOR UPDATE` 读到
 *    `is_active = false` 即拒。
 *
 * 路由源码契约由 `tests/v2.1.89-statement-caliber-and-ledger-guards.test.ts` 钉住。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('客户对账单口径与导入/盘点软删除闸门（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { loadCustomerStatement } = await import('../src/lib/customer-statement');
  const { acquireProductIdentityLock, resolveSalesOrderProductIds } = await import('../src/lib/sales-product-autocreate');
  const { ledgerCustomerBlockReason, ledgerProductBlockReason, stocktakeProductBlockReason } = await import('../src/lib/master-data-write-guards');
  const { lockCustomers, lockFundAccounts, lockProductVariants, lockProducts, sortedUniqueIds } = await import('../src/lib/row-locks');
  const { decryptResultDeep } = await import('../src/lib/crypto-field');

  const db = getPrismaForSchema('public');
  const suffix = `v2189${Date.now().toString(36)}`;
  const customerIds: string[] = [];
  const productIds: string[] = [];
  const salesOrderIds: string[] = [];
  const flowIds: string[] = [];
  const accountIds: string[] = [];
  const openingDebtIds: string[] = [];

  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);

  try {
    // ================================================================ 0. 造数：客户 / 账户 / 商品
    const customer = await db.customer.create({ data: { name: `验收对账客户-${suffix}`, pinyin: '', debtBalance: 0 } });
    customerIds.push(customer.id);
    const account = await db.fundAccount.create({ data: { name: `验收现金-${suffix}`, type: 'CASH', balance: 0, isActive: true } });
    accountIds.push(account.id);

    const activeProduct = await db.product.create({
      data: { name: `验收在用商品-${suffix}`, pinyin: '', spec: '500g', primaryUnit: '件', stockQty: 10, initialStock: 10, costPrice: 5, purchasePrice: 5, initialCost: 5 },
    });
    const deletedProduct = await db.product.create({
      data: { name: `验收已删商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 3, initialStock: 3, isActive: false },
    });
    const deletedMultiProduct = await db.product.create({
      data: { name: `验收已删多规格-${suffix}`, pinyin: '', hasMultiSpec: true, specLabel: '颜色', stockQty: 4, initialStock: 4, isActive: false },
    });
    const deletedMultiVariant = await db.productVariant.create({
      data: { productId: deletedMultiProduct.id, specName: '红色', skuCode: null, stockQty: 4, initialStock: 4, sortOrder: 0 },
    });
    productIds.push(activeProduct.id, deletedProduct.id, deletedMultiProduct.id);

    // 期初欠款单 ¥400（落在对账区间之前）
    const openingDebt = await db.customerOpeningDebt.create({
      data: { docNo: `QC-${suffix}`, customerId: customer.id, amount: 400, bizDate: d8('2026-11-20'), remark: '期初欠款' },
    });
    openingDebtIds.push(openingDebt.id);
    await db.customer.update({ where: { id: customer.id }, data: { debtBalance: { increment: 400 } } });

    // 销售单 ¥2,000（未收）→ 欠款 +2,000
    const saleOrder = await db.salesOrder.create({
      data: {
        orderNo: `XSD-${suffix}`, orderType: 'SALE', status: 'COMPLETED', orderDate: d8('2026-12-03'),
        customerId: customer.id, customerName: customer.name, creatorId: `v2189-${suffix}`, creatorName: '验收脚本',
        totalQty: 2, goodsAmount: 2000, discountedAmount: 2000, receivableAmount: 2000, receivedAmount: 0, unpaidAmount: 2000,
        paymentStatus: 'UNPAID',
        items: { create: [{ lineNo: 1, productId: activeProduct.id, productName: activeProduct.name, unit: '件', unitRate: 1, qty: 2, unitPrice: 1000, amount: 2000 }] },
      },
    });
    salesOrderIds.push(saleOrder.id);
    await db.customer.update({ where: { id: customer.id }, data: { debtBalance: { increment: 2000 } } });

    // 收款单 ¥800（真金白银进账户）→ 欠款 −800
    const receiptFlow = await db.fundFlow.create({
      data: {
        flowNo: `SKD-A-${suffix}`, flowType: 'CUSTOMER_RECEIPT', status: 'COMPLETED', direction: 'IN', accountId: account.id,
        amount: 800, discountAmount: 0, prepayDeduct: 0, customerId: customer.id, bizDate: d8('2026-12-06'),
        operatorName: '验收脚本', remark: '收款 800',
      },
    });
    flowIds.push(receiptFlow.id);
    await db.customer.update({ where: { id: customer.id }, data: { debtBalance: { decrement: 800 } } });

    // 收款单 ¥0 + 抹零 ¥50（全额抹零）→ 欠款 −50
    const discountFlow = await db.fundFlow.create({
      data: {
        flowNo: `SKD-B-${suffix}`, flowType: 'CUSTOMER_RECEIPT', status: 'COMPLETED', direction: 'IN', accountId: account.id,
        amount: 0, discountAmount: 50, prepayDeduct: 0, customerId: customer.id, bizDate: d8('2026-12-09'),
        operatorName: '验收脚本', remark: '全额抹零',
      },
    });
    flowIds.push(discountFlow.id);
    await db.customer.update({ where: { id: customer.id }, data: { debtBalance: { decrement: 50 } } });

    // 收款单 ¥0 + 预收抵扣 ¥100 → 欠款 −100
    const prepayFlow = await db.fundFlow.create({
      data: {
        flowNo: `SKD-C-${suffix}`, flowType: 'CUSTOMER_RECEIPT', status: 'COMPLETED', direction: 'IN', accountId: account.id,
        amount: 0, discountAmount: 0, prepayDeduct: 100, customerId: customer.id, bizDate: d8('2026-12-10'),
        operatorName: '验收脚本', remark: '预收抵扣',
      },
    });
    flowIds.push(prepayFlow.id);
    await db.customer.update({ where: { id: customer.id }, data: { debtBalance: { decrement: 100 } } });

    // 退货单 ¥300 且现金退 ¥300：退货单冲减应收 −300，SALE_REFUND 把钱退出去 +300，净 0
    const returnOrder = await db.salesOrder.create({
      data: {
        orderNo: `XST-${suffix}`, orderType: 'RETURN', status: 'COMPLETED', orderDate: d8('2026-12-08'),
        customerId: customer.id, customerName: customer.name, creatorId: `v2189-${suffix}`, creatorName: '验收脚本',
        totalQty: 1, goodsAmount: 300, discountedAmount: 300, receivableAmount: 300, receivedAmount: 300, unpaidAmount: 0,
        paymentStatus: 'PAID',
        items: { create: [{ lineNo: 1, productId: activeProduct.id, productName: activeProduct.name, unit: '件', unitRate: 1, qty: 1, unitPrice: 300, amount: 300 }] },
      },
    });
    salesOrderIds.push(returnOrder.id);
    const refundFlow = await db.fundFlow.create({
      data: {
        flowNo: `FKD-${suffix}`, flowType: 'SALE_REFUND', status: 'COMPLETED', direction: 'OUT', accountId: account.id,
        amount: 300, discountAmount: 0, prepayDeduct: 0, customerId: customer.id, salesOrderId: returnOrder.id,
        bizDate: d8('2026-12-08'), operatorName: '验收脚本', remark: '退货现金退款',
      },
    });
    flowIds.push(refundFlow.id);
    // 退货单 unpaid = 0 → 欠款不动（与 POST /api/sales 的 debtDelta 口径一致）

    // 区间之后（2027-01）再开一张 ¥500 的销售单，用来验证「期末 = 当前欠款 − 期末之后变动」
    const januarySale = await db.salesOrder.create({
      data: {
        orderNo: `XSD-JAN-${suffix}`, orderType: 'SALE', status: 'COMPLETED', orderDate: d8('2027-01-05'),
        customerId: customer.id, customerName: customer.name, creatorId: `v2189-${suffix}`, creatorName: '验收脚本',
        totalQty: 1, goodsAmount: 500, discountedAmount: 500, receivableAmount: 500, receivedAmount: 0, unpaidAmount: 500,
        paymentStatus: 'UNPAID',
        items: { create: [{ lineNo: 1, productId: activeProduct.id, productName: activeProduct.name, unit: '件', unitRate: 1, qty: 1, unitPrice: 500, amount: 500 }] },
      },
    });
    salesOrderIds.push(januarySale.id);
    await db.customer.update({ where: { id: customer.id }, data: { debtBalance: { increment: 500 } } });

    const debt = Number((await db.customer.findUniqueOrThrow({ where: { id: customer.id } })).debtBalance);
    assert.equal(debt, 400 + 2000 - 800 - 50 - 100 + 500, '客户欠款 = 期初 400 + 销售 2000 − 收款 800 − 抹零 50 − 预收 100 + 一月销售 500');

    // ================================================================ 1. 十二月对账单
    const decStart = new Date('2026-12-01T00:00:00+08:00');
    const decEnd = new Date('2026-12-31T23:59:59+08:00');
    const December = await loadCustomerStatement(db, { customerId: customer.id, startDt: decStart, endDt: decEnd });
    assert.ok(December);
    const dec = December!.statement;

    assert.deepEqual(
      dec.entries.map((entry) => entry.kind),
      ['SALE', 'RECEIPT', 'RETURN', 'CASH_REFUND', 'RECEIPT', 'RECEIPT'],
      '销售单、收款单、退货单、退货现金退款、抹零收款、预收抵扣收款——一行都不能少',
    );
    const refundEntry = dec.entries.find((entry) => entry.kind === 'CASH_REFUND')!;
    assert.equal(refundEntry.docType, '退货现金退款');
    assert.equal(refundEntry.receivedAmount, 300);
    assert.equal(refundEntry.debtDelta, 300, '旧代码 direction = IN 会把这一行整行排除');

    const discountEntry = dec.entries.find((entry) => entry.discountAmount > 0)!;
    assert.equal(discountEntry.kind, 'RECEIPT');
    assert.equal(discountEntry.receivedAmount, 0, '全额抹零：实收现金 0');
    assert.equal(discountEntry.discountAmount, 50);
    assert.equal(discountEntry.debtDelta, -50, '旧代码 amount > 0 会把这一行整行排除');

    const prepayEntry = dec.entries.find((entry) => entry.prepayDeduct > 0)!;
    assert.equal(prepayEntry.prepayDeduct, 100);
    assert.equal(prepayEntry.debtDelta, -100);

    assert.equal(dec.summary.openingDebt, 400, '期初欠款单在区间之前 → 计入期初');
    assert.equal(dec.summary.periodSales, 2000);
    assert.equal(dec.summary.periodReturns, 300);
    assert.equal(dec.summary.periodReceived, 950, '本期收款 = 800 + 抹零 50 + 预收 100');
    assert.equal(dec.summary.periodReceivedCash, 800);
    assert.equal(dec.summary.periodDiscount, 50);
    assert.equal(dec.summary.periodPrepayDeduct, 100);
    assert.equal(dec.summary.periodCashRefund, 300);
    assert.equal(dec.summary.periodDebt, 1050);
    assert.equal(dec.summary.closingDebt, 1450, '期末 = 当前欠款 1950 − 一月销售 500');
    assert.equal(dec.summary.currentDebtBalance, debt);
    assert.equal(
      dec.summary.openingDebt + dec.summary.periodSales - dec.summary.periodReturns
        - dec.summary.periodReceived + dec.summary.periodCashRefund + dec.summary.periodOpeningDoc,
      dec.summary.closingDebt,
      '期初 + 本期销售 − 本期退货 − 本期收款 + 本期现金退款 = 期末（恒等）',
    );
    assert.deepEqual(
      dec.entries.map((entry) => entry.cumulativeDebt),
      [2400, 1600, 1300, 1600, 1550, 1450],
      '逐行结余：从期初 400 滚到期末 1450',
    );
    assert.equal(dec.totals.receivedAmount, 800, '合计实收只算真金白银');
    assert.equal(dec.totals.discountAmount, 50);
    assert.equal(dec.totals.prepayDeduct, 100);
    assert.equal(dec.totals.cashRefund, 300);
    assert.equal(dec.totals.debtDelta, 1050);

    // 反向对照：旧口径在同一批真实数据上少算多少（direction = IN && amount > 0，且不含 SALE_REFUND）
    const legacyFlows = await db.fundFlow.findMany({
      where: {
        customerId: customer.id,
        flowType: { in: ['CUSTOMER_RECEIPT', 'SALE_RECEIPT'] },
        status: 'COMPLETED',
        direction: 'IN',
        amount: { gt: 0 },
        bizDate: { gte: decStart, lte: decEnd },
      },
      select: { amount: true },
    });
    const legacyReceived = legacyFlows.reduce((sum, row) => sum + Number(row.amount), 0);
    assert.equal(legacyFlows.length, 1, '旧口径只剩 1 行收款（800 那笔）');
    assert.equal(legacyReceived, 800);
    assert.equal(dec.summary.periodReceived - legacyReceived, 150, '旧口径本期收款少算 ¥150（抹零 50 + 预收 100）');
    assert.notEqual(
      dec.summary.openingDebt + dec.summary.periodSales - dec.summary.periodReturns - legacyReceived,
      dec.summary.closingDebt,
      '旧口径下恒等式不成立（这就是客户对不上账的差额）',
    );

    // ================================================================ 2. 十一月对账单：期初欠款单落在区间内
    const nov = (await loadCustomerStatement(db, {
      customerId: customer.id,
      startDt: new Date('2026-11-01T00:00:00+08:00'),
      endDt: new Date('2026-11-30T23:59:59+08:00'),
    }))!.statement;
    assert.deepEqual(nov.entries.map((entry) => entry.kind), ['OPENING'], '十一月只有一张期初欠款单');
    assert.equal(nov.summary.periodOpeningDoc, 400);
    assert.equal(nov.summary.openingDebt, 0);
    assert.equal(nov.summary.closingDebt, 400, '十一月末欠款 400（之后的单据全部反推掉）');
    assert.equal(nov.entries[0].cumulativeDebt, 400);

    // ================================================================ 3. 全区间对账单：期末必须等于客户欠款余额
    const all = (await loadCustomerStatement(db, {
      customerId: customer.id,
      startDt: new Date('2026-11-01T00:00:00+08:00'),
      endDt: new Date('2027-12-31T23:59:59+08:00'),
    }))!.statement;
    assert.equal(all.summary.closingDebt, debt, '全区间期末 = customers.debt_balance（一分不差）');
    assert.equal(all.entries.at(-1)!.cumulativeDebt, debt);

    // ================================================================ 4. 撞库软删除：真库上命中也拒
    const deletedSingleIdsBefore = (await db.product.findMany({ select: { id: true, name: true } }))
      .filter((row) => row.name === deletedProduct.name).map((row) => row.id);
    await assert.rejects(
      db.$transaction(async (tx) => {
        await acquireProductIdentityLock(tx);
        return resolveSalesOrderProductIds(tx, {
          schema: 'public',
          autoCreate: true,
          items: [{ productName: deletedProduct.name, unit: '件', unitRate: 1, unitPrice: 10 }],
        });
      }),
      /已停用或删除，请先在商品档案中恢复后再使用/,
      '软删除的单规格商品不能被静默复用',
    );
    await assert.rejects(
      db.$transaction(async (tx) => {
        await acquireProductIdentityLock(tx);
        return resolveSalesOrderProductIds(tx, {
          schema: 'public',
          autoCreate: true,
          items: [{ productName: deletedMultiProduct.name, spec: '红色', unit: '件', unitRate: 1, unitPrice: 10 }],
        });
      }),
      /已停用或删除，请先在商品档案中恢复后再使用/,
      '软删除的多规格商品同样拒绝（不是「请先选择规格」）',
    );
    assert.deepEqual(
      (await db.product.findMany({ select: { id: true, name: true } })).filter((row) => row.name === deletedProduct.name).map((row) => row.id),
      deletedSingleIdsBefore,
      '拦截后没有多建同名档案',
    );
    assert.equal(await db.productVariant.count({ where: { productId: deletedMultiProduct.id } }), 1);
    assert.equal((await db.product.findUniqueOrThrow({ where: { id: deletedMultiVariant.productId } })).isActive, false, '被拒时没有偷偷恢复档案');

    // 启用中的同名商品照常复用
    const reuse = await db.$transaction(async (tx) => {
      await acquireProductIdentityLock(tx);
      return resolveSalesOrderProductIds(tx, {
        schema: 'public',
        autoCreate: true,
        items: [{ productName: activeProduct.name, spec: '500g', unit: '件', unitRate: 1, unitPrice: 12 }],
      });
    });
    assert.equal(reuse.productIds[0], activeProduct.id);
    assert.equal(reuse.autoProducts[0]!.created, false, '闸门不误拦：启用中的商品正常复用');
    assert.equal(reuse.autoProducts[0]!.unitCost, 5, '成本取已有档案');

    // ================================================================ 5. 销售导入闸门（按路由同序）
    let orderSeq = 0;
    /** 复刻 `POST /api/sales/import` 的锁序与判定：咨询锁 → 锁客户 → 锁商品 → 锁规格 → 锁账户 → 持锁读 is_active → 落单 */
    const runImportBatch = (input: { customerId: string; productId: string; applyLedger: boolean }) =>
      db.$transaction(async (tx) => {
        const customerLockName = 'jh-erp:customer-name-unique';
        const productLockName = 'jh-erp:product-identity-unique';
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${customerLockName})) IS NULL AS locked`;
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${productLockName})) IS NULL AS locked`;

        const prepared = [{ customerId: input.customerId, productIds: [input.productId], ledgerAccountId: null as string | null }];
        await lockCustomers(tx, prepared.map((entry) => entry.customerId));
        const batchProductIds = sortedUniqueIds(prepared.flatMap((entry) => entry.productIds));
        await lockProducts(tx, batchProductIds);
        await lockProductVariants(tx, []);
        await lockFundAccounts(tx, prepared.map((entry) => entry.ledgerAccountId));

        if (input.applyLedger) {
          const lockedCustomers = prepared.length > 0
            ? await tx.customer.findMany({ where: { id: { in: sortedUniqueIds(prepared.map((entry) => entry.customerId)) } }, select: { id: true, name: true, isActive: true } })
            : [];
          for (const row of lockedCustomers) {
            const blockReason = ledgerCustomerBlockReason(row);
            if (blockReason) throw new Error(blockReason);
          }
          const lockedProducts = batchProductIds.length > 0
            ? await tx.product.findMany({ where: { id: { in: batchProductIds } }, select: { id: true, name: true, isActive: true } })
            : [];
          for (const row of lockedProducts) {
            const blockReason = ledgerProductBlockReason(row);
            if (blockReason) throw new Error(blockReason);
          }
        }

        const targetCustomer = await tx.customer.findUniqueOrThrow({ where: { id: input.customerId } });
        const targetProduct = await tx.product.findUniqueOrThrow({ where: { id: input.productId } });
        orderSeq += 1;
        const order = await tx.salesOrder.create({
          data: {
            orderNo: `XSD-IMP-${orderSeq}-${suffix}`, orderType: 'SALE', status: 'COMPLETED', orderDate: d8('2026-12-20'),
            customerId: targetCustomer.id, customerName: targetCustomer.name,
            creatorId: `v2189-${suffix}`, creatorName: '验收脚本',
            totalQty: 1, goodsAmount: 10, discountedAmount: 10, receivableAmount: 10, receivedAmount: 0, unpaidAmount: 10,
            paymentStatus: 'UNPAID',
            items: { create: [{ lineNo: 1, productId: targetProduct.id, productName: targetProduct.name, unit: '件', unitRate: 1, qty: 1, unitPrice: 10, amount: 10 }] },
          },
        });
        return order.id;
      });

    const orderCountBefore = await db.salesOrder.count();
    const deletedCustomer = await db.customer.create({ data: { name: `验收已删客户-${suffix}`, pinyin: '', isActive: false } });
    customerIds.push(deletedCustomer.id);

    await assert.rejects(
      runImportBatch({ customerId: deletedCustomer.id, productId: activeProduct.id, applyLedger: true }),
      /已删除，不能导入并同步欠款；请先在客户档案中恢复后再导入/,
      'applyLedger = true：软删除客户被拒（旧代码照单全收并改欠款）',
    );
    assert.equal(await db.salesOrder.count(), orderCountBefore, '被拒后没有多出单据');

    await assert.rejects(
      runImportBatch({ customerId: customer.id, productId: deletedProduct.id, applyLedger: true }),
      /已删除，不能导入并同步库存；请先在商品档案中恢复后再导入/,
      'applyLedger = true：软删除商品被拒',
    );
    assert.equal(await db.salesOrder.count(), orderCountBefore, '被拒后没有多出单据');

    const archivedOrderId = await runImportBatch({ customerId: deletedCustomer.id, productId: deletedProduct.id, applyLedger: false });
    salesOrderIds.push(archivedOrderId);
    assert.ok(archivedOrderId, 'applyLedger = false（纯历史归档）仍可导入已删除品项，保持兼容');

    const liveOrderId = await runImportBatch({ customerId: customer.id, productId: activeProduct.id, applyLedger: true });
    salesOrderIds.push(liveOrderId);
    assert.ok(liveOrderId, '启用在册的客户/商品照常导入');

    // ================================================================ 6. 盘点闸门（FOR UPDATE 读 is_active）
    type LockedProduct = { id: string; name: string; stock_qty: number; is_active: boolean };
    const attemptStocktake = (productId: string) =>
      db.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<LockedProduct[]>`
          SELECT id, name, stock_qty::float8 AS stock_qty, is_active
          FROM products WHERE id = ${productId} FOR UPDATE
        `;
        if (locked.length === 0) throw new Error(`商品不存在：${productId}`);
        // 与路由一致：密文字段（商品名）经 decryptResultDeep 还原后再拼提示
        const lockedProduct = decryptResultDeep(locked)[0];
        const blockReason = stocktakeProductBlockReason({ name: lockedProduct.name, isActive: lockedProduct.is_active });
        if (blockReason) throw new Error(blockReason);
        return tx.product.update({ where: { id: productId }, data: { stockQty: 7 } });
      });

    await assert.rejects(
      attemptStocktake(deletedProduct.id),
      /已删除，不能盘点；请先在商品档案中恢复后再盘点/,
      '已删除商品不能盘点（旧代码只看商品存不存在）',
    );
    assert.equal(Number((await db.product.findUniqueOrThrow({ where: { id: deletedProduct.id } })).stockQty), 3, '被拒后库存没有变动');
    const stocked = await attemptStocktake(activeProduct.id);
    assert.equal(Number(stocked.stockQty), 7, '启用中的商品照常盘点');

    // 反向对照：旧写法（不读 is_active）在同一库上确实能对已删除商品盘点
    const oldBehavior = await db.$transaction(async (tx) => {
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM products WHERE id = ${deletedProduct.id} FOR UPDATE`;
      if (locked.length === 0) throw new Error('商品不存在');
      await tx.product.update({ where: { id: deletedProduct.id }, data: { stockQty: 9 } });
      return 9;
    });
    assert.equal(oldBehavior, 9, '旧写法（不读 is_active）确实把已删除商品的库存改成了 9——正是本次要堵的窗口');
    await db.product.update({ where: { id: deletedProduct.id }, data: { stockQty: 3 } });
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    if (flowIds.length) await db.fundFlow.deleteMany({ where: { id: { in: flowIds } } });
    if (salesOrderIds.length) {
      await db.paymentAllocation.deleteMany({ where: { salesOrderId: { in: salesOrderIds } } });
      await db.salesOrderItem.deleteMany({ where: { orderId: { in: salesOrderIds } } });
      await db.salesOrder.deleteMany({ where: { id: { in: salesOrderIds } } });
    }
    if (openingDebtIds.length) await db.customerOpeningDebt.deleteMany({ where: { id: { in: openingDebtIds } } });
    if (productIds.length) {
      await db.productVariant.deleteMany({ where: { productId: { in: productIds } } });
      await db.product.deleteMany({ where: { id: { in: productIds } } });
    }
    // failed 路径上可能多建过的同名商品：按已解密名称兜底清掉
    try {
      const leftoversByName = (await db.product.findMany({ select: { id: true, name: true } }))
        .filter((row) => row.name.includes(suffix))
        .map((row) => row.id);
      if (leftoversByName.length) {
        await db.productVariant.deleteMany({ where: { productId: { in: leftoversByName } } });
        await db.product.deleteMany({ where: { id: { in: leftoversByName } } });
      }
    } catch {
      // 清理阶段不再掩盖真正的失败原因
    }
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } });
    if (accountIds.length) await db.fundAccount.deleteMany({ where: { id: { in: accountIds } } });

    const leftovers = {
      products: await db.product.count(),
      variants: await db.productVariant.count(),
      customers: await db.customer.count(),
      suppliers: await db.supplier.count(),
      salesOrders: await db.salesOrder.count(),
      salesOrderItems: await db.salesOrderItem.count(),
      fundFlows: await db.fundFlow.count(),
      fundAccounts: await db.fundAccount.count(),
      openingDebts: await db.customerOpeningDebt.count(),
      paymentAllocations: await db.paymentAllocation.count(),
      inventoryLogs: await db.inventoryLog.count(),
    };
    assert.deepEqual(
      leftovers,
      {
        products: 0, variants: 0, customers: 0, suppliers: 0, salesOrders: 0, salesOrderItems: 0,
        fundFlows: 0, fundAccounts: 0, openingDebts: 0, paymentAllocations: 0, inventoryLogs: 0,
      },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});
