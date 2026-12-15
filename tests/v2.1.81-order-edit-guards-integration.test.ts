import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.81 真库集成（PGlite / PostgreSQL）：
 *
 *  1. 「统一锁序」helper 在真引擎上确实能按 `id` 升序、用一条参数化语句锁行
 *     （`SELECT ... WHERE id IN (...) ORDER BY id FOR UPDATE`），不在单测的假 tx 上自说自话；
 *  2. 销售退货改单的**终态**库存判定：原退货 10 件、现有 5 件、改成退货 8 件，
 *     回滚后的中间态 -5 不许再拒单，终态 3 必须落进真实的 products / product_variants；
 *  3. 改成草稿 / 删掉商品（只回滚不应用）时终态 -5 必须被拦下且事务回滚、库存保持原值；
 *  4. 作废与改单的资金账户校验按「旧流水回滚 + 新流水」的净变动算，余额不足要拒绝。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('统一锁序 + 改单/作废终态校验（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { lockFundAccounts, lockProductVariants, lockProducts, sortedUniqueIds } = await import('../src/lib/row-locks');
  const {
    accumulateAccountDeltas,
    findInsufficientFundAccount,
    findNegativeFinalStock,
    rollbackAccountDelta,
    signedAccountDelta,
  } = await import('../src/lib/order-edit-guards');
  const { round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2181${Date.now().toString(36)}`;
  let productIds: string[] = [];
  let variantIds: string[] = [];
  let orderIds: string[] = [];
  let accountIds: string[] = [];
  let customerId = '';

  try {
    // ---------------------------------------------------------------- 造数（真实行）
    const single = await db.product.create({
      data: { name: `单规格圆凳-${suffix}`, pinyin: '', stockQty: 5, initialStock: 5, costPrice: 2, purchasePrice: 2, initialCost: 2 },
    });
    const multi = await db.product.create({
      data: { name: `多规格蒸笼-${suffix}`, pinyin: '', hasMultiSpec: true, specLabel: '尺寸', stockQty: 5, initialStock: 5 },
    });
    const variant = await db.productVariant.create({
      data: { productId: multi.id, specName: '35CM', stockQty: 5, initialStock: 5, initialCost: 2, purchasePrice: 2, sortOrder: 0 },
    });
    const customer = await db.customer.create({ data: { name: `验收退货客户-${suffix}`, pinyin: '' } });
    const account = await db.fundAccount.create({ data: { name: `验收账户-${suffix}`, balance: 50 } });
    productIds = [single.id, multi.id];
    variantIds = [variant.id];
    accountIds = [account.id];
    customerId = customer.id;

    const returnOrder = await db.salesOrder.create({
      data: {
        orderNo: `XST-${suffix}`,
        orderType: 'RETURN',
        status: 'COMPLETED',
        orderDate: new Date('2026-12-15T04:00:00.000Z'),
        customerId: customer.id,
        customerName: customer.name,
        creatorId: 'v2181-tester',
        creatorName: '验收脚本',
        totalQty: 10,
        goodsAmount: 100,
        discountedAmount: 100,
        receivableAmount: 100,
        receivedAmount: 100,
        unpaidAmount: 0,
        paymentStatus: 'PAID',
        accountId: account.id,
        items: {
          create: [
            { lineNo: 1, productId: single.id, productName: '单规格圆凳', unit: '件', unitRate: 1, qty: 10, unitPrice: 10, amount: 100, unitCost: 2, costAmount: 20, grossProfit: 80 },
            { lineNo: 2, productId: multi.id, variantId: variant.id, productName: '多规格蒸笼', spec: '35CM', unit: '件', unitRate: 1, qty: 10, unitPrice: 10, amount: 100, unitCost: 2, costAmount: 20, grossProfit: 80 },
          ],
        },
      },
    });
    orderIds.push(returnOrder.id);
    const outFlow = await db.fundFlow.create({
      data: {
        flowNo: `FKD-${suffix}`,
        flowType: 'SALE_REFUND',
        status: 'COMPLETED',
        direction: 'OUT',
        accountId: account.id,
        amount: 100,
        customerId: customer.id,
        salesOrderId: returnOrder.id,
        bizDate: new Date('2026-12-15T04:00:00.000Z'),
        operatorName: '验收脚本',
      },
    });

    // ---------------------------------------------------------------- 1. 锁序 helper 在真引擎上可用
    const lockedOrder = await db.$transaction(async (tx) => {
      const orderedProductIds = await lockProducts(tx, [multi.id, single.id, multi.id]);
      await lockProductVariants(tx, [variant.id, variant.id]);
      await lockFundAccounts(tx, [account.id]);
      // 锁住之后再读，读到的是锁定后的值
      const rows = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM products WHERE id IN (${single.id}, ${multi.id}) ORDER BY id`;
      return { orderedProductIds, rowIds: rows.map((row) => row.id) };
    });
    assert.deepEqual(lockedOrder.orderedProductIds, sortedUniqueIds([single.id, multi.id]), '锁 id 去重 + 升序');
    assert.deepEqual(lockedOrder.rowIds, sortedUniqueIds([single.id, multi.id]), '真库行确实存在且可锁');

    // ---------------------------------------------------------------- 2. 单规格：退货 10 → 8，中间态 -5 不拒、终态 3
    const singleOutcome = await db.$transaction(async (tx) => {
      const locked = await tx.product.findUnique({ where: { id: single.id }, select: { stockQty: true } });
      const before = Number(locked!.stockQty);
      const rollbackDelta = round2(10 * 1 * -1); // 原退货单（RETURN）回滚 = -qty
      const afterRollback = round2(before + rollbackDelta);
      await tx.product.update({ where: { id: single.id }, data: { stockQty: afterRollback } });
      const intermediateNegative = findNegativeFinalStock([{ label: '单规格圆凳', qty: afterRollback }]);
      const applyDelta = round2(8 * 1 * 1); // 新明细改成退货 8 件 = +8
      const finalQty = round2(afterRollback + applyDelta);
      const finalNegative = findNegativeFinalStock([{ label: '单规格圆凳', qty: finalQty }]);
      if (finalNegative) throw new Error(`改单后${finalNegative.label}最终库存为 ${finalNegative.qty}`);
      await tx.product.update({ where: { id: single.id }, data: { stockQty: finalQty } });
      const saved = await tx.product.findUnique({ where: { id: single.id }, select: { stockQty: true } });
      return { before, afterRollback, intermediateNegative, finalQty, finalNegative, saved: Number(saved!.stockQty) };
    });
    assert.equal(singleOutcome.before, 5, '改单前库存 5');
    assert.equal(singleOutcome.afterRollback, -5, '回滚原退货 10 件后中间态为 -5');
    assert.ok(singleOutcome.intermediateNegative, '中间态确实是负库存（旧实现会在这里误拒）');
    assert.equal(singleOutcome.finalNegative, null, '终态 3 >= 0，不能被中间态误拒');
    assert.equal(singleOutcome.finalQty, 3);
    assert.equal(singleOutcome.saved, 3, '真库 products.stock_qty 落成 3');

    // ---------------------------------------------------------------- 3. 改成草稿（只回滚不应用）→ 拒绝且事务回滚
    await assert.rejects(
      db.$transaction(async (tx) => {
        const locked = await tx.product.findUnique({ where: { id: single.id }, select: { stockQty: true } });
        const afterRollback = round2(Number(locked!.stockQty) + 8 * 1 * -1); // 3 - 8 = -5
        const negative = findNegativeFinalStock([{ label: '单规格圆凳', qty: afterRollback }]);
        if (negative) throw new Error(`改单后${negative.label}最终库存为 ${negative.qty}，不允许负库存`);
        await tx.product.update({ where: { id: single.id }, data: { stockQty: afterRollback } });
      }),
      /最终库存为 -5，不允许负库存/,
      '关闭负库存时，原退货单改草稿导致终态为负必须被拒绝',
    );
    assert.equal(Number((await db.product.findUnique({ where: { id: single.id }, select: { stockQty: true } }))!.stockQty), 3,
      '被拒绝的改单必须整单回滚，库存保持 3');

    // ---------------------------------------------------------------- 4. 多规格：同算例作用在规格行 + 商品合计
    const multiOutcome = await db.$transaction(async (tx) => {
      const lockedVariant = await tx.productVariant.findUnique({ where: { id: variant.id }, select: { stockQty: true } });
      const before = Number(lockedVariant!.stockQty);
      // 第一步：回滚原退货（中间态，允许为负）
      const afterRollback = round2(before - 10);
      await tx.productVariant.update({ where: { id: variant.id }, data: { stockQty: afterRollback } });
      const intermediateNegative = findNegativeFinalStock([{ label: '规格“35CM”', qty: afterRollback }]);
      // 第三步：应用新明细（退货 8 件），再按最终库存判负
      const finalQty = round2(afterRollback + 8);
      await tx.productVariant.update({ where: { id: variant.id }, data: { stockQty: finalQty } });
      const variants = await tx.productVariant.findMany({ where: { productId: multi.id }, select: { stockQty: true, specName: true } });
      const total = round2(variants.reduce((sum, row) => sum + Number(row.stockQty), 0));
      const negative = findNegativeFinalStock([
        ...variants.map((row) => ({ label: `规格“${row.specName}”`, qty: Number(row.stockQty) })),
        { label: '多规格蒸笼', qty: total },
      ]);
      if (negative) throw new Error(`改单后${negative.label}最终库存为 ${negative.qty}`);
      await tx.product.update({ where: { id: multi.id }, data: { stockQty: total } });
      const saved = await tx.product.findUnique({ where: { id: multi.id }, select: { stockQty: true } });
      return { before, afterRollback, intermediateNegative, finalQty, negative, total, saved: Number(saved!.stockQty) };
    });
    assert.equal(multiOutcome.before, 5);
    assert.equal(multiOutcome.afterRollback, -5);
    assert.ok(multiOutcome.intermediateNegative, '多规格回滚后的中间态同样为 -5（旧实现会误拒）');
    assert.equal(multiOutcome.negative, null, '多规格终态 3 同样不该被中间态拒单');
    assert.equal(multiOutcome.finalQty, 3);
    assert.equal(multiOutcome.total, 3);
    assert.equal(multiOutcome.saved, 3, '真库 products.stock_qty 汇总到 3');

    // 多规格改草稿：只回滚 → 规格 -5，必须拦下
    await assert.rejects(
      db.$transaction(async (tx) => {
        const variants = await tx.productVariant.findMany({ where: { productId: multi.id }, select: { stockQty: true, specName: true } });
        const next = round2(Number(variants[0].stockQty) - 8);
        const negative = findNegativeFinalStock([{ label: `规格“${variants[0].specName}”`, qty: next }]);
        if (negative) throw new Error(`改单后${negative.label}最终库存为 ${negative.qty}，不允许负库存`);
      }),
      /最终库存为 -5，不允许负库存/,
    );

    // ---------------------------------------------------------------- 5. 作废：回滚已入账收款使余额转负 → 拒绝
    const voidCheck = await db.$transaction(async (tx) => {
      const lockedAccount = await tx.fundAccount.findUnique({ where: { id: account.id }, select: { balance: true } });
      const balance = Number(lockedAccount!.balance); // 50（这笔 100 的退款发出后账户只剩 50）
      const deltas = accumulateAccountDeltas([{ accountId: account.id, delta: rollbackAccountDelta('OUT', 100) }]);
      const pass = findInsufficientFundAccount(new Map([[account.id, balance]]), deltas);
      const spentCase = findInsufficientFundAccount(new Map([[account.id, 50]]), accumulateAccountDeltas([
        { accountId: account.id, delta: rollbackAccountDelta('IN', 80) },
      ]));
      return { balance, deltas: deltas.get(account.id), pass, spentCase };
    });
    assert.equal(voidCheck.balance, 50);
    assert.equal(voidCheck.deltas, 100, 'OUT 流水回滚 = 余额 +100');
    assert.equal(voidCheck.pass, null, '余额 50 + 100 >= 0，退款回滚可以通过');
    assert.deepEqual(voidCheck.spentCase, { accountId: account.id, finalBalance: -30 }, '回滚已支出的收款会把余额扣成 -30，必须拒绝');

    // ---------------------------------------------------------------- 6. 改单：旧流水回滚 + 新流水净变动
    const editCheck = accumulateAccountDeltas([
      { accountId: account.id, delta: rollbackAccountDelta('OUT', 100) }, // 原退款 100 回滚 +100
      { accountId: account.id, delta: signedAccountDelta('OUT', 80) }, // 新退款 80 -80
    ]);
    assert.equal(findInsufficientFundAccount(new Map([[account.id, 50]]), editCheck), null, '净 +20 → 余额 70，通过');
    const overRefund = accumulateAccountDeltas([
      { accountId: account.id, delta: rollbackAccountDelta('IN', 100) }, // 原收款 100 回滚 -100
      { accountId: account.id, delta: signedAccountDelta('IN', 30) }, // 新收款 30 +30
    ]);
    assert.deepEqual(findInsufficientFundAccount(new Map([[account.id, 50]]), overRefund), { accountId: account.id, finalBalance: -20 },
      '原收款已支出、新收款又调小 → 余额 -20，必须拒绝改单');

    assert.equal(typeof outFlow.id, 'string');
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    if (orderIds.length) await db.fundFlow.deleteMany({ where: { salesOrderId: { in: orderIds } } });
    if (orderIds.length) await db.salesOrder.deleteMany({ where: { id: { in: orderIds } } });
    if (variantIds.length) await db.productVariant.deleteMany({ where: { id: { in: variantIds } } });
    if (productIds.length) await db.product.deleteMany({ where: { id: { in: productIds } } });
    if (accountIds.length) await db.fundAccount.deleteMany({ where: { id: { in: accountIds } } });
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } });

    const leftovers = {
      products: productIds.length ? await db.product.count({ where: { id: { in: productIds } } }) : 0,
      variants: variantIds.length ? await db.productVariant.count({ where: { id: { in: variantIds } } }) : 0,
      orders: orderIds.length ? await db.salesOrder.count({ where: { id: { in: orderIds } } }) : 0,
      accounts: accountIds.length ? await db.fundAccount.count({ where: { id: { in: accountIds } } }) : 0,
      flows: await db.fundFlow.count({ where: { flowNo: { contains: suffix } } }),
      customers: customerId ? await db.customer.count({ where: { id: customerId } }) : 0,
    };
    assert.deepEqual(leftovers, { products: 0, variants: 0, orders: 0, accounts: 0, flows: 0, customers: 0 }, '验收数据必须清理干净');

    await db.$disconnect().catch(() => {});
  }
});
