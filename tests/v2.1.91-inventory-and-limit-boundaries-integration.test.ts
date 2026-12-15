import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 43 项
 *
 *  1. 盘点 `actualQty` 的 Decimal(12,2)：真库上 `1e13` 直接 numeric overflow（旧代码只判 `min(0)`，
 *     到数据库才炸，前端看到 500）；`0.005` 落库会被静默四舍五入成 0.01——所以应用层必须自己限制两位小数。
 *  2. 价格联想 `take: NaN`：真库/Prisma 层拒绝非整数 take（旧代码 `parseInt('abc')` → NaN 会直接 500），
 *     先判有限数再钳位是必要的。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('盘点数量与价格联想 limit 的数据库侧边界（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { hasAtMostDecimalPlaces } = await import('../src/lib/input-bounds');
  const db = getPrismaForSchema('public');
  const suffix = `v2191u${Date.now().toString(36)}`;
  const productIds: string[] = [];
  const stocktakeIds: string[] = [];

  try {
    const product = await db.product.create({
      data: { name: `验收盘点商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 0, initialStock: 0 },
    });
    productIds.push(product.id);
    const stocktake = await db.stocktakeOrder.create({
      data: { orderNo: `PDD-${suffix}`, orderDate: new Date('2026-12-10T12:00:00+08:00'), operatorId: `v2191-${suffix}`, operatorName: '验收脚本' },
    });
    stocktakeIds.push(stocktake.id);

    // 1.1 超出 Decimal(12,2) 的数量：数据库直接拒绝
    await assert.rejects(
      db.stocktakeItem.create({
        data: { orderId: stocktake.id, productId: product.id, productName: product.name, bookQty: 0, actualQty: 1e13, diffQty: 0 },
      }),
      // 不同引擎的错误文本不同，这里只要求「被拒绝」
      (err: unknown) => Boolean(err),
    );
    // 1.2 三位小数会被数据库静默四舍五入：应用层必须先拦
    assert.equal(hasAtMostDecimalPlaces(0.005, 2), false, '0.005 不是两位小数');
    const rounded = await db.stocktakeItem.create({
      data: { orderId: stocktake.id, productId: product.id, productName: product.name, bookQty: 0, actualQty: 0.005, diffQty: 0 },
    });
    assert.equal(Number(rounded.actualQty), 0.01, '数据库会把 0.005 存成 0.01（所以要在应用层拦住）');
    assert.equal(hasAtMostDecimalPlaces(0.01, 2), true);
    assert.equal(hasAtMostDecimalPlaces(9999999999.99, 2), true, '上限内的两位小数放行');

    // 2. take 非整数：Prisma 直接报错（旧代码把 parseInt 的 NaN 交下去就是 500）
    await assert.rejects(db.product.findMany({ take: Number.NaN }), (err: unknown) => Boolean(err));
    const okQuery = await db.product.findMany({ take: 15 });
    assert.equal(okQuery.length <= 15, true);
  } finally {
    if (stocktakeIds.length) {
      await db.stocktakeItem.deleteMany({ where: { orderId: { in: stocktakeIds } } }).catch(() => {});
      await db.stocktakeOrder.deleteMany({ where: { id: { in: stocktakeIds } } }).catch(() => {});
    }
    if (productIds.length) await db.product.deleteMany({ where: { id: { in: productIds } } }).catch(() => {});
    assert.deepEqual(
      { products: await db.product.count(), stocktakes: await db.stocktakeOrder.count(), stocktakeItems: await db.stocktakeItem.count() },
      { products: 0, stocktakes: 0, stocktakeItems: 0 },
      '验收数据必须清理干净',
    );
  }
});
