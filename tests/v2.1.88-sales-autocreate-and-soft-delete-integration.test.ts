import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.88 真库集成（PGlite / PostgreSQL 17.5 WASM）：
 *
 * 1. **销售改单自动建品**：`PUT /api/sales/[id]` 现在与开单共用 `resolveSalesOrderProductIds`
 *    （`src/lib/sales-product-autocreate.ts`，测试跑的就是这份生产代码）——同单两行同一个新商品只建
 *    1 个档案、撞库同名同规格复用已有商品、撞库同名多规格与异常 `variantId` 被拦；`jh-erp:product-
 *    identity-unique` 咨询锁在真引擎上确实被持有（`pg_locks` 可查），并且在 `sales_orders ... FOR UPDATE`
 *    之前取、随事务提交释放。
 * 2. **软删除往来方闸门**：软删除客户开/改销售退货单被拒（`salesCreateCustomerBlockReason` /
 *    `salesCustomerSwitchBlockReason` 真实读库行的 `is_active`）；停用（`is_enabled=false, is_active=true`）
 *    客户的退货豁免仍保留；进货改单切换到软删除供应商被拒（`purchaseSupplierSwitchBlockReason`）。
 *
 * 说明：路由带登录态与二次验证，这里按路由**同一顺序、同一组生产函数**在真实引擎上跑；
 * 路由源码契约由 `tests/v2.1.88-sales-autocreate-and-soft-delete-guards.test.ts` 与
 * `tests/v2.1.84-lock-order-and-return-guards.test.ts` 钉住。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

type SalesItemInput = {
  productId?: string | null;
  variantId?: string | null;
  productName: string;
  spec?: string | null;
  skuCode?: string | null;
  barcode?: string | null;
  unit?: string | null;
  unitRate?: number | null;
  qty: number;
  unitPrice: number;
};

