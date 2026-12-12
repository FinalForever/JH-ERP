import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { UPLOAD_REFERENCE_TABLES, collectProductImageUrls, isUploadUrlReferenced, parseOwnedUploadUrl, removeUnreferencedProductUploads, uploadReferenceSql } from '../src/lib/product-image-orphan-cleanup';

const A = '/api/uploads/123e4567-e89b-12d3-a456-426614174000.png';
const B = '/api/uploads/123e4567-e89b-12d3-a456-426614174001.png';
const prismaSchema = readFileSync('prisma/schema.prisma', 'utf8');
const cleanupSource = readFileSync('src/lib/product-image-orphan-cleanup.ts', 'utf8');

test('商品主图与规格图共同进入图片移除检测', () => {
  assert.deepEqual(collectProductImageUrls([A], [{ image: B }, { image: null }]), [A, B]);
});

async function cleanup(previous: unknown[], current: unknown[], references: unknown[] = []) {
  const removed: string[] = [];
  const caches: string[] = [];
  await removeUnreferencedProductUploads(previous, current, 'jh_t_test', {
    removeIfUnreferenced: async (url, filename) => {
      if (isUploadUrlReferenced(references, url)) return;
      removed.push(filename);
      caches.push(filename);
    },
  });
  return { removed, caches };
}

test('editing product removes old primary image only after updated images no longer contain it', async () => {
  const result = await cleanup([A], [B]);
  assert.deepEqual(result.removed, ['123e4567-e89b-12d3-a456-426614174000.png']);
  assert.deepEqual(result.caches, result.removed);
});

test('another product, variant, independent order attachment, system logo/stamp, or print-template JSON keeps shared upload', async () => {
  const refs = [
    { images: [A] }, { image: A }, { attachments: [A] },
    { shop_logo_url: A, shop_stamp_url: A },
    { layout_json: { elements: [{ imageUrl: A }] } },
  ];
  for (const ref of refs) {
    const result = await cleanup([A], [], [ref]);
    assert.deepEqual(result.removed, []);
    assert.deepEqual(result.caches, []);
  }
});

