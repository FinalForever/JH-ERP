import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 45–49 项）：资金单据备注写保护与错误映射、商品规格期初值不再被默认 0 吞掉、
 * 采购退货汇总排除作废并补欠款抵扣通知、商品导入备注权限与默认单位 null、进货价区间按权限筛选
 *
 *  1. `PATCH /api/finance/orders/[id]` 行内改备注不判 `sensitive.customerAddress`：无权限员工保存一次就把真实备注抹掉；
 *     事务缺 try/catch，「单据不存在 / 已作废」直接 500。
 *  2. `createProductSchema.variants[].initialStock / initialCost` 带 `.default(0)`，把 `?? stockQty` / `?? purchasePrice` 短路成 0。
 *  3. `GET /api/purchases/returns` 顶部汇总把已作废退货单计入；创建通知没带欠款抵扣额。
 *  4. `POST /api/products/import` 无权限也覆盖商品备注；默认单位被回填成主单位，违背「默认单位为空存 null」的约定。
 *  5. 进货价区间筛选硬编码管理员，有 `sensitive.purchasePrice` 的员工用不了。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 45. 资金单据备注

test('v2.1.91 资金单据行内改备注：无 sensitive.customerAddress 直接 403，只传附件不受影响', () => {
  const source = read('src/app/api/finance/orders/[id]/route.ts');
  const code = codeOnly(source);
  assert.match(code, /const wantsRemark = typeof body\.remark === 'string' \?\? false;|const wantsRemark = typeof body\.remark === 'string' \|\| body\.remark === null;/);
  assert.match(code, /if \(wantsRemark && !hasPermission\(auth\.user, 'sensitive\.customerAddress'\)\)/);
  assert.match(code, /没有修改单据备注的权限；如需上传附件请只提交附件[\s\S]{0,40}\{ status: 403 \}/);
  assert.match(code, /if \(wantsRemark\) \{\s*updateData\.remark =/);
  // 权限判定必须在构造 updateData 之前
  assert.ok(code.indexOf("if (wantsRemark && !hasPermission(auth.user, 'sensitive.customerAddress'))") < code.indexOf('updateData.remark ='));
});

test('v2.1.91 资金单据行内修改：事务包 try/catch，404/400 各归各位', () => {
  const source = read('src/app/api/finance/orders/[id]/route.ts');
  assert.match(source, /if \(!existing\) throw new Error\('FINANCE_ORDER_NOT_FOUND'\);/);
  assert.match(source, /if \(existing\.status === OrderStatus\.VOIDED\) throw new Error\('FINANCE_ORDER_VOIDED'\);/);
  assert.match(source, /err\.message === 'FINANCE_ORDER_NOT_FOUND'[\s\S]{0,120}\{ status: 404 \}/);
  assert.match(source, /err\.message === 'FINANCE_ORDER_VOIDED'[\s\S]{0,120}\{ status: 400 \}/);
  assert.match(source, /safeErrorMessage\(err, '更新单据失败'\)/);
  const patch = source.slice(source.lastIndexOf('// 行内修改备注或附件'));
  assert.match(patch, /let updated: Awaited<ReturnType<typeof prisma\.fundFlow\.update>>;/);
});

// ================================================================ 46. 规格期初值

test('v2.1.91 新建商品：variants 期初库存/成本不再 .default(0)，回落到 stockQty / purchasePrice 生效', () => {
  const source = read('src/app/api/products/route.ts');
  const schema = source.slice(source.indexOf('const createProductSchema'), source.indexOf('export async function POST'));
  // 只看 variants 内部的声明（顶层商品也有 initialStock/initialCost，那是应有的默认值）
  const variantBlock = schema.slice(schema.indexOf('variants: z\n'));
  const stockLine = variantBlock.split('\n').find((line) => line.trim().startsWith('initialStock:')) || '';
  const costLine = variantBlock.split('\n').find((line) => line.trim().startsWith('initialCost:')) || '';
  assert.match(stockLine, /\.optional\(\)/, 'initialStock 必须是 optional');
  assert.doesNotMatch(stockLine, /\.default\(0\)/, 'initialStock 不能带 default(0)');
  assert.match(costLine, /\.optional\(\)/, 'initialCost 必须是 optional');
  assert.doesNotMatch(costLine, /\.default\(0\)/, 'initialCost 不能带 default(0)');
  // 回退链仍在
  assert.match(source, /initialStock: v\.initialStock \?\? v\.stockQty \?\? 0,/);
  // v2.1.91（第 101 项）：成本按 sensitive.costPrice
  assert.match(source, /initialCost: canManageCostPrice \? \(v\.initialCost \?\? v\.purchasePrice \?\? 0\) : 0,/);
});

// ================================================================ 47. 采购退货汇总与通知

test('v2.1.91 采购退货：顶部汇总排除作废单，创建通知带欠款抵扣额', () => {
  const source = read('src/app/api/purchases/returns/route.ts');
  assert.match(source, /prisma\.purchaseReturn\.aggregate\(\{ where: \{ \.\.\.where, status: \{ not: OrderStatus\.VOIDED \} \}/);
  const notify = source.slice(source.indexOf("'purchase_return_created'") - 400, source.indexOf("'purchase_return_created'") + 260);
  assert.match(notify, /debtOffset: order\.debtOffsetAmount/);
  assert.match(notify, /docNo: order\.returnNo/);
  assert.match(source, /debtOffsetAmount\?: unknown/);
});

// ================================================================ 48. 导入备注权限与默认单位

test('v2.1.91 商品导入：备注覆盖需 sensitive.customerAddress，默认单位为空存 null', () => {
  const source = read('src/app/api/products/import/route.ts');
  assert.match(source, /hasValue\(row, 'remark'\) && hasPermission\(auth\.user, 'sensitive\.customerAddress'\) \? \{ remark \} : \{\}/);
  assert.doesNotMatch(source, /defaultSalesUnit: defaultSalesUnit \?\? primaryUnit/);
  assert.doesNotMatch(source, /defaultPurchaseUnit: defaultPurchaseUnit \?\? primaryUnit/);
  assert.match(source, /\? \{ defaultSalesUnit \} : \{\}/);
  assert.match(source, /\? \{ defaultPurchaseUnit \} : \{\}/);
  assert.match(codeOnly(source), /import \{[^}]*hasPermission[^}]*\} from '@\/lib\/permissions';/);
});

// ================================================================ 49. 进货价区间筛选权限

test('v2.1.91 进货价区间筛选：按 sensitive.purchasePrice 判定，不再硬编码管理员', () => {
  const route = read('src/app/api/products/route.ts');
  assert.match(route, /const canSeePurchasePrice = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.purchasePrice'\);/);
  assert.match(route, /const filters = parseProductSearchFilters\(sp, canSeePurchasePrice\);/);
  assert.match(route, /const canSortPurchasePrice = canSeePurchasePrice;/);
  assert.doesNotMatch(codeOnly(route), /parseProductSearchFilters\(sp, isAdmin\)/);

  const view = read('src/components/modules/ProductsView.tsx');
  assert.match(view, /const canSeePurchasePrice = currentUser\.role === 'ADMIN' \|\| currentUser\.permissions\?\.\['sensitive\.purchasePrice'\] === true;/);
  assert.match(view, /canSeePurchasePrice \? \[\['purchaseMin', '进货价下限'\], \['purchaseMax', '进货价上限'\]\] : \[\]/);
  assert.match(view, /if \(canSeePurchasePrice\) \{\s*cols\.push\(\{ key: 'purchasePrice'/);
  assert.doesNotMatch(view, /role === 'ADMIN' \? \[\['purchaseMin'/);
});
