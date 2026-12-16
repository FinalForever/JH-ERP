import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 92–97 项）：打印明细规格税码/图片与业务日期、资金页操作权限、收付款单权限与日期、
 * 对账导出与快捷核销权限、库存盘点页权限、员工列表禁缓存
 *
 *  92. 打印明细取主商品 taxCode / 主图（同一商品不同规格的税码与图片印错），单据日期用 UTC 切片。
 *  93. 资金页「新增收款/付款/转账/账户/其他收支」不分权限全员可见。
 *  94. 收付款单「新增/修改/作废」不分权限；7 处业务日期用 UTC 切片。
 *  95. 对账导出只看 finance.export（导出的是欠款明细）；「收款/付款」快捷按钮不看权限。
 *  96. 库存盘点调账标签页与提交表单不看 inventory.stocktake。
 *  97. GET /api/users 两个分支都不禁缓存（员工电话/邮箱/2FA 状态可被中间层缓存）。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 92. 打印明细

test('v2.1.91 打印明细：税码/图片按规格优先，单据日期走业务日期', () => {
  const code = codeOnly(read('src/components/PrintOrderModal.tsx'));
  assert.match(code, /import \{ resolveLineTaxCode \} from '@\/lib\/line-tax-code';/);
  assert.match(code, /taxCode: resolveLineTaxCode\(it\) \|\| it\.product\?\.taxCode \|\| '',/, '税码规格优先');
  assert.match(code, /imageUrl: \(it\.variantId \? it\.product\?\.variants\?\.find\(\(v\) => v\.id === it\.variantId\)\?\.image : null\) \|\| it\.product\?\.images\?\.\[0\] \|\| '',/, '图片规格优先');
  assert.match(code, /order_date: formatBusinessDate\(order\.orderDate\)/, '单据日期按东八区');
  assert.doesNotMatch(code, /order\.orderDate\.slice\(0, 10\)/, '不再 UTC 切片');

  // 明细查询要带上规格的 image / taxCode 才能取到
  for (const file of ['src/app/api/sales/route.ts', 'src/app/api/sales/[id]/route.ts', 'src/app/api/purchases/route.ts', 'src/app/api/purchases/[id]/route.ts']) {
    const route = codeOnly(read(file));
    assert.match(route, /variants: \{ select: \{[^}]*image: true, taxCode: true/, `${file} 规格查询补 image/taxCode`);
  }
});

// ================================================================ 93. 资金页权限

test('v2.1.91 资金页：收款/付款/转账/账户/其他收支按钮按权限显示', () => {
  const code = codeOnly(read('src/components/modules/FinanceView.tsx'));
  assert.match(code, /const canCollectFinance = hasUserPermission\(currentUser, 'finance\.collect'\);/, '收款权限');
  assert.match(code, /const canPayFinance = hasUserPermission\(currentUser, 'finance\.pay'\);/, '付款权限');
  assert.match(code, /const canRecordFinance = hasUserPermission\(currentUser, 'finance\.record'\);/, '记账权限');
  assert.match(code, /const canManageAccount = hasUserPermission\(currentUser, 'finance\.account\.manage'\);/, '账户管理权限');
  assert.match(code, /\{canCollectFinance && <button/, '新增收款单受限');
  assert.ok(code.indexOf('{canCollectFinance && <button') < code.indexOf('新增收款单'), '收款按钮在守卫内');
  assert.match(code, /\{canPayFinance && <button/, '新增付款单受限');
  assert.ok(code.indexOf('{canPayFinance && <button') < code.indexOf('新增付款单'), '付款按钮在守卫内');
  assert.match(code, /\{canRecordFinance && <button/, '账户转账受限');
  assert.match(code, /\{canManageAccount && <button/, '新增账户受限');
  assert.ok(code.indexOf('{canManageAccount && <button') < code.indexOf('/> 新增账户\n'), '新增账户在守卫内');
  assert.match(code, /\{section === 'other-in' && canRecordFinance && \(/, '新增其他收入受限');
  assert.match(code, /\{section === 'other-out' && canRecordFinance && \(/, '新增其他支出受限');
  assert.ok(code.indexOf('{canRecordFinance && <button') < code.indexOf('新增账户转账'), '转账页新增按钮受限');
});

// ================================================================ 94. 收付款单

test('v2.1.91 收付款单：新增/修改/作废按 finance.collect / finance.pay，7 处日期走业务日期', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(code, /const canMutate = currentUser\.role === 'ADMIN' \|\| currentUser\.permissions\?\.\[kind === 'RECEIPT' \? 'finance\.collect' : 'finance\.pay'\] === true;/, '按单据类型取权限');
  assert.match(code, /\{canMutate && <button/, '新增受限');
  assert.ok(code.indexOf('{canMutate && <button') < code.indexOf('新增{docLabel}'), '新增按钮在守卫内');
  assert.match(code, /\{!isVoided && canMutate && \(/, '详情顶栏修改/作废受限');
  assert.match(code, /\{canMutate && <button type="button" onClick=\{\(\) => openEditForm\(item\.id\)\}/, '行内修改受限');
  assert.match(code, /\{canMutate && <button\s*\n\s*type="button"[\s\S]*?onClick=\{\(\) => handleVoid\(item\.id, item\.flowNo\)\}/, '行内作废受限');
  assert.doesNotMatch(code, /\.slice\(0, 10\)/, '业务日期不再 UTC 切片');
  assert.match(code, /setBizDate\(formatBusinessDate\(ord\.bizDate\)\);/, '表单日期');
  assert.match(code, /doc\?\.orderDate\s*\?\s*formatBusinessDate\(doc\.orderDate\)\s*:\s*'-'/, '核销单据日期');
});

// ================================================================ 95. 对账

test('v2.1.91 对账：导出需 export + 往来方欠款权限，快捷核销按收/付款权限', () => {
  const code = codeOnly(read('src/components/modules/ReconciliationView.tsx'));
  assert.match(code, /const canExportFinanceRole = \(user: CurrentUser\) => user\.role === 'ADMIN' \|\| user\.permissions\?\.\['finance\.export'\] === true;/, '导出基础权限');
  assert.match(code, /const canExportFinance = canExportFinanceRole\(currentUser\) && \(isCustomer/, '再叠加敏感权限');
  assert.match(code, /currentUser\.permissions\?\.\['sensitive\.customerDebt'\] === true/, '客户欠款权限');
  assert.match(code, /currentUser\.permissions\?\.\['sensitive\.supplierDebt'\] === true/, '供应商欠款权限');
  assert.match(code, /const canQuickSettle = currentUser\.role === 'ADMIN' \|\| currentUser\.permissions\?\.\[isCustomer \? 'finance\.collect' : 'finance\.pay'\] === true;/, '快捷核销权限');
  assert.match(code, /\{onQuickSettle && canQuickSettle && \(/, '按钮受限');
  assert.ok((code.match(/\{canExportFinance && <button/g) || []).length >= 2, '两处导出按钮都受限');
});

// ================================================================ 96. 库存盘点

test('v2.1.91 库存盘点：无 inventory.stocktake 时没有盘点标签页与提交表单', () => {
  const code = codeOnly(read('src/components/modules/InventoryView.tsx'));
  assert.match(code, /currentUser: CurrentUser;/, '接收当前用户');
  assert.match(code, /const canStocktake = hasUserPermission\(currentUser, 'inventory\.stocktake'\);/, '盘点权限');
  assert.match(code, /\.\.\.\(canStocktake \? \[\['stocktake', '库存盘点调账'\] as const\] : \[\]\),/, '标签页按权限');
  assert.match(code, /tab === 'stocktake' && canStocktake \? \(/, '提交表单按权限');
  assert.match(codeOnly(read('src/components/ErpWorkspace.tsx')), /<InventoryView currentUser=\{currentUser\} onUnsavedChangesChange=/, '工作区传当前用户');
});

// ================================================================ 97. 员工列表

test('v2.1.91 GET /api/users：选项模式与完整列表都禁止缓存', () => {
  const code = codeOnly(read('src/app/api/users/route.ts'));
  const get = code.slice(0, code.indexOf('const createUserSchema'));
  // v2.2.08：统一走 noStoreJson（自动携带 private, no-store, max-age=0）
  const guards = get.match(/noStoreJson\(\{ items: users \}, \{ headers: \{ 'Cache-Control': 'no-store' \} \}\)/g) || [];
  assert.equal(guards.length, 2, '两个返回分支都带 no-store');
  assert.equal((get.match(/NextResponse\.json\(|noStoreJson\(\{ items: users \}\)/g) || []).length, 0, '没有未禁缓存的返回');
});
