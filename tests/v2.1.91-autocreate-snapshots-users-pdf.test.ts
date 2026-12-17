import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 55–58 项）：自动建品条码唯一、商品快照只回写无规格行、
 * 用户删除事务与错误映射、PDF 导出接口的模块权限
 */

const read = (p: string) => readFileSync(p, 'utf8');
function codeOnly(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
}

// ================================================================ 55. 自动建品条码

test('v2.1.91 自动建品：条码归一化、单内去重、持锁查全库唯一', () => {
  const source = read('src/lib/sales-product-autocreate.ts');
  assert.match(source, /import \{ assertBarcodesAvailable \} from '\.\/barcode-guard';/);
  assert.match(source, /import \{ normalizeBarcode \} from '\.\/barcode-normalize';/);
  const code = codeOnly(source);
  assert.match(code, /const code = row\.barcode \? normalizeBarcode\(row\.barcode\) : '';/);
  assert.match(code, /if \(previous !== undefined\) throw new Error\(`第 \$\{idx \+ 1\} 行条码与第 \$\{previous\} 行重复，不能为两个新商品使用同一条码`\);/);
  assert.match(code, /if \(newBarcodes\.length > 0\) await assertBarcodesAvailable\(tx, newBarcodes\);/);
  assert.match(code, /barcode: row\.barcode \? normalizeBarcode\(row\.barcode\) \|\| null : null,/);
  // 唯一性校验必须在 create 之前
  const guard = code.indexOf('assertBarcodesAvailable(tx, newBarcodes)');
  const create = code.indexOf('tx.product.create(');
  assert.ok(guard > 0 && create > guard, '先查条码占用，再建档');
});

// ================================================================ 56. 商品快照

test('v2.1.91 商品条码/货号变更只回写无规格明细行', () => {
  const source = read('src/lib/product-item-snapshots.ts');
  const code = codeOnly(source);
  assert.doesNotMatch(code, /salesData\.barcode = /, '条码不再进入全量更新');
  assert.doesNotMatch(code, /salesData\.skuCode = /, '货号不再进入全量更新');
  assert.match(code, /const barcodeData: Prisma\.SalesOrderItemUpdateManyMutationInput = change\.barcodeChange \? \{ barcode: change\.barcodeChange\.to \} : \{\};/);
  assert.match(code, /const skuCodeData: Prisma\.SalesOrderItemUpdateManyMutationInput = change\.skuCodeChange \? \{ skuCode: change\.skuCodeChange\.to \} : \{\};/);
  assert.match(code, /await tx\.salesOrderItem\.updateMany\(\{ where: \{ productId, variantId: null \}, data: barcodeData \}\);/);
  assert.match(code, /await tx\.salesOrderItem\.updateMany\(\{ where: \{ productId, variantId: null \}, data: skuCodeData \}\);/);
  assert.match(code, /await tx\.purchaseOrderItem\.updateMany\(\{ where: \{ productId, variantId: null \}, data: skuCodeData \}\);/);
  // 改名仍然覆盖全部明细行
  assert.match(code, /salesData\.productName = change\.rename\.to;/);
  assert.match(code, /await tx\.salesOrderItem\.updateMany\(\{ where: \{ productId \}, data: salesData \}\);/);
});

// ================================================================ 57. 用户删除

test('v2.1.91 删除用户：事务内 FOR UPDATE 重读角色，P2025 映射 404', () => {
  const source = read('src/app/api/users/route.ts');
  const del = source.slice(source.indexOf('export async function DELETE'));
  assert.match(del, /const result = await prisma\.\$transaction\(async \(tx\) => \{/);
  assert.match(del, /SELECT id, username, name, role FROM users WHERE id = \$\{id\} FOR UPDATE/);
  const lock = del.indexOf('SELECT id, username, name, role FROM users WHERE id = ${id} FOR UPDATE');
  const roleCheck = del.indexOf("if (row.role !== 'STAFF') throw new UserRouteError(403");
  const remove = del.indexOf('await tx.user.delete({ where: { id } });');
  const audit = del.indexOf('}, tx);');
  assert.ok(lock > 0 && roleCheck > lock && remove > roleCheck && audit > remove, '锁 → 角色判定 → 删除 → 审计（同一事务）');
  assert.match(del, /err\.code === 'P2025'[\s\S]{0,120}\{ status: 404 \}/);
  assert.match(del, /return userRouteErrorResponse\(err\);/);
  // 事务外不再有独立快照校验
  const beforeTx = del.slice(0, del.indexOf('prisma.$transaction'));
  assert.doesNotMatch(beforeTx, /prisma\.user\.findUnique/);
});

// ================================================================ 58. PDF 导出权限

test('v2.1.91 PDF 导出：相关模块权限任一即可', () => {
  const source = read('src/app/api/export/pdf/route.ts');
  assert.match(source, /import \{ requireAnyPermission \} from '@\/lib\/permissions';/);
  assert.match(source, /const permissionError0 = requireAnyPermission\(auth\.user, \[\s*'sales\.pdf', 'sales\.print', 'finance\.export', 'finance\.view', 'finance\.collect', 'finance\.pay', 'customers\.statement', 'purchases\.view', 'purchases\.create',\s*\]\);/);
  assert.doesNotMatch(codeOnly(source), /requirePermission\(auth\.user, 'sales\.pdf'\)/);
  // requireAnyPermission 语义：无任何匹配才拒绝
  const perms = read('src/lib/permissions.ts');
  assert.match(perms, /export function requireAnyPermission\(user: SessionUser, keys: string\[\]\): NextResponse \| null \{/);
});
