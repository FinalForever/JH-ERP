import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { sumCustomerReconTotals, sumSupplierReconTotals } from '../src/lib/reconciliation-totals';

/**
 * v2.1.91 单测（第 35–39 项）：对账单退货合计取负、客户对账单加载判状态、
 * 资金账户默认账户边界、供应商 PATCH 拒已删除、清理未挂载组件
 *
 *  1. 对账单明细的 `totals` 把退货单的件数与商品金额正着加，与应收/欠款口径对不上（网页与 Excel 都用这份合计）。
 *  2. `CustomersView.loadStatement` 不判 HTTP 状态：接口 400/403/404/500 时读 `stmtData.shop` 直接白屏。
 *  3. `PUT /api/finance/accounts` 允许把停用账户设为默认、也允许直接取消默认账户，结果全店没有可用默认。
 *  4. `PATCH /api/suppliers` 锁后重读没检查 `isActive`，已软删除的供应商仍可被改名。
 *  5. `TenantManager.tsx` 没有任何页面引用（死代码）。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
function exists(relativePath: string): boolean {
  try { readFileSync(relativePath); return true; } catch { return false; }
}

// ================================================================ 35. 对账单合计符号

test('v2.1.91 客户对账单：退货单的件数/商品金额/运费/折让在合计里取负', () => {
  const source = read('src/app/api/finance/reconciliation/route.ts');
  assert.match(source, /const totals = sumCustomerReconTotals\(entries\);/);
  const helper = read('src/lib/reconciliation-totals.ts');
  assert.match(helper, /const sign = returnDocTypes\.has\(entry\.docType\) \? -1 : 1;/);

  // 进货 ¥1,000（2 件） + 退货 ¥300（1 件）+ 收款 ¥500：合计件数 2-1、商品金额 1,000-300，应收/欠款按条目的带符号值
  const entries = [
    { docType: '销售单', items: [{ qty: 2, amount: 1000 }], freightAmount: 20, discountAmount: 0, receivableAmount: 1020, receivedAmount: 0, debtDelta: 1020 },
    { docType: '销售退货单', items: [{ qty: 1, amount: 300 }], freightAmount: 10, discountAmount: 5, receivableAmount: -300, receivedAmount: 0, debtDelta: -300 },
    { docType: '收款单', items: [], freightAmount: 0, discountAmount: 0, receivableAmount: 0, receivedAmount: 500, debtDelta: -500 },
  ];
  const totals = sumCustomerReconTotals(entries);
  assert.equal(totals.qty, 1, '件数 = 2 − 1');
  assert.equal(totals.goodsAmount, 700, '商品金额 = 1,000 − 300');
  assert.equal(totals.freightAmount, 10, '运费 = 20 − 10');
  assert.equal(totals.discountAmount, -5, '折让随退货单取负');
  assert.equal(totals.receivableAmount, 720, '应收沿用条目带符号值（1,020 − 300）');
  assert.equal(totals.receivedAmount, 500);
  assert.equal(totals.debtDelta, 220);

  // 旧写法（全部正着加）在同一批数据上得到 3 件 / 1,300 / 30 / 1,020——与应收对不上
  assert.equal(entries.reduce((sum, entry) => sum + entry.items.reduce((s, item) => s + item.qty, 0), 0), 3);
});

test('v2.1.91 供应商对账单：采购退货单的件数/商品金额在合计里取负', () => {
  const source = read('src/lib/supplier-reconciliation.ts');
  assert.match(source, /const totals = sumSupplierReconTotals\(entries as unknown as readonly ReconTotalsEntry\[\]\);/);
  const totals = sumSupplierReconTotals([
    { docType: '进货入库单', items: [{ qty: 3, amount: 300 }], freightAmount: 0, discountAmount: 0, receivableAmount: 300, receivedAmount: 0, debtDelta: 300 },
    { docType: '采购退货单', items: [{ qty: 1, amount: 100 }], freightAmount: 0, discountAmount: 0, receivableAmount: -100, receivedAmount: 0, debtDelta: -100 },
  ]);
  assert.equal(totals.qty, 2);
  assert.equal(totals.goodsAmount, 200);
  assert.equal(totals.receivableAmount, 200);
  assert.equal(totals.debtDelta, 200);
});

// ================================================================ 36. 对账单加载判状态

test('v2.1.91 客户对账单弹窗：加载失败给出提示并清空，不读 undefined.shop', () => {
  const source = read('src/components/modules/CustomersView.tsx');
  const load = source.slice(source.indexOf('async function loadStatement'), source.indexOf('async function handleImportCustomers'));
  assert.match(load, /const res = await fetchJson<NonNullable<typeof stmtData>>\(/);
  assert.match(load, /if \(!res\.ok \|\| !res\.data \|\| !res\.data\.shop\) \{/);
  assert.match(load, /await appAlert\(res\.ok \? '对账单数据不完整，请稍后重试' : res\.error\);/);
  assert.match(load, /setStatementCustomer\(null\);/);
  assert.match(load, /setStmtData\(null\);/);
  assert.match(load, /setStmtData\(res\.data\);/, '成功路径只写回已校验的数据');
  const loadCode = load.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(loadCode, /const data = await res\.json\(\);/);
});

// ================================================================ 37. 资金账户默认边界

test('v2.1.91 资金账户 PUT：停用账户不能设为默认、不能直接取消默认', () => {
  const source = read('src/app/api/finance/accounts/route.ts');
  assert.match(source, /const target = await tx\.fundAccount\.findUnique\(\{ where: \{ id: d\.id \}, select: \{ id: true, isActive: true, isDefault: true \} \}\);/);
  assert.match(source, /if \(d\.isDefault === true && target\.isActive === false\) throw new Error\('FUND_ACCOUNT_DEFAULT_INACTIVE'\);/);
  assert.match(source, /if \(d\.isDefault === false && target\.isDefault\) throw new Error\('FUND_ACCOUNT_DEFAULT_KEEP'\);/);
  assert.match(source, /err\.message === 'FUND_ACCOUNT_DEFAULT_INACTIVE'[\s\S]{0,140}\{ status: 400 \}/);
  assert.match(source, /err\.message === 'FUND_ACCOUNT_DEFAULT_KEEP'[\s\S]{0,160}\{ status: 400 \}/);
  // 判定在写入之前
  const guard = source.indexOf("if (d.isDefault === true && target.isActive === false)");
  const update = source.indexOf('const updated = await tx.fundAccount.update({');
  assert.ok(guard > 0 && update > guard);
});

// ================================================================ 38. 供应商 PATCH 拒已删除

test('v2.1.91 供应商 PATCH：锁后重读发现已软删除直接拒绝', () => {
  const source = read('src/app/api/suppliers/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'));
  const reRead = patch.indexOf('const existingSup = await tx.supplier.findUnique({ where: { id: d.id } });');
  const deleted = patch.indexOf('if (!existingSup.isActive) throw new Error(\'SUPPLIER_DELETED\');');
  const update = patch.indexOf('const saved = await tx.supplier.update({');
  assert.ok(reRead > 0 && deleted > reRead && update > deleted, '锁后重读 → 判删除 → 写入');
  assert.match(source, /err\.message === 'SUPPLIER_DELETED'[\s\S]{0,140}\{ status: 400 \}/);
  assert.match(patch, /if \(!existingSup\) throw new Error\('SUPPLIER_NOT_FOUND'\);/);
});

// ================================================================ 39. 清理未挂载组件

test('v2.1.91 死代码清理：TenantManager 已删除且无引用', () => {
  assert.equal(exists('src/components/modules/TenantManager.tsx'), false, '未挂载组件已删除');
  const files = ['src/components/SuperAdminWorkspace.tsx', 'src/app/erp/page.tsx', 'tests/v2.1.21-list-op-column.test.ts'];
  for (const file of files.filter((f) => exists(f))) {
    assert.doesNotMatch(read(file), /TenantManager/, `${file} 仍在引用已删除组件`);
  }
});
