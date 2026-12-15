import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 78 项
 *
 * 孤儿上传文件的「批量差集」在真库上跑一遍：一次查询把 7 张表的引用文件名全部取回，
 * 图片变体地址（`?w=`）归一化到同一文件名，打印模板 `layout_json` 原文单独返回，
 * 未被任何表引用的文件名不得命中。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

const uuid = (n: number) => `00000000-0000-4000-8000-00000000${String(n).padStart(4, '0')}`;

test('孤儿上传批量差集：一次查询覆盖 7 张引用表（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { collectReferencedUploadNames } = await import('../src/lib/upload-orphan-sweeper');
  const db = getPrismaForSchema('public');
  const suffix = `v2191u${Date.now().toString(36)}`;

  const productImage = `/api/uploads/${uuid(1)}.png`;
  const variantImage = `/api/uploads/${uuid(2)}.png`;
  const variantForm = `/api/uploads/${uuid(3)}.png?w=320`;
  const orderAttachment = `/api/uploads/${uuid(4)}.pdf`;
  const logo = `/api/uploads/${uuid(5)}.png`;
  const stamp = `/api/uploads/${uuid(6)}.png`;
  const orphan = `/api/uploads/${uuid(9)}.png`;

  let productId = '';
  let orderId = '';
  let customerId = '';
  try {
    const customer = await db.customer.create({ data: { id: `c-${suffix}`, name: `验收客户-${suffix}`, pinyin: '' } });
    customerId = customer.id;
    const product = await db.product.create({
      data: { name: `验收孤儿商品-${suffix}`, pinyin: '', primaryUnit: '件', images: [productImage], hasMultiSpec: true },
    });
    productId = product.id;
    await db.productVariant.create({
      data: { productId: product.id, specName: '红', image: variantImage, barcode: `${suffix}-v1` },
    });
    const order = await db.salesOrder.create({
      data: {
        orderNo: `XSU${suffix}`,
        orderType: 'SALE',
        status: 'COMPLETED',
        orderDate: new Date('2026-12-10T12:00:00+08:00'),
        customerId,
        customerName: '验收客户',
        creatorId: `u-${suffix}`,
        creatorName: '验收脚本',
        totalQty: 1,
        receivableAmount: 1,
        receivedAmount: 0,
        unpaidAmount: 1,
        attachments: [orderAttachment, variantForm],
      },
    });
    orderId = order.id;
    await db.systemSetting.upsert({
      where: { id: 1 },
      create: { id: 1, shopLogoUrl: logo, shopStampUrl: stamp },
      update: { shopLogoUrl: logo, shopStampUrl: stamp },
    });

    const { names, layoutTexts } = await collectReferencedUploadNames('public');
    for (const [label, url, expected] of [
      ['商品图片', productImage, `${uuid(1)}.png`],
      ['规格图片', variantImage, `${uuid(2)}.png`],
      ['图片变体地址', variantForm, `${uuid(3)}.png`],
      ['销售单附件', orderAttachment, `${uuid(4)}.pdf`],
      ['店铺 Logo', logo, `${uuid(5)}.png`],
      ['店铺印章', stamp, `${uuid(6)}.png`],
    ] as const) {
      assert.equal(names.has(expected), true, `${label} 必须算引用`);
      assert.ok(url.length > 0);
    }
    assert.equal(names.has(`${uuid(9)}.png`), false, '未被引用的文件不命中');
    assert.ok(Array.isArray(layoutTexts));

    // 再插一条引用打印模板布局的字符串，验证 layout_json 原文单独返回（模板表结构较宽，走最小必填字段）
    const templateJson = { elements: [{ type: 'image', src: `/api/uploads/${uuid(7)}.png` }] };
    await db.printTemplate.create({
      data: {
        name: `验收模板-${suffix}`,
        docType: 'SALES_ORDER',
        isDefault: false,
        paperType: 'A4',
        widthMm: 210,
        heightMm: 297,
        layoutJson: templateJson,
      } as never,
    });
    const after = await collectReferencedUploadNames('public');
    assert.ok(after.layoutTexts.some((text) => text.includes(`${uuid(7)}.png`)), '打印模板布局里的文件算引用');
  } finally {
    await db.printTemplate.deleteMany({ where: { name: `验收模板-${suffix}` } }).catch(() => {});
    await db.productVariant.deleteMany({ where: { productId: productId || 'none' } }).catch(() => {});
    if (orderId) await db.salesOrder.deleteMany({ where: { id: orderId } }).catch(() => {});
    if (productId) await db.product.deleteMany({ where: { id: productId } }).catch(() => {});
    if (customerId) await db.customer.deleteMany({ where: { id: customerId } }).catch(() => {});
    await db.systemSetting.deleteMany({ where: { id: 1 } }).catch(() => {});
    assert.deepEqual(
      { products: await db.product.count(), variants: await db.productVariant.count(), sales: await db.salesOrder.count(), templates: await db.printTemplate.count(), settings: await db.systemSetting.count(), customers: await db.customer.count() },
      { products: 0, variants: 0, sales: 0, templates: 0, settings: 0, customers: 0 },
      '验收数据必须清理干净',
    );
  }
});
