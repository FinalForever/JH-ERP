import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 98–102 项）：未结销售单与待核销单据的欠款权限、8 处业务日期、商品进货价/成本价权限、专属价写入校验
 *
 *  98. `GET /api/customers/[id]` 只要求 sales.view 就返回未结销售单（可用应收−实收反推欠款）；
 *      前端把缺失的待收金额渲染成 ¥0.00。
 *  99. `GET /api/finance/unpaid-orders` 只校验收/付款权限，没校验 sensitive.unpaidAmount。
 * 100. 开单页/销售列表/客户页 8 处 orderDate 用 UTC 切片。
 * 101. 商品新建与编辑的进货价/成本价一律只看管理员，不看 sensitive.purchasePrice / sensitive.costPrice。
 * 102. 客户专属价 upsert 不校验客户/商品/规格有效状态，也不写审计日志。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 98. 未结销售单

test('v2.1.91 客户详情未结销售单：服务端要求 sensitive.unpaidAmount，前端缺值显示 ***', () => {
  const route = codeOnly(read('src/app/api/customers/[id]/route.ts'));
  assert.match(route, /const canSeeUnpaidOrders = \(hasPermission\(auth\.user, 'sales\.view'\) \|\| hasPermission\(auth\.user, 'finance\.collect'\)\)\s*\n\s*&& hasPermission\(auth\.user, 'sensitive\.unpaidAmount'\);/, '叠加欠款权限');

  const view = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(view, /const canSeeUnpaidAmount = hasUserPermission\(currentUser, 'sensitive\.unpaidAmount'\);/, '前端同口径');
  assert.match(view, /\{order\.unpaidAmount != null && canSeeUnpaidAmount \? `¥\$\{fmtMoney\(order\.unpaidAmount\)\}` : '\*\*\*'\}/, '缺值显示 ***');
  assert.doesNotMatch(view, /¥\{fmtMoney\(order\.unpaidAmount\)\}/, '不再无条件渲染待收金额');
});

// ================================================================ 99. 待核销单据

