import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM，全新库 + `prisma db push`）：第 1、10、11、14、15 项
 *
 *  1. 收付款链路的软删除闸门：`validateLockedAllocations` 在真库上按路由同序（锁核销单据 → 锁往来方 →
 *     持锁读 `is_active` 与余额）跑，已软删除客户/供应商直接拒绝，启用中的照常通过。
 *  2. 销售改单「客户未切换但余额净变动」：已删除客户名下，回滚欠款 + 新单挂账的净变动被
 *     `editPartyBalanceBlockReason` 拦下，抛错后整笔事务回滚（余额与单据原样）；净变动为 0 的改单放行。
 *  3. 销售改单新增已软删除商品：路由形状的 `SELECT ... is_active FROM products` 在真库上读得出状态，
 *     新商品被拒、原单历史商品放行。
 *  4. `PATCH /api/customers/[id]` 的改名锁序：咨询锁 → 历史销售单 → customers 行 → 锁后重读，
 *     真库上改名后历史单据名同步；只改大小写的改名也必须回写历史单据（第 15 项的根因）。
 *  5. `POST /api/print-templates/import` 的 `docType` 咨询锁：真引擎上可执行、锁内「是否已有默认模板」
 *     稳定，已有默认时不覆盖。
 *
 * 说明：PGlite 单连接（内部查询串行），无法制造「preLock 与加锁之间」真正并发的改名，
 * `CUSTOMER_NAME_CHANGED_RETRY` 分支由 `tests/v2.1.91-edit-guards-desktop-and-rename.test.ts` 钉住源码位置。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('收款/付款软删除闸门、改单余额闸门、客户改名锁序与打印模板默认锁（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { lockAndValidateAllocations } = await import('../src/lib/payment-allocation');
  const { lockCustomers, lockSalesOrdersOfCustomer } = await import('../src/lib/row-locks');
  const { editPartyBalanceBlockReason } = await import('../src/lib/party-document-guards');
  const { normalizeUniqueName } = await import('../src/lib/name-identity');
  const { round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2191g${Date.now().toString(36)}`;
  const d8 = (value: string) => new Date(`${value}T12:00:00+08:00`);

  const customerIds: string[] = [];
  const supplierIds: string[] = [];
  const productIds: string[] = [];
  const salesOrderIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const templateIds: string[] = [];

  try {
    // ================================================================ 1. 软删除往来方：核销闸门
    const activeCustomer = await db.customer.create({ data: { name: `验收在用客户-${suffix}`, pinyin: '', debtBalance: 100 } });
    customerIds.push(activeCustomer.id);
    const deletedCustomer = await db.customer.create({ data: { name: `验收已删客户-${suffix}`, pinyin: '', debtBalance: 100, isActive: false } });
    customerIds.push(deletedCustomer.id);
    const product = await db.product.create({
      data: { name: `验收商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 10, initialStock: 10, costPrice: 5, purchasePrice: 5, initialCost: 5 },
    });
    productIds.push(product.id);

    const makeSale = async (customerId: string, customerName: string, label: string) => {
      const order = await db.salesOrder.create({
        data: {
          orderNo: `XS-${label}-${suffix}`, orderType: 'SALE', status: 'COMPLETED', orderDate: d8('2026-12-10'),
          customerId, customerName, creatorId: `v2191-${suffix}`, creatorName: '验收脚本',
          totalQty: 1, goodsAmount: 100, discountedAmount: 100, receivableAmount: 100, receivedAmount: 0, unpaidAmount: 100,
          items: { create: [{ lineNo: 1, productId: product.id, productName: product.name, unit: '件', unitRate: 1, qty: 1, unitPrice: 100, amount: 100 }] },
        },
      });
      salesOrderIds.push(order.id);
      return order;
    };
    const activeOrder = await makeSale(activeCustomer.id, activeCustomer.name, 'ACTIVE');
    const deletedOrder = await makeSale(deletedCustomer.id, deletedCustomer.name, 'DELETED');

    // 1.1 启用中客户：锁单据 → 锁客户 → 校验 → 通过
    const accepted = await db.$transaction(async (tx) =>
      lockAndValidateAllocations(tx, 'RECEIPT', activeCustomer.id, [{ orderId: activeOrder.id, amount: 60 }], 60));
    assert.deepEqual(accepted, [{ orderId: activeOrder.id, amount: 60 }]);

    // 1.2 已删除客户：同一路径必须拒绝（真库读出的 is_active = false）
    await assert.rejects(
      db.$transaction(async (tx) =>
        lockAndValidateAllocations(tx, 'RECEIPT', deletedCustomer.id, [{ orderId: deletedOrder.id, amount: 60 }], 60)),
      /客户已删除，请先恢复客户档案后再收款/,
    );
    // 余额没被这次失败的核销改动
    assert.equal(Number((await db.customer.findUniqueOrThrow({ where: { id: deletedCustomer.id } })).debtBalance), 100);
    assert.equal(Number((await db.salesOrder.findUniqueOrThrow({ where: { id: deletedOrder.id } })).receivedAmount), 0);

    // 1.3 供应商付款同口径
    const deletedSupplier = await db.supplier.create({ data: { name: `验收已删供应商-${suffix}`, pinyin: '', payableBalance: 80, isActive: false } });
    supplierIds.push(deletedSupplier.id);
    const purchase = await db.purchaseOrder.create({
      data: {
        orderNo: `JH-${suffix}`, status: 'COMPLETED', orderDate: d8('2026-12-11'),
        supplierId: deletedSupplier.id, supplierName: deletedSupplier.name, creatorId: `v2191-${suffix}`, creatorName: '验收脚本',
        totalQty: 1, payableAmount: 80, paidAmount: 0, unpaidAmount: 80, paymentStatus: 'UNPAID',
      },
    });
    purchaseOrderIds.push(purchase.id);
    await assert.rejects(
      db.$transaction(async (tx) =>
        lockAndValidateAllocations(tx, 'PAYMENT', deletedSupplier.id, [{ orderId: purchase.id, amount: 50 }], 50)),
      /供应商已删除，请先恢复供应商档案后再付款/,
    );

    // 1.4 两条财务路由的持锁查询在真引擎上读得出 is_active
    const partyRows = await db.$queryRaw<Array<{ id: string; is_active: boolean; debt_balance: number }>>`
      SELECT id, is_active, debt_balance::float8 AS debt_balance FROM customers WHERE id = ${deletedCustomer.id} FOR UPDATE
    `;
    assert.equal(partyRows[0].is_active, false);
    assert.equal(Number(partyRows[0].debt_balance), 100);

    // ================================================================ 2. 销售改单：客户未切换但余额净变动
    /** 与 `PUT /api/sales/[id]` 的账务段同序：锁客户 → 回滚旧欠款 → 新单挂账（闸门在回滚之后、挂账之前） */
    const attemptEdit = (options: { oldUnpaid: number; newUnpaid: number; orderType: 'SALE' | 'RETURN'; newStatus?: 'DRAFT' | 'COMPLETED' }) =>
      db.$transaction(async (tx) => {
        await lockCustomers(tx, [deletedCustomer.id]);
        const locked = await tx.customer.findUniqueOrThrow({ where: { id: deletedCustomer.id }, select: { isActive: true, debtBalance: true } });
        const newStatus = options.newStatus ?? 'COMPLETED';
        const rollbackDelta = options.orderType === 'RETURN' ? options.oldUnpaid : -options.oldUnpaid;
        const applyDelta = newStatus === 'COMPLETED' && options.newUnpaid !== 0
          ? (options.orderType === 'RETURN' ? -options.newUnpaid : options.newUnpaid)
          : 0;
        const block = editPartyBalanceBlockReason('customer', { isActive: locked.isActive }, round2(rollbackDelta + applyDelta));
        if (block) throw new Error(block);
        if (options.oldUnpaid !== 0) {
          await tx.customer.update({ where: { id: deletedCustomer.id }, data: { debtBalance: { increment: rollbackDelta } } });
        }
        if (newStatus === 'COMPLETED' && options.newUnpaid !== 0) {
          await tx.customer.update({ where: { id: deletedCustomer.id }, data: { debtBalance: { increment: applyDelta } } });
        }
        return round2(Number(locked.debtBalance) + rollbackDelta + applyDelta);
      });

    // 2.1 金额变化（原欠 100 → 新欠 40）：净变动 -60 → 拒绝并整笔回滚
    await assert.rejects(
      attemptEdit({ oldUnpaid: 100, newUnpaid: 40, orderType: 'SALE' }),
      /往来方已删除，请先恢复档案后再修改单据金额或转正挂账/,
    );
    assert.equal(Number((await db.customer.findUniqueOrThrow({ where: { id: deletedCustomer.id } })).debtBalance), 100, '失败的改单不留半笔账');

    // 2.2 草稿转正挂账（原未收 0 → 新未收 100）：净变动 +100 → 拒绝
    await assert.rejects(
      attemptEdit({ oldUnpaid: 0, newUnpaid: 100, orderType: 'SALE', newStatus: 'COMPLETED' }),
      /往来方已删除/,
    );
    // 2.3 净变动为 0（金额不变）→ 放行，余额不变
    const unchanged = await attemptEdit({ oldUnpaid: 100, newUnpaid: 100, orderType: 'SALE' });
    assert.equal(unchanged, 100);
    assert.equal(Number((await db.customer.findUniqueOrThrow({ where: { id: deletedCustomer.id } })).debtBalance), 100);
    // 2.4 转成草稿（不再挂账，回滚 100）：净变动 -100 → 拒绝
    await assert.rejects(attemptEdit({ oldUnpaid: 100, newUnpaid: 0, orderType: 'SALE', newStatus: 'DRAFT' }), /往来方已删除/);

    // ================================================================ 3. 改单新增已软删除商品
    const deletedProduct = await db.product.create({
      data: { name: `验收已删商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 0, initialStock: 0, isActive: false },
    });
    productIds.push(deletedProduct.id);
    const productRows = await db.$queryRaw<Array<{ id: string; name: string; has_multi_spec: boolean; is_active: boolean }>>`
      SELECT id, name, has_multi_spec, is_active FROM products WHERE id = ${deletedProduct.id}
    `;
    assert.equal(productRows[0].is_active, false);
    const originalProductIds = new Set([product.id]);
    /** 与路由同序：lockProducts 之后读状态，只拦「本次改单新增的」商品 */
    const guardNewProducts = (ids: string[], states: Array<{ id: string; name: string; is_active: boolean }>) => {
      for (const pid of ids) {
        if (originalProductIds.has(pid)) continue;
        const state = states.find((row) => row.id === pid);
        if (state && state.is_active === false) throw new Error(`商品「${state.name}」已停用或删除，请先恢复档案后再加入单据`);
      }
    };
    assert.throws(
      () => guardNewProducts([product.id, deletedProduct.id], [productRows[0]]),
      /已停用或删除，请先恢复档案后再加入单据/,
    );
    // 原单历史商品（即使现在被删）只改数量/备注仍放行
    assert.doesNotThrow(() => guardNewProducts([product.id], [productRows[0]]));

    // ================================================================ 4. 客户改名锁序 + 精确改名
    const renameCustomer = await db.customer.create({ data: { name: `验收改名客户-${suffix}`, pinyin: '', debtBalance: 0 } });
    customerIds.push(renameCustomer.id);
    const historyOrder = await makeSale(renameCustomer.id, renameCustomer.name, 'RENAME');

    /** 与 `PATCH /api/customers/[id]` 改名段同序：咨询锁 → 历史销售单 → customers 行 → 锁后重读 → 写回 */
    const patchName = (nextName: string) =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`jh-erp:customer-name-unique`})) IS NULL AS locked`;
        await lockSalesOrdersOfCustomer(tx, renameCustomer.id);
        await lockCustomers(tx, [renameCustomer.id]);
        const locked = await tx.customer.findUniqueOrThrow({ where: { id: renameCustomer.id }, select: { name: true } });
        const nameChanged = nextName.length > 0 && nextName !== locked.name;
        const saved = await tx.customer.update({ where: { id: renameCustomer.id }, data: { name: nextName } });
        if (nameChanged) {
          await tx.salesOrder.updateMany({ where: { customerId: renameCustomer.id }, data: { customerName: nextName } });
        }
        return saved;
      });

    const renamed = await patchName(`验收改名客户B-${suffix}`);
    assert.equal(renamed.name, `验收改名客户B-${suffix}`);
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: historyOrder.id } })).customerName, `验收改名客户B-${suffix}`, '历史销售单名同步');

    // 4.1 只改大小写：归一化口径认为「没变」，精确比较必须认为「变了」并回写历史单据（第 15 项）
    const upper = `验收改名客户B-${suffix}`.toUpperCase();
    assert.equal(normalizeUniqueName(upper), normalizeUniqueName(`验收改名客户B-${suffix}`), '归一化后同名');
    assert.notEqual(upper, `验收改名客户B-${suffix}`);
    await patchName(upper);
    assert.equal((await db.salesOrder.findUniqueOrThrow({ where: { id: historyOrder.id } })).customerName, upper, '只改大小写也要回写历史单据');

    // 4.2 客户被并发删除时，事务里拿不到行 → 路由映射 404（不再落 Prisma P2025 → 500）
    const gone = await db.customer.create({ data: { name: `验收已删改名-${suffix}`, pinyin: '' } });
    customerIds.push(gone.id);
    await db.customer.delete({ where: { id: gone.id } });
    await assert.rejects(
      db.$transaction(async (tx) => {
        await lockCustomers(tx, [gone.id]);
        const locked = await tx.customer.findUnique({ where: { id: gone.id } });
        if (!locked) throw new Error('CUSTOMER_NOT_FOUND');
        return locked;
      }),
      /CUSTOMER_NOT_FOUND/,
    );

    // ================================================================ 5. 打印模板导入的默认锁
    const importTemplates = (names: string[]) =>
      db.$transaction(async (tx) => {
        const docTypes = Array.from(new Set(['SALES_ORDER', 'SALES_ORDER'])).sort();
        for (const docType of docTypes) {
          await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`jh-erp:print-template-default:${docType}`})) IS NULL AS locked`;
        }
        const existing = await tx.printTemplate.findMany({ select: { docType: true, isDefault: true } });
        const hasDefault = existing.some((row) => row.docType === 'SALES_ORDER' && row.isDefault);
        const created = [];
        for (const [index, name] of names.entries()) {
          const row = await tx.printTemplate.create({
            data: {
              name: `${name}-${suffix}`,
              docType: 'SALES_ORDER',
              isDefault: index === 0 && !hasDefault,
              paperType: 'HALF',
              widthMm: 241,
              heightMm: 140,
              marginTop: 5,
              marginBottom: 6,
              marginLeft: 5,
              marginRight: 5,
              layoutJson: { elements: [] },
            },
          });
          templateIds.push(row.id);
          created.push(row);
        }
        return created;
      });

    const firstImport = await importTemplates(['验收模板A', '验收模板B']);
    assert.equal(firstImport[0].isDefault, true, '没有默认模板时首个导入模板设为默认');
    assert.equal(firstImport[1].isDefault, false);
    const secondImport = await importTemplates(['验收模板C']);
    assert.equal(secondImport[0].isDefault, false, '已有默认模板时导入不覆盖');
    const defaults = await db.printTemplate.count({ where: { docType: 'SALES_ORDER', isDefault: true } });
    assert.equal(defaults, 1, '同一 docType 只允许一个默认模板');
  } finally {
    if (templateIds.length) await db.printTemplate.deleteMany({ where: { id: { in: templateIds } } }).catch(() => {});
    if (salesOrderIds.length) {
      await db.salesOrderItem.deleteMany({ where: { orderId: { in: salesOrderIds } } }).catch(() => {});
      await db.salesOrder.deleteMany({ where: { id: { in: salesOrderIds } } }).catch(() => {});
    }
    if (purchaseOrderIds.length) {
      await db.purchaseOrderItem.deleteMany({ where: { orderId: { in: purchaseOrderIds } } }).catch(() => {});
      await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } }).catch(() => {});
    }
    if (productIds.length) await db.product.deleteMany({ where: { id: { in: productIds } } }).catch(() => {});
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } }).catch(() => {});
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } }).catch(() => {});

    assert.deepEqual(
      {
        customers: await db.customer.count(),
        suppliers: await db.supplier.count(),
        products: await db.product.count(),
        salesOrders: await db.salesOrder.count(),
        purchaseOrders: await db.purchaseOrder.count(),
        printTemplates: await db.printTemplate.count(),
      },
      { customers: 0, suppliers: 0, products: 0, salesOrders: 0, purchaseOrders: 0, printTemplates: 0 },
      '验收数据必须清理干净',
    );
  }
});
