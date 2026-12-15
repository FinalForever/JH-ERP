import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 22–26 项）：条码查重只算在用商品、全量备份一致快照、导入客户名归一化匹配、
 * 商品改名不再做事务外密文全表扫描、移动端客户详情页对停用客户隐藏「开单」
 *
 *  1. `src/lib/barcode-guard.ts` 四段查重都没筛 `is_active`：软删除的商品主条码会被清空（允许复用），
 *     但辅单位/规格条码仍留在档案里，于是回收站里的旧条码会把新商品永久挡住。
 *  2. `POST /api/settings/backup` 的 17 张表要在同一个 RepeatableRead 事务里读，否则导出中途有人开单
 *     会得到「销售单有了、明细没有」的悬空外键。
 *  3. `POST /api/sales/import` 批内刷新按 `normalizeUniqueName` 匹配客户名。
 *  4. `PATCH /api/products/[id]` 删掉事务外的 `where: { name: nextName }` 密文全表解密预检。
 *  5. 移动端客户详情页对已停用/已删除客户隐藏「开单」。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

// ================================================================ 22. 条码查重只算在用商品

test('v2.1.91 条码查重：四段 SQL 全部只算 is_active = true 的商品', () => {
  const source = read('src/lib/barcode-guard.ts');
  // products 表两段
  assert.equal((source.match(/AND p\.is_active = true AND p\.id <> \$\{exclude\}/g) || []).length, 2, 'products 主条码与辅单位条码两段都要筛');
  // product_variants 两段：sub_prices 联表 + 规格条码逐行解密
  assert.equal((source.match(/JOIN products p ON p\.id = v\.product_id AND p\.is_active = true/g) || []).length, 2, '规格两段都要 join 在用商品');
  assert.match(source, /SELECT v\.product_id, v\.barcode FROM product_variants v\s*JOIN products p ON p\.id = v\.product_id AND p\.is_active = true\s*WHERE v\.barcode IS NOT NULL AND v\.barcode <> '' AND v\.product_id <> \$\{exclude\}/);
  // 主条码那两段不能再出现不带 is_active 的旧条件
  assert.doesNotMatch(source, /= ANY\(\$\{codes\}::text\[\]\) AND p\.id <> \$\{exclude\}/);
  assert.doesNotMatch(source, /FROM product_variants WHERE barcode IS NOT NULL/);
});

test('v2.1.91 商品恢复：条码查重在身份锁内重算（含辅单位与规格条码）', () => {
  const source = read('src/app/api/products/[id]/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));
  const identityLock = patch.indexOf('pg_advisory_xact_lock(hashtext(${identityLockName}))');
  const barcodeCheck = patch.indexOf('await assertBarcodesAvailable(tx, candidateBarcodes, id);');
  const restoreFlag = patch.indexOf('if (body.isActive === true && existing.isActive === false)');
  assert.ok(identityLock > 0 && barcodeCheck > identityLock, '条码查重必须在商品身份咨询锁之后（事务内）');
  assert.match(patch, /const candidateBarcodes = \[/);
  assert.match(patch, /collectBarcodeValues\(body\.multiUnits === undefined \? existing\.multiUnits : body\.multiUnits\)/);
  assert.match(patch, /collectBarcodeValues\(incomingVariants === null \? existing\.variants : incomingVariants\)/);
  // 恢复分支要么显式再查一次，要么由这一句统一覆盖（当前实现靠统一调用覆盖，注释里写明理由）
  assert.ok(restoreFlag > 0 || /从回收站恢复商品/.test(patch), '恢复商品的分支要有明确说明/判定');
  assert.match(patch, /恢复时必须确认它们没有被别的在用商品接手/);
});

// ================================================================ 23. 全量备份一致快照

test('v2.1.91 全量备份：17 张表在同一个 RepeatableRead 事务内顺序读取', () => {
  const source = read('src/app/api/settings/backup/route.ts');
  assert.match(source, /await prisma\.\$transaction\(async \(tx\) => \[/);
  assert.match(source, /isolationLevel: Prisma\.TransactionIsolationLevel\.RepeatableRead/);
  assert.doesNotMatch(source, /await Promise\.all\(\[\s*prisma\.systemSetting\.findMany\(\)/);
  const tables = ['systemSetting', 'printTemplate', 'fundAccount', 'product', 'productVariant', 'customer', 'customerPrice', 'supplier',
    'salesOrder', 'purchaseOrder', 'purchaseReturn', 'inventoryLog', 'stocktakeOrder', 'fundFlow', 'paymentAllocation', 'docSequence', 'customerOpeningDebt'];
  for (const table of tables) {
    assert.match(source, new RegExp(`await tx\\.${table}\\.findMany\\(`), `${table} 必须走事务内 tx`);
  }
  assert.equal((source.match(/await tx\.\w+\.findMany\(/g) || []).length, 17, '17 张表都在事务内');
  assert.match(source, /maxWait: 15_000,\s*timeout: 120_000,/);
});

// ================================================================ 24. 导入批内客户名归一化

test('v2.1.91 销售导入：批内刷新客户按 normalizeUniqueName 匹配', () => {
  const source = read('src/app/api/sales/import/route.ts');
  assert.match(source, /const wantedKeys = new Set\(batchCustomerNames\.map\(normalizeUniqueName\)\);/);
  // v2.1.91（第 88 项）：批内重查同时排除已软删除客户
  assert.match(source, /\.filter\(\(row\) => row\.isActive === true && wantedKeys\.has\(normalizeUniqueName\(row\.name\)\)\)/);
  assert.doesNotMatch(source, /const wantedNames = new Set\(batchCustomerNames\);/);
});

// ================================================================ 25. 商品改名不再做事务外密文扫描

test('v2.1.91 商品改名：事务外不再用密文 where 查同名商品', () => {
  const source = read('src/app/api/products/[id]/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));
  assert.doesNotMatch(patch, /prisma\.product\.findMany\(\{\s*where: \{ id: \{ not: id \}, name: nextName \}/);
  assert.doesNotMatch(patch, /otherSameNameProducts/);
  // 重名统一交给事务内的精确名匹配
  assert.match(patch, /await findProductIdsByExactName\(auth\.user\.tenantSchema, nextName, tx\)/);
  assert.match(patch, /throw new Error\('PRODUCT_IDENTITY_DUPLICATE'\)/);
});

// ================================================================ 26. 移动端客户详情「开单」

test('v2.1.91 移动端客户详情：停用或已删除客户不显示「开单」', () => {
  const source = read('mobile/app/src/pages/Parties.tsx');
  const detail = source.slice(source.indexOf('export function CustomerDetailPage'), source.length);
  assert.match(detail, /\{can\('sales\.create'\) && customer\.isEnabled !== false && customer\.isActive !== false \? \(/);
  assert.match(detail, /className="btn blue"[\s\S]{0,160}开单<\/button>/);
  assert.match(detail, /已停用 \/ 已删除的客户不显示「开单」/);
  // 与列表页「更多操作」的口径一致
  assert.match(source, /\{can\('sales\.create'\) && menuFor\.isEnabled !== false \? <button type="button" className="option"/);
  // 类型上补了 isActive（否则 detail 的 customer.isActive 编译不过；移动端 tsc 在 build:mobile-ui 里跑）
  assert.match(source, /isActive\?: boolean;/);
});
