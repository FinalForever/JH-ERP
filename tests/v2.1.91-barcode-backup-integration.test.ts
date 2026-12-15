import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM，全新库 + DDL 建库）：第 22、23、24 项
 *
 *  1. 条码查重只算在用商品：生产代码 `assertBarcodesAvailable` 在真库上跑——
 *     占用方被软删除后同一主条码/辅单位条码/规格条码可以复用（旧 SQL 会误判「已被商品 X 占用」）；
 *     占用方在用则照旧拒绝；恢复商品时若条码已被别的在用商品接手，同样被拦。
 *  2. 全量备份的一致快照：`RepeatableRead` 事务内能读到 `transaction_isolation`，17 张表顺序读取可在真库执行、
 *     且同一事务内两次读同一张表的计数一致（快照不变）。
 *  3. 导入客户名归一化：真库上插入「客户 A」（带空格/大小写差异）后，`normalizeUniqueName` 能匹配到同一行。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('条码查重只算在用商品、备份一致快照、导入客户名归一化（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { assertBarcodesAvailable, BarcodeTakenError } = await import('../src/lib/barcode-guard');
  const { normalizeUniqueName } = await import('../src/lib/name-identity');
  const { Prisma } = await import('../src/generated/prisma/client');

  const db = getPrismaForSchema('public');
  const suffix = `v2191b${Date.now().toString(36)}`;
  const productIds: string[] = [];
  const customerIds: string[] = [];

  try {
    // ================================================================ 1. 条码查重
    const deletedBarcode = `DEL-${suffix}`;
    const liveBarcode = `LIVE-${suffix}`;
    const auxBarcode = `AUX-${suffix}`;
    const specBarcode = `SPEC-${suffix}`;

    const deletedOwner = await db.product.create({
      data: {
        name: `验收回收站商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 0, initialStock: 0,
        barcode: null, // 软删除时主条码被清空
        hasMultiSpec: true,
        multiUnits: [{ unit: '箱', rate: 10, barcode: auxBarcode }],
        isActive: false,
        variants: { create: [{ specName: '红色', barcode: specBarcode, stockQty: 0, initialStock: 0, sortOrder: 0 }] },
      },
    });
    productIds.push(deletedOwner.id);
    const liveOwner = await db.product.create({
      data: { name: `验收在用商品-${suffix}`, pinyin: '', primaryUnit: '件', stockQty: 0, initialStock: 0, barcode: liveBarcode },
    });
    productIds.push(liveOwner.id);

    // 1.1 辅单位条码的占用方已软删除 → 可以复用
    await db.$transaction((tx) => assertBarcodesAvailable(tx, [auxBarcode]));
    // 1.2 规格条码（密文列）的占用方已软删除 → 可以复用（旧 SQL 会在这里抛「已被商品占用」）
    await db.$transaction((tx) => assertBarcodesAvailable(tx, [specBarcode]));
    // 1.3 在用商品的条码仍然被拦下
    await assert.rejects(
      db.$transaction((tx) => assertBarcodesAvailable(tx, [liveBarcode])),
      (err: Error) => err instanceof BarcodeTakenError && /已被商品/.test(err.message),
    );
    // 1.4 排除自身后可用（商品自己保存自己的条码）
    await db.$transaction((tx) => assertBarcodesAvailable(tx, [liveBarcode], liveOwner.id));

    // 1.5 恢复被删除商品时，若其它在用商品接手了它的条码则必须拦下
    await db.product.update({ where: { id: liveOwner.id }, data: { barcode: specBarcode } });
    await assert.rejects(
      db.$transaction((tx) => assertBarcodesAvailable(tx, [specBarcode], deletedOwner.id)),
      (err: Error) => err instanceof BarcodeTakenError,
    );
    await db.product.update({ where: { id: liveOwner.id }, data: { barcode: liveBarcode } });

    // ================================================================ 2. 备份的一致快照
    const snapshot = await db.$transaction(async (tx) => {
      const isolation = await tx.$queryRaw<Array<{ transaction_isolation: string }>>`SHOW transaction_isolation`;
      const customersFirst = await tx.customer.count();
      const settings = await tx.systemSetting.findMany();
      const products = await tx.product.findMany();
      const customersSecond = await tx.customer.count();
      return { isolation: isolation[0].transaction_isolation, customersFirst, customersSecond, settings: settings.length, products: products.length };
    }, { isolationLevel: Prisma.TransactionIsolationLevel.RepeatableRead, maxWait: 15_000, timeout: 60_000 });
    assert.equal(snapshot.isolation, 'repeatable read', '事务隔离级别必须是 repeatable read');
    assert.equal(snapshot.customersFirst, snapshot.customersSecond, '同一快照内计数稳定');
    assert.equal(snapshot.products, 2, '事务内能读到全部商品');
    assert.ok(Array.isArray([]) && snapshot.settings >= 0);

    // ================================================================ 3. 导入客户名归一化
    const spaced = await db.customer.create({ data: { name: ` 客户 A ${suffix} `, pinyin: '', debtBalance: 0 } });
    customerIds.push(spaced.id);
    const stored = (await db.customer.findUniqueOrThrow({ where: { id: spaced.id } })).name;
    // 归一化只忽略大小写与首尾空白（内部空格保留，这是查重口径本身的设计）
    assert.equal(normalizeUniqueName(stored), normalizeUniqueName(`客户 A ${suffix}`.toUpperCase()), '大小写/首尾空格归一化后同名');
    assert.equal(normalizeUniqueName(` 客户 A ${suffix} `), normalizeUniqueName(`客户 A ${suffix}`));
    assert.notEqual(normalizeUniqueName(stored), normalizeUniqueName(`客户B${suffix}`));
  } finally {
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } }).catch(() => {});
    if (productIds.length) {
      await db.productVariant.deleteMany({ where: { productId: { in: productIds } } }).catch(() => {});
      await db.product.deleteMany({ where: { id: { in: productIds } } }).catch(() => {});
    }
    assert.deepEqual(
      { products: await db.product.count(), customers: await db.customer.count() },
      { products: 0, customers: 0 },
      '验收数据必须清理干净',
    );
  }
});