test('v2.1.91 待核销单据：接口校验 sensitive.unpaidAmount，前端无权限不显示选单入口', () => {
  const route = codeOnly(read('src/app/api/finance/unpaid-orders/route.ts'));
  assert.match(route, /const unpaidPermissionError = requirePermission\(auth\.user, 'sensitive\.unpaidAmount'\);\s*\n\s*if \(unpaidPermissionError\) return unpaidPermissionError;/, '接口校验欠款权限');

  const manager = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(manager, /const canPickUnpaidDocs = currentUser\.role === 'ADMIN' \|\| currentUser\.permissions\?\.\['sensitive\.unpaidAmount'\] === true;/, '前端权限判定');
  assert.match(manager, /\{canPickUnpaidDocs && <button\s*\n\s*type="button"\s*\n\s*onClick=\{openUnpaidPicker\}/, '选单入口受限');
});

// ================================================================ 100. 业务日期

test('v2.1.91 开单/列表/客户页 8 处业务日期统一走 formatBusinessDate', () => {
  const files: Array<[string, number]> = [
    ['src/components/modules/SalesOrderEditor.tsx', 4],
    ['src/components/modules/SalesOrderListView.tsx', 1],
    ['src/components/modules/CustomersView.tsx', 3],
  ];
  for (const [file, expected] of files) {
    const code = codeOnly(read(file));
    assert.equal((code.match(/formatBusinessDate\(/g) || []).length >= expected, true, `${file} 至少 ${expected} 处格式化`);
    assert.doesNotMatch(code, /\.orderDate\.slice\(0, 10\)/, `${file} 不再 UTC 切片`);
  }
  assert.match(codeOnly(read('src/components/modules/SalesOrderEditor.tsx')), /editingOrder \? formatBusinessDate\(editingOrder\.orderDate\) : formatBusinessDate\(new Date\(\)\)/, '编辑回填日期 / 新建用业务日');
  assert.match(codeOnly(read('src/components/modules/CustomersView.tsx')), /\{order\.orderDate \? formatBusinessDate\(order\.orderDate\) : '—'\}/, '未结单日期');
});

// ================================================================ 101. 进货价/成本权限

test('v2.1.91 商品进货价与成本：接口与编辑器按 sensitive.purchasePrice / sensitive.costPrice', () => {
  const create = codeOnly(read('src/app/api/products/route.ts'));
  assert.match(create, /const canManagePurchasePrice = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.purchasePrice'\);/, '新建进货价权限');
  assert.match(create, /const canManageCostPrice = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.costPrice'\);/, '新建成本权限');
  assert.match(create, /purchasePrice: canManagePurchasePrice\s*\n\s*\? \(d\.hasMultiSpec/, '主档进货价按权限');
  assert.match(create, /initialCost: canManageCostPrice \? \(firstVariant \? parentCostPrice : d\.initialCost\) : 0,/, '期初成本按权限');
  assert.match(create, /purchasePrice: canManagePurchasePrice \? v\.purchasePrice : 0,/, '规格进货价按权限');
  assert.match(create, /initialCost: canManageCostPrice \? \(v\.initialCost \?\? v\.purchasePrice \?\? 0\) : 0,/, '规格成本按权限');
  assert.doesNotMatch(create.slice(create.indexOf('export async function POST')), /isAdmin \? v\.purchasePrice : 0/, '不再用管理员判定');

  const patch = codeOnly(read('src/app/api/products/[id]/route.ts'));
  assert.match(patch, /const canManagePurchasePrice = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.purchasePrice'\);/, '编辑进货价权限');
  assert.match(patch, /const canManageCostPrice = isAdmin \|\| hasPermission\(auth\.user, 'sensitive\.costPrice'\);/, '编辑成本权限');
  assert.match(patch, /mergeSubUnitPurchasePrices\(incomingUnits, existing\.multiUnits, providedUnitPriceNames\(incomingUnits\), canManagePurchasePrice\)/, '辅单位进货价按权限合并');
  assert.match(patch, /if \(!syncedFromMultiSpec && canManagePurchasePrice && typeof body\.purchasePrice === 'number'/, '主档进货价按权限');
  assert.match(patch, /if \(canManageCostPrice\) \{/, '成本按权限');

  const editor = read('src/components/modules/ProductEditor.tsx');
  assert.match(editor, /canManagePurchasePrice\?: boolean;/, '透传进货价权限');
  assert.match(editor, /canManageCostPrice\?: boolean;/, '透传成本权限');
  assert.match(editor, /const canSeePurchase = canManagePurchasePrice \?\? role === 'ADMIN';/);
  assert.match(editor, /const canManageCost = canManageCostPrice \?\? role === 'ADMIN';/);
  assert.match(codeOnly(read('src/components/ErpWorkspace.tsx')), /canManagePurchasePrice=\{currentUser\.role === 'ADMIN' \|\| currentUser\.permissions\?\.\['sensitive\.purchasePrice'\] === true\}/);

  const multi = read('src/components/ProductMultiSpecEditor.tsx');
  assert.match(multi, /const canEditPurchasePrice = canManagePurchasePrice \?\? role === 'ADMIN';/);
  assert.match(multi, /const canEditCostPrice = canManageCostPrice \?\? role === 'ADMIN';/);
});

// ================================================================ 102. 专属价写入

test('v2.1.91 客户专属价：校验客户/商品/规格有效状态并写审计日志', () => {
  const code = codeOnly(read('src/app/api/customers/[id]/route.ts'));
  const block = code.slice(code.indexOf('if (body.upsertPrice && body.productId)'), code.indexOf('const existing = await prisma.customer.findUnique'));
  assert.match(block, /const priceCustomer = await prisma\.customer\.findUnique\(\{ where: \{ id \}, select: \{ isActive: true \} \}\);/, '校验客户');
  assert.match(block, /if \(!priceCustomer \|\| priceCustomer\.isActive !== true\) \{/, '客户已删拦截');
  assert.match(block, /const priceProduct = await prisma\.product\.findUnique\(\{ where: \{ id: String\(body\.productId\) \}, select: \{ id: true, isActive: true \} \}\);/, '校验商品');
  assert.match(block, /if \(!priceProduct \|\| priceProduct\.isActive !== true\) \{/, '商品已删拦截');
  assert.match(block, /const priceVariant = await prisma\.productVariant\.findUnique\(\{ where: \{ id: variantKey \}, select: \{ productId: true \} \}\);/, '校验规格归属');
  assert.match(block, /if \(!priceVariant \|\| priceVariant\.productId !== String\(body\.productId\)\) \{/, '规格不属于该商品拦截');
  assert.match(block, /action: 'CUSTOMER_PRICE_UPDATE',/, '写审计日志');
  const audit = block.indexOf("action: 'CUSTOMER_PRICE_UPDATE'");
  const respond = block.indexOf('return NextResponse.json(serializeForRole({ customerPrice: cp }');
  assert.ok(audit > 0 && respond > audit, '审计在返回之前');
});
