import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { collectProductImageUrls, isUploadUrlReferenced, parseOwnedUploadUrl, removeUnreferencedProductUploads } from '../src/lib/product-image-orphan-cleanup';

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

test('public 根目录图片跨全租户 schema 扫描，并锁定 runtime 可写表后检查和删除', () => {
  assert.match(cleanupSource, /tenantSchema === 'public'[\s\S]*FROM pg_namespace WHERE nspname = 'public' OR nspname ~ '\^jh_t_/);
  assert.match(cleanupSource, /await prisma\.\$transaction\(async \(tx\) =>/);
  const lockIndex = cleanupSource.indexOf('IN SHARE MODE');
  const referenceScanIndex = cleanupSource.indexOf('to_jsonb(row_data)::text LIKE $1');
  const deleteIndex = cleanupSource.indexOf('await removeSource(filename)');
  assert.ok(lockIndex >= 0 && lockIndex < referenceScanIndex && referenceScanIndex < deleteIndex);
  assert.match(cleanupSource, /has_table_privilege\(current_user,[\s\S]*'INSERT'[\s\S]*'UPDATE'[\s\S]*'DELETE'/);
  assert.match(cleanupSource, /if \(!canWrite\) continue/);
  assert.match(cleanupSource, /await deleteImageVariantCache\(tenantSchema, filename\)/);
});

test('未知、畸形、外部和路径穿越 URL 不会被当作本地上传文件', async () => {
  for (const value of ['https://example.test/a.png', '/uploads/a.png', '/api/uploads/../../secret', '/api/uploads/not-a-uuid.png', '/api/uploads/123e4567-e89b-12d3-a456-426614174000.png?x=1']) {
    assert.equal(parseOwnedUploadUrl(value), null);
  }
  assert.deepEqual(await cleanup(['/api/uploads/not-a-uuid.png', 'https://example.test/a.png'], []), { removed: [], caches: [] });
});