test('订单商品图片由主档/规格关联派生，独立订单附件仍是引用', () => {
  const salesItem = /model SalesOrderItem \{([\s\S]*?)\n\}/.exec(prismaSchema)?.[1] || '';
  const purchaseItem = /model PurchaseOrderItem \{([\s\S]*?)\n\}/.exec(prismaSchema)?.[1] || '';
  assert.ok(salesItem && purchaseItem);
  assert.doesNotMatch(salesItem, /\b(?:image|attachments?)\b/i);
  assert.doesNotMatch(purchaseItem, /\b(?:image|attachments?)\b/i);
  assert.equal(isUploadUrlReferenced([{ productId: 'product-1', variantId: 'variant-1' }], A), false);
  assert.match(prismaSchema, /model SalesOrder \{[\s\S]*?attachments\s+String\[\]/);
  assert.match(prismaSchema, /model PurchaseOrder \{[\s\S]*?attachments\s+String\[\]/);
  assert.equal(isUploadUrlReferenced([{ attachments: [A] }], A), true);
});

test('数据库更新失败时清理函数不会执行，文件保持不变', async () => {
  const removed: string[] = [];
  const update = async () => { throw new Error('DB write failed'); };
  await assert.rejects(async () => {
    const prior = await update();
    await removeUnreferencedProductUploads([A], [], 'jh_t_test', {
      removeIfUnreferenced: async (_url, name) => { removed.push(name); },
    });
    return prior;
  }, /DB write failed/);
  assert.deepEqual(removed, []);
});

test('剩余共享 URL 引用会同时阻止源文件与变体缓存删除', async () => {
  assert.deepEqual(await cleanup([A], [], [{ attachment: A }]), { removed: [], caches: [] });
});

test('仅在源文件确认无引用时同时删除其变体缓存', async () => {
  assert.deepEqual(await cleanup([A], []), {
    removed: ['123e4567-e89b-12d3-a456-426614174000.png'],
    caches: ['123e4567-e89b-12d3-a456-426614174000.png'],
  });
});

test('v2.1.30 引用检查只查真正保存上传地址的列，与读授权一致，并在锁定引用表后检查和删除', () => {
  const sql = uploadReferenceSql('jh_t_demo');
  for (const fragment of [
    '"jh_t_demo"."products" WHERE $1 = ANY("images")',
    '"jh_t_demo"."product_variants" WHERE "image" = $1',
    '"jh_t_demo"."sales_orders" WHERE $1 = ANY("attachments")',
    '"jh_t_demo"."purchase_orders" WHERE $1 = ANY("attachments")',
    '"jh_t_demo"."fund_flows" WHERE $1 = ANY("attachments")',
    '"shop_logo_url" = $1 OR "shop_stamp_url" = $1',
    'strpos("layout_json"::text, $2) > 0',
  ]) assert.ok(sql.includes(fragment), fragment);
  assert.deepEqual([...UPLOAD_REFERENCE_TABLES].sort(), ['fund_flows', 'print_templates', 'product_variants', 'products', 'purchase_orders', 'sales_orders', 'system_settings']);
  const access = readFileSync('src/lib/upload-access.ts', 'utf8');
  for (const model of ['product.findFirst', 'productVariant.findFirst', 'salesOrder.findFirst', 'purchaseOrder.findFirst', 'fundFlow.findFirst', 'shopLogoUrl', 'shopStampUrl', 'printTemplate.findMany']) {
    assert.ok(access.includes(model), `upload-access 仍以 ${model} 授权；新增引用位置时必须同步 uploadReferenceSql`);
  }
  assert.doesNotMatch(cleanupSource, /to_jsonb\(row_data\)/, '不再全表 to_jsonb 扫描');
  assert.doesNotMatch(cleanupSource, /FROM pg_namespace/, 'public 账套也只检查自己的 Schema');
  assert.match(cleanupSource, /SET LOCAL lock_timeout = '3s'/);
  const lockIndex = cleanupSource.indexOf('IN SHARE MODE');
  const referenceScanIndex = cleanupSource.indexOf('uploadReferenceSql(tenantSchema)');
  const deleteIndex = cleanupSource.indexOf('await disposeUploadFile(');
  assert.ok(lockIndex >= 0 && lockIndex < referenceScanIndex && referenceScanIndex < deleteIndex);
  assert.match(cleanupSource, /'\.upload-auth', `\$\{filename\}\.json`/);
  assert.match(cleanupSource, /await deleteImageVariantCache\(tenantSchema, filename\)/);
});

test('v2.1.30 后台孤儿清理：只处理足够旧的 UUID 文件，先进回收站，可关闭', () => {
  const sweeper = readFileSync('src/lib/upload-orphan-sweeper.ts', 'utf8');
  const runtimeSettings = readFileSync('src/lib/platform-runtime-settings.ts', 'utf8');
  assert.match(runtimeSettings, /minAgeHours: 72/);
  assert.match(runtimeSettings, /trashDays: 30/);
  assert.match(runtimeSettings, /enabled: stored\.uploadOrphanSweepEnabled \?\? envEnabled/);
  assert.match(sweeper, /uploadSettings\.minAgeHours \* HOUR/);
  assert.match(sweeper, /uploadSettings\.trashDays \* DAY/);
  assert.match(sweeper, /removeUploadIfUnreferenced\(schema, name, 'trash'\)/);
  assert.match(sweeper, /parseOwnedUploadUrl\(`\/api\/uploads\/\$\{name\}`\)/);
  assert.match(readFileSync('src/instrumentation-node.ts', 'utf8'), /startUploadOrphanSweeper\(\)/);
});

test('未知、畸形、外部和路径穿越 URL 不会被当作本地上传文件', async () => {
  for (const value of ['https://example.test/a.png', '/uploads/a.png', '/api/uploads/../../secret', '/api/uploads/not-a-uuid.png', '/api/uploads/123e4567-e89b-12d3-a456-426614174000.png?x=1']) {
    assert.equal(parseOwnedUploadUrl(value), null);
  }
  assert.deepEqual(await cleanup(['/api/uploads/not-a-uuid.png', 'https://example.test/a.png'], []), { removed: [], caches: [] });
});