test('销售改单自动建品与软删除往来方闸门（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { acquireProductIdentityLock, hasNewProductRows, resolveSalesOrderProductIds } = await import('../src/lib/sales-product-autocreate');
  const { salesCreateCustomerBlockReason, salesCustomerSwitchBlockReason, purchaseSupplierSwitchBlockReason } = await import('../src/lib/party-document-guards');
  const { lockCustomers, lockProducts, lockSuppliers, sortedUniqueIds } = await import('../src/lib/row-locks');

  const db = getPrismaForSchema('public');
  const suffix = `v2188${Date.now().toString(36)}`;
  const productIds: string[] = [];
  const salesOrderIds: string[] = [];
  const purchaseOrderIds: string[] = [];
  const customerIds: string[] = [];
  const supplierIds: string[] = [];

  try {
    // ---------------------------------------------------------------- 造数（真实行，密文字段走 Prisma 解密）
    const reuseName = `验收复用商品-${suffix}`;
    const multiName = `验收多规格商品-${suffix}`;
    const newName = `验收改单新商品-${suffix}`;

    const reuseProduct = await db.product.create({
      data: { name: reuseName, pinyin: '', spec: '500g', stockQty: 3, initialStock: 3, costPrice: 6, purchasePrice: 6, initialCost: 6, primaryUnit: '件' },
    });
    const multiProduct = await db.product.create({
      data: { name: multiName, pinyin: '', hasMultiSpec: true, specLabel: '颜色', stockQty: 5, initialStock: 5 },
    });
    const multiVariant = await db.productVariant.create({
      data: { productId: multiProduct.id, specName: '红色', stockQty: 5, initialStock: 5, initialCost: 2, purchasePrice: 2, sortOrder: 0 },
    });
    productIds.push(reuseProduct.id, multiProduct.id);

    const customerActive = await db.customer.create({ data: { name: `验收在用客户-${suffix}`, pinyin: '' } });
    const customerDeleted = await db.customer.create({ data: { name: `验收已删客户-${suffix}`, pinyin: '', isActive: false } });
    const customerDisabled = await db.customer.create({ data: { name: `验收停用客户-${suffix}`, pinyin: '', isEnabled: false } });
    customerIds.push(customerActive.id, customerDeleted.id, customerDisabled.id);

    const supplierActive = await db.supplier.create({ data: { name: `验收在用供应商-${suffix}`, pinyin: '' } });
    const supplierActive2 = await db.supplier.create({ data: { name: `验收另一供应商-${suffix}`, pinyin: '' } });
    const supplierDeleted = await db.supplier.create({ data: { name: `验收已删供应商-${suffix}`, pinyin: '', isActive: false } });
    supplierIds.push(supplierActive.id, supplierActive2.id, supplierDeleted.id);

    const createSalesOrder = async (orderType: 'SALE' | 'RETURN', customer: { id: string; name: string }, label: string) => {
      const order = await db.salesOrder.create({
        data: {
          orderNo: `${orderType === 'RETURN' ? 'XST' : 'XSD'}-${label}-${suffix}`,
          orderType,
          status: 'COMPLETED',
          orderDate: new Date('2026-12-15T04:00:00.000Z'),
          customerId: customer.id,
          customerName: customer.name,
          creatorId: 'v2188-tester',
          creatorName: '验收脚本',
          totalQty: 2,
          goodsAmount: 20,
          discountedAmount: 20,
          receivableAmount: 20,
          receivedAmount: 0,
          unpaidAmount: 20,
          paymentStatus: 'UNPAID',
          items: {
            create: [{
              lineNo: 1, productId: reuseProduct.id, productName: reuseProduct.name,
              unit: '件', unitRate: 1, qty: 2, unitPrice: 10, amount: 20,
            }],
          },
        },
      });
      salesOrderIds.push(order.id);
      return order;
    };

    const saleOrder = await createSalesOrder('SALE', customerActive, 'sale');
    const returnOrder = await createSalesOrder('RETURN', customerActive, 'return');

    const liveProductIdsByName = async (name: string) => {
      // 商品名是密文：在已解密的 Prisma 结果里比对（不写密文 where，避免另起连接全表解密）
      const rows = await db.product.findMany({ select: { id: true, name: true } });
      return rows.filter((row) => row.name === name).map((row) => row.id);
    };

    // ---------------------------------------------------------------- 反向对照：旧 PUT 的写法在同一库上建出 2 个重复档案
    const controlName = `验收旧写法对照商品-${suffix}`;
    const controlProductCount = await db.$transaction(async (tx) => {
      // 旧 PUT /api/sales/[id]：逐行 `tx.product.create`，不查重、不去重、不看 variantId、不取咨询锁
      for (let index = 0; index < 2; index++) {
        await tx.product.create({
          data: {
            name: controlName, pinyin: '', spec: null, skuCode: null, barcode: null,
            primaryUnit: '件', wholesalePrice: 12, retailPrice: 12, stockQty: 0,
          },
        });
      }
      const rows = await tx.product.findMany({ select: { id: true, name: true } });
      return rows.filter((row) => row.name === controlName).length;
    });
    productIds.push(...(await liveProductIdsByName(controlName)));
    assert.equal(controlProductCount, 2, '旧写法（逐行 product.create）在同一张单里确实会建出 2 个同名同规格商品——正是本次要堵的窗口');

    // ================================================================ 1. 锁序：咨询锁在 sales_orders FOR UPDATE 之前，提交即释放
    const lockProbe = await db.$transaction(async (tx) => {
      await acquireProductIdentityLock(tx);
      const advisory = (await tx.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
      `)[0].n;
      // 与 PUT 同序：咨询锁（第一句）→ 主单据行锁
      const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM sales_orders WHERE id = ${saleOrder.id} FOR UPDATE`;
      const advisoryAfterRowLock = (await tx.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory' AND pid = pg_backend_pid()
      `)[0].n;
      return { advisory, advisoryAfterRowLock, locked: locked.length };
    });
    assert.equal(lockProbe.advisory, 1, '事务级咨询锁在真实引擎上确实被持有');
    assert.equal(lockProbe.locked, 1, '咨询锁之后再拿主单据行锁可以正常执行');
    assert.equal(lockProbe.advisoryAfterRowLock, 1, '两把锁可以同时持有（顺序：咨询锁 → 行锁）');
    assert.equal(
      (await db.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'`)[0].n,
      0,
      '咨询锁随事务提交释放（不会留给下一个事务）',
    );

    // ================================================================ 2. 改单：同单两行同一个新商品只建 1 个档案
    assert.equal(hasNewProductRows([{ productId: reuseProduct.id }, { productId: null }]), true);
    const editResult = await db.$transaction(async (tx) => {
      const items: SalesItemInput[] = [
        { productName: newName, unit: '件', unitRate: 1, qty: 1, unitPrice: 12 },
        { productName: newName, unit: '件', unitRate: 1, qty: 3, unitPrice: 12 },
      ];
      // 与 PUT /api/sales/[id] 同序：咨询锁（有 !productId 行就先取）→ 主单据 → 客户 → 商品
      if (hasNewProductRows(items)) await acquireProductIdentityLock(tx);
      await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${saleOrder.id} FOR UPDATE`;
      const lockedOrder = await tx.salesOrder.findUnique({ where: { id: saleOrder.id }, include: { items: true } });
      assert.ok(lockedOrder);
      await lockCustomers(tx, [lockedOrder.customerId, lockedOrder.customerId]);
      const lockedCustomer = await tx.customer.findUnique({ where: { id: lockedOrder.customerId } });
      assert.ok(lockedCustomer);
      assert.equal(salesCustomerSwitchBlockReason(lockedOrder.orderType, { isActive: lockedCustomer.isActive, isEnabled: lockedCustomer.isEnabled }), null);

      const resolution = await resolveSalesOrderProductIds(tx, { schema: 'public', items, autoCreate: true });
      await lockProducts(tx, sortedUniqueIds(resolution.productIds));
      await tx.salesOrderItem.deleteMany({ where: { orderId: lockedOrder.id } });
      const saved = await tx.salesOrder.update({
        where: { id: lockedOrder.id },
        data: {
          totalQty: 4,
          goodsAmount: 48,
          discountedAmount: 48,
          receivableAmount: 48,
          unpaidAmount: 48,
          items: {
            create: resolution.productIds.map((productId, index) => ({
              lineNo: index + 1, productId, productName: items[index].productName,
              unit: '件', unitRate: 1, qty: items[index].qty, unitPrice: items[index].unitPrice, amount: 12 * items[index].qty,
            })),
          },
        },
        include: { items: true },
      });
      return { resolution, saved };
    });

    assert.equal(editResult.resolution.productIds[0], editResult.resolution.productIds[1], '两行拿到同一个商品 ID');
    assert.equal(editResult.resolution.autoProducts[0]!.created, true);
    assert.equal(editResult.saved.items.length, 2);
    assert.equal(new Set(editResult.saved.items.map((item) => item.productId)).size, 1, '两张明细挂在同一个商品上');
    const createdByName = await liveProductIdsByName(newName);
    assert.equal(createdByName.length, 1, '同一张改单里同一个新商品只建了 1 个商品档案（旧代码会建 2 个）');
    productIds.push(...createdByName);

    // ================================================================ 3. 撞库：同名同规格复用已有商品，不再建重复档案
    const reuseBefore = await liveProductIdsByName(reuseName);
    const reuseResolution = await db.$transaction(async (tx) => {
      await acquireProductIdentityLock(tx);
      return resolveSalesOrderProductIds(tx, {
        schema: 'public',
        autoCreate: true,
        items: [{ productName: reuseName, spec: '500g', unit: '件', unitRate: 1, unitPrice: 9 }],
      });
    });
    assert.equal(reuseResolution.productIds[0], reuseProduct.id, '命中同名同规格商品后直接复用');
    assert.equal(reuseResolution.autoProducts[0]!.created, false);
    assert.equal(reuseResolution.autoProducts[0]!.unitCost, 6, '成本取已有档案（与开单同一口径）');
    assert.deepEqual(await liveProductIdsByName(reuseName), reuseBefore, '复用不产生新档案');

    // ================================================================ 4. 撞库同名多规格 / 异常 variantId：拒单且不留档案
    const multiBefore = await liveProductIdsByName(multiName);
    await assert.rejects(
      db.$transaction(async (tx) => {
        await acquireProductIdentityLock(tx);
        return resolveSalesOrderProductIds(tx, {
          schema: 'public',
          autoCreate: true,
          items: [{ productName: multiName, spec: '红色', unit: '件', unitRate: 1, unitPrice: 20 }],
        });
      }),
      /已存在于多规格商品档案，请先选择商品并指定具体规格\/型号/,
    );
    assert.deepEqual(await liveProductIdsByName(multiName), multiBefore, '拦截时没有留下半个档案');
    assert.equal(await db.productVariant.count({ where: { productId: multiProduct.id } }), 1, '多规格规格行原样未动');

    const variantGuardName = `验收异常商品-${suffix}`;
    await assert.rejects(
      db.$transaction(async (tx) => {
        await acquireProductIdentityLock(tx);
        return resolveSalesOrderProductIds(tx, {
          schema: 'public',
          autoCreate: true,
          items: [{ productName: variantGuardName, variantId: multiVariant.id, unit: '件', unitRate: 1, unitPrice: 20 }],
        });
      }),
      /第 1 行新商品不能指定已有规格 ID/,
    );
    assert.deepEqual(await liveProductIdsByName(variantGuardName), [], '异常 variantId 没有建出商品');

    // ================================================================ 5. 软删除客户：开单（含退货单）一律拒绝
    /** 与 `POST /api/sales` 同序：咨询锁 → 客户行锁 → 闸门 → 建单 */
    const attemptCreateReturn = (customerId: string, label: string) =>
      db.$transaction(async (tx) => {
        if (hasNewProductRows([{ productId: reuseProduct.id }])) await acquireProductIdentityLock(tx);
        const lockedCustomers = await tx.$queryRaw<Array<{ id: string; name: string; is_default_walk_in: boolean; is_active: boolean; is_enabled: boolean }>>`
          SELECT id, name, is_default_walk_in, is_active, is_enabled FROM customers WHERE id = ${customerId} FOR UPDATE
        `;
        assert.equal(lockedCustomers.length, 1);
        const blockReason = salesCreateCustomerBlockReason('RETURN', {
          isActive: lockedCustomers[0].is_active,
          isEnabled: lockedCustomers[0].is_enabled,
        });
        if (blockReason) throw new Error(blockReason);
        return tx.salesOrder.create({
          data: {
            orderNo: `XST-${label}-${suffix}`,
            orderType: 'RETURN',
            status: 'COMPLETED',
            orderDate: new Date('2026-12-15T04:00:00.000Z'),
            customerId,
            customerName: lockedCustomers[0].name,
            creatorId: 'v2188-tester',
            creatorName: '验收脚本',
            totalQty: 1, goodsAmount: 10, discountedAmount: 10, receivableAmount: 10, receivedAmount: 0, unpaidAmount: 10,
            paymentStatus: 'UNPAID',
            items: { create: [{ lineNo: 1, productId: reuseProduct.id, productName: reuseProduct.name, unit: '件', unitRate: 1, qty: 1, unitPrice: 10, amount: 10 }] },
          },
        });
      });

    const returnCountBefore = await db.salesOrder.count({ where: { orderType: 'RETURN' } });
    // 反向对照：旧口径（is_active 只拦非退货单）会把软删除客户的退货单放行——本次要堵的就是这个窗口
    const oldGuardBlocks = (orderType: string, customer: { isActive: boolean }) => orderType !== 'RETURN' && !customer.isActive;
    assert.equal(oldGuardBlocks('RETURN', { isActive: false }), false, '旧口径对退货单不看 is_active（等于放行）');
    assert.notEqual(salesCreateCustomerBlockReason('RETURN', { isActive: false, isEnabled: true }), null, '新口径一律拒绝');
    await assert.rejects(
      attemptCreateReturn(customerDeleted.id, 'deleted'),
      /所选客户已删除，不能新建单据；请先恢复客户档案/,
      '软删除客户连退货单都不能开（旧代码对 RETURN 直接放行）',
    );
    assert.equal(await db.salesOrder.count({ where: { orderType: 'RETURN' } }), returnCountBefore, '被拒后没有多出退货单');

    // 停用（is_enabled=false, is_active=true）客户：退货豁免仍保留
    const disabledReturn = await attemptCreateReturn(customerDisabled.id, 'disabled');
    salesOrderIds.push(disabledReturn.id);
    assert.equal(disabledReturn.orderType, 'RETURN');
    assert.equal(
      salesCreateCustomerBlockReason('SALE', { isActive: true, isEnabled: false }),
      '所选客户已停用，不能新建销售单',
      '停用客户仍不能新开销售单（豁免只给退货）',
    );

    // ================================================================ 6. 改单切换客户：软删除一律拒绝，停用只对原退货单豁免
    /** 与 `PUT /api/sales/[id]` 同序：主单据 → 客户（新旧一起锁）→ 持锁读新客户 → 闸门 → 更新 */
    const attemptCustomerSwitch = (orderId: string, newCustomerId: string) =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM sales_orders WHERE id = ${orderId} FOR UPDATE`;
        const oldOrder = await tx.salesOrder.findUnique({ where: { id: orderId } });
        assert.ok(oldOrder);
        await lockCustomers(tx, [oldOrder.customerId, newCustomerId]);
        const newCust = await tx.customer.findUnique({ where: { id: newCustomerId } });
        assert.ok(newCust);
        if (newCustomerId !== oldOrder.customerId) {
          const blockReason = salesCustomerSwitchBlockReason(oldOrder.orderType, { isActive: newCust.isActive, isEnabled: newCust.isEnabled });
          if (blockReason) throw new Error(blockReason);
        }
        return tx.salesOrder.update({ where: { id: orderId }, data: { customerId: newCust.id, customerName: newCust.name } });
      });

    await assert.rejects(attemptCustomerSwitch(saleOrder.id, customerDeleted.id), /所选客户已删除，不能改为该客户/);
    assert.equal((await db.salesOrder.findUnique({ where: { id: saleOrder.id } }))!.customerId, customerActive.id, '被拒后客户没有变');
    await assert.rejects(attemptCustomerSwitch(returnOrder.id, customerDeleted.id), /所选客户已删除，不能改为该客户/, '退货单也不能换到已删除客户');
    assert.equal((await db.salesOrder.findUnique({ where: { id: returnOrder.id } }))!.customerId, customerActive.id);
    await assert.rejects(attemptCustomerSwitch(saleOrder.id, customerDisabled.id), /所选客户已停用，不能改为该客户/);
    assert.equal((await db.salesOrder.findUnique({ where: { id: saleOrder.id } }))!.customerId, customerActive.id);

    const switchedReturn = await attemptCustomerSwitch(returnOrder.id, customerDisabled.id);
    assert.equal(switchedReturn.customerId, customerDisabled.id, '原单是退货单时换到停用客户仍允许（v2.1.23 豁免保留）');

    // ================================================================ 7. 进货改单切换供应商：软删除一律拒绝
    const purchaseOrder = await db.purchaseOrder.create({
      data: {
        orderNo: `JHC-${suffix}`,
        status: 'COMPLETED',
        orderDate: new Date('2026-12-15T04:00:00.000Z'),
        supplierId: supplierActive.id,
        supplierName: supplierActive.name,
        creatorId: 'v2188-tester',
        creatorName: '验收脚本',
        totalQty: 1,
        payableAmount: 10,
        paidAmount: 0,
        unpaidAmount: 10,
        paymentStatus: 'UNPAID',
        items: { create: [{ lineNo: 1, productId: reuseProduct.id, productName: reuseProduct.name, unit: '件', unitRate: 1, qty: 1, unitPrice: 10, amount: 10 }] },
      },
    });
    purchaseOrderIds.push(purchaseOrder.id);

    /** 与 `PUT /api/purchases/[id]` 同序：主单据 → lockSuppliers(新旧) → 持锁读新供应商 → 闸门 → 更新 */
    const attemptSupplierSwitch = (newSupplierId: string) =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT id FROM purchase_orders WHERE id = ${purchaseOrder.id} FOR UPDATE`;
        const existing = await tx.purchaseOrder.findUnique({ where: { id: purchaseOrder.id } });
        assert.ok(existing);
        await lockSuppliers(tx, [existing.supplierId, newSupplierId]);
        const newSup = await tx.supplier.findUnique({ where: { id: newSupplierId } });
        assert.ok(newSup);
        if (newSupplierId !== existing.supplierId) {
          const blockReason = purchaseSupplierSwitchBlockReason({ isActive: newSup.isActive });
          if (blockReason) throw new Error(blockReason);
        }
        return tx.purchaseOrder.update({ where: { id: purchaseOrder.id }, data: { supplierId: newSup.id, supplierName: newSup.name } });
      });

    await assert.rejects(attemptSupplierSwitch(supplierDeleted.id), /所选供应商已停用或删除，不能改为该供应商/);
    assert.equal((await db.purchaseOrder.findUnique({ where: { id: purchaseOrder.id } }))!.supplierId, supplierActive.id, '被拒后供应商没有变');
    const switchedSupplier = await attemptSupplierSwitch(supplierActive2.id);
    assert.equal(switchedSupplier.supplierId, supplierActive2.id, '换到启用中的供应商照常放行（闸门不误拦）');
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    // 商品名是密文：先按已解密名称找出本轮可能遗留的商品（失败路径上可能多建过档案），再连同已登记的一起删
    try {
      const leftoversByName = (await db.product.findMany({ select: { id: true, name: true } }))
        .filter((row) => row.name === `验收复用商品-${suffix}` || row.name === `验收多规格商品-${suffix}`
          || row.name === `验收改单新商品-${suffix}` || row.name === `验收异常商品-${suffix}`
          || row.name === `验收旧写法对照商品-${suffix}`)
        .map((row) => row.id);
      for (const id of leftoversByName) if (!productIds.includes(id)) productIds.push(id);
    } catch {
      // 清理阶段不再因读数失败而掩盖真正的失败原因
    }
    if (salesOrderIds.length) {
      await db.salesOrderItem.deleteMany({ where: { orderId: { in: salesOrderIds } } });
      await db.salesOrder.deleteMany({ where: { id: { in: salesOrderIds } } });
    }
    if (purchaseOrderIds.length) {
      await db.purchaseOrderItem.deleteMany({ where: { orderId: { in: purchaseOrderIds } } });
      await db.purchaseOrder.deleteMany({ where: { id: { in: purchaseOrderIds } } });
    }
    if (productIds.length) {
      await db.productVariant.deleteMany({ where: { productId: { in: productIds } } });
      await db.product.deleteMany({ where: { id: { in: productIds } } });
    }
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } });
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });

    const leftovers = {
      products: await db.product.count({ where: { id: { in: productIds } } }),
      variants: await db.productVariant.count({ where: { productId: { in: productIds } } }),
      customers: await db.customer.count({ where: { id: { in: customerIds } } }),
      suppliers: await db.supplier.count({ where: { id: { in: supplierIds } } }),
      salesOrders: await db.salesOrder.count({ where: { id: { in: salesOrderIds } } }),
      purchaseOrders: await db.purchaseOrder.count({ where: { id: { in: purchaseOrderIds } } }),
      anyProducts: await db.product.count(),
      anySalesOrders: await db.salesOrder.count(),
      anyPurchaseOrders: await db.purchaseOrder.count(),
    };
    assert.deepEqual(
      leftovers,
      { products: 0, variants: 0, customers: 0, suppliers: 0, salesOrders: 0, purchaseOrders: 0, anyProducts: 0, anySalesOrders: 0, anyPurchaseOrders: 0 },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});
