import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { resolveDiscountPercent } from '../src/lib/discount-percent';
import { withReturnDisplayFields } from '../src/lib/purchase-return-display';
import { PURCHASE_SERIALIZATION_OPTIONS, serializeForRole } from '../src/lib/security';
import { UserRole } from '../src/generated/prisma/enums';

/**
 * v2.1.91 单测（第 27–30 项）：采购退货展示字段、Web 端整单 0% 折扣、进货明细金额脱敏、前端业务日期
 *
 *  1. `PurchaseReturnManager` 读 `returnAmount` / `supplierName` / `sourceOrderNo` / `totalQty`，接口只给
 *     `totalAmount` / `supplier.name` / `sourcePurchaseOrder.orderNo`（`totalQty` 不存在）→ 列表与新建弹窗字段全空/¥0.00。
 *     现在接口补展示字段，前端也兼容新旧两套。
 *  2. `SalesOrderEditor` 的 `Number(discountPercent) || 100` 把整单 0%（免单）吞回全价；统一走 `resolveDiscountPercent`。
 *  3. `sensitive.purchasePrice` 只遮 `unitPrice` 时可以用 `amount / qty` 反推单价；现在明细 `amount` 一并脱敏，
 *     对账单导出的行金额也由 `canExportUnitPrice` 控制，前端在字段缺失时显示 `***`。
 *  4. `PurchaseReturnManager` / `FinanceView` 用 `.slice(0, 10)` 展示 ISO 业务日期，北京时间凌晨的单会显示成前一天。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

// ================================================================ 27. 采购退货展示字段

test('v2.1.91 采购退货：接口补 returnAmount / supplierName / sourceOrderNo / totalQty', () => {
  const row = withReturnDisplayFields({
    id: 'r1',
    totalAmount: 300,
    supplier: { name: '供应商甲' },
    sourcePurchaseOrder: { orderNo: 'JHD-1' },
    items: [{ qty: 2 }, { qty: 1.5 }],
  });
  assert.equal(row.returnAmount, 300);
  assert.equal(row.supplierName, '供应商甲');
  assert.equal(row.sourceOrderNo, 'JHD-1');
  assert.equal(row.totalQty, 3.5);
  // 原字段保持不变（老前端仍读 totalAmount / supplier.name）
  assert.equal((row as unknown as { totalAmount: number }).totalAmount, 300);
  assert.equal((row as unknown as { supplier: { name: string } }).supplier.name, '供应商甲');

  // 缺省时也不抛，给空串/0（前端显示 '—'）
  const sparse = withReturnDisplayFields({ id: 'r2', totalAmount: null, items: null });
  assert.equal(sparse.returnAmount, null);
  assert.equal(sparse.supplierName, '');
  assert.equal(sparse.sourceOrderNo, '');
  assert.equal(sparse.totalQty, 0);
});

test('v2.1.91 采购退货：列表、创建与详情三条路径都用同一套展示字段', () => {
  const list = read('src/app/api/purchases/returns/route.ts');
  assert.match(list, /import \{ withReturnDisplayFields, type PurchaseReturnDisplaySource \} from '@\/lib\/purchase-return-display';/);
  assert.match(list, /items: items\.map\(withReturnDisplayFields\)/);
  assert.match(list, /const createdOrder = result\.order \? withReturnDisplayFields\(result\.order as PurchaseReturnDisplaySource\) : result\.order;/);
  assert.match(list, /withReturnDisplayFields\(replay as PurchaseReturnDisplaySource\)/);
  // POST 返回要带 supplier / sourcePurchaseOrder 才填得出名称与单号
  assert.match(list, /include: \{ items: true, allocations: true, supplier: \{ select: \{ name: true \} \}, sourcePurchaseOrder: \{ select: \{ orderNo: true \} \} \}/);
  const detail = read('src/app/api/purchases/returns/[id]/route.ts');
  assert.match(detail, /order: serializeForRole\(withReturnDisplayFields\(order\)/);

  const view = read('src/components/modules/PurchaseReturnManager.tsx');
  assert.match(view, /const displayAmount = \(record: PurchaseReturn\) => record\.returnAmount \?\? record\.totalAmount;/);
  assert.match(view, /const displaySupplier = \(record: PurchaseReturn\) => record\.supplierName \|\| record\.supplier\?\.name \|\| '—';/);
  assert.match(view, /const displaySourceNo = \(record: PurchaseReturn\) => record\.sourceOrderNo \|\| record\.sourcePurchaseOrder\?\.orderNo \|\| '—';/);
  assert.match(view, /const displayTotalQty = \(record: PurchaseReturn\) => record\.totalQty \?\? \(record\.items \|\| \[\]\)\.reduce/);
  assert.match(view, /\{displaySupplier\(record\)\} · 来源 \{displaySourceNo\(record\)\}/);
  assert.match(view, /退货金额 <b>¥\{money\(displayAmount\(record\)\)\}<\/b>/);
  assert.match(view, /order\.returnAmount \?\? order\.totalAmount/);
});

// ================================================================ 28. Web 端 0% 折扣

test('v2.1.91 Web 端整单 0% 折扣：resolveDiscountPercent 保留 0，空值回退 100', () => {
  const cases: Array<[unknown, number]> = [
    [null, 100], [undefined, 100], ['', 100], ['   ', 100], [NaN, 100], ['abc', 100],
    [0, 0], ['0', 0], [' 0 ', 0], [85, 85], ['85', 85], [100, 100],
  ];
  for (const [input, expected] of cases) {
    assert.equal(resolveDiscountPercent(input), expected, `${JSON.stringify(input)} → ${expected}`);
  }
  // 旧写法在 0% 上就是错的
  assert.equal(Number('0') || 100, 100, '旧写法把 0% 吞回全价');
  assert.equal(resolveDiscountPercent('0'), 0);
});

test('v2.1.91 SalesOrderEditor：整单与行折扣全部走 resolveDiscountPercent', () => {
  const source = read('src/components/modules/SalesOrderEditor.tsx');
  const code = source.replace(/\/\*[\s\S]*?\*\//g, '').split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.match(source, /import \{ resolveDiscountPercent \} from '@\/lib\/discount-percent';/);
  assert.doesNotMatch(code, /Number\(discountPercent\) \|\| 100/, '整单折扣不得再用 || 100');
  assert.doesNotMatch(code, /Number\(r\.discountPercent \|\| 100\)/, '行折扣不得再用 String || 100');
  assert.doesNotMatch(code, /Number\(row\.discountPercent \|\| 100\)/);
  assert.match(code, /const orderDisc = Math\.min\(100, Math\.max\(0, resolveDiscountPercent\(discountPercent\)\)\) \/ 100;/);
  assert.match(code, /discountPercent: resolveDiscountPercent\(discountPercent\),/);
  assert.match(code, /discountPercent: settings\.enableLineDiscount \? resolveDiscountPercent\(r\.discountPercent\) : 100,/);
  assert.match(code, /String\(resolveDiscountPercent\(it\.discountPercent\)\)/);
  assert.match(code, /String\(resolveDiscountPercent\(ord\.discountPercent\)\)/);
});

// ================================================================ 29. 进货明细金额脱敏

test('v2.1.91 进货明细：amount 与 unitPrice 同属 sensitive.purchasePrice', () => {
  assert.deepEqual(PURCHASE_SERIALIZATION_OPTIONS.fieldPermissions, {
    unitPrice: 'sensitive.purchasePrice',
    amount: 'sensitive.purchasePrice',
  });
  const staffWithout = serializeForRole(
    { items: [{ productName: '商品', qty: 2, unitPrice: 100, amount: 200 }], payableAmount: 200 },
    UserRole.STAFF,
    {},
    PURCHASE_SERIALIZATION_OPTIONS,
  ) as unknown as { items: Array<Record<string, unknown>>; payableAmount: number };
  assert.equal('unitPrice' in staffWithout.items[0], false, '无权限时单价不下发');
  assert.equal('amount' in staffWithout.items[0], false, '金额也要下掉，否则 amount / qty 反推出单价');
  assert.equal(staffWithout.payableAmount, 200, '单据级合计保持可见');

  const staffWith = serializeForRole(
    { items: [{ productName: '商品', qty: 2, unitPrice: 100, amount: 200 }] },
    UserRole.STAFF,
    { 'sensitive.purchasePrice': true },
    PURCHASE_SERIALIZATION_OPTIONS,
  ) as unknown as { items: Array<Record<string, unknown>> };
  assert.equal(staffWith.items[0].unitPrice, 100);
  assert.equal(staffWith.items[0].amount, 200);
});

test('v2.1.91 对账单导出与前端：行金额同样受 canExportUnitPrice 控制，缺失显示 ***', () => {
  const exporter = read('src/lib/reconciliation-export.ts');
  assert.match(exporter, /hasProduct && canExportUnitPrice \? round2\(it\.unitPrice\) : '',/);
  assert.match(exporter, /hasProduct && canExportUnitPrice \? round2\(it\.amount\) : '',/);

  const types = read('src/lib/types.ts');
  assert.match(types, /export function fmtMaskedMoney\(val: number \| string \| null \| undefined, decimals = 2\): string \{/);
  assert.match(types, /if \(val === undefined \|\| val === null \|\| val === ''\) return '\*\*\*';/);
  const purchases = read('src/components/modules/PurchasesView.tsx');
  assert.match(purchases, /fmtMaskedMoney\(it\.unitPrice\)/);
  assert.match(purchases, /fmtMaskedMoney\(it\.amount\)/);
  const reconciliation = read('src/components/modules/ReconciliationView.tsx');
  assert.match(reconciliation, /fmtMaskedMoney\(it\.unitPrice\)/);
  assert.match(reconciliation, /fmtMaskedMoney\(it\.amount\)/);
  const returns = read('src/components/modules/PurchaseReturnManager.tsx');
  assert.match(returns, /const maskedMoney = \(value: number \| undefined \| null\)/);
  assert.match(returns, /× ¥\{maskedMoney\(item\.unitPrice\)\} = ¥\{maskedMoney\(item\.amount\)\}/);
});

// ================================================================ 30. 前端业务日期

test('v2.1.91 采购退货与财务视图：业务日期统一走 formatBusinessDate', () => {
  const returns = read('src/components/modules/PurchaseReturnManager.tsx');
  assert.equal(returns.includes('slice(0, 10)'), false, '采购退货不再用 UTC 切片');
  assert.match(returns, /import \{ formatBusinessDate \} from '@\/lib\/business-date';/);
  assert.match(returns, /\{formatBusinessDate\(record\.orderDate\)\} · 共/);
  assert.match(returns, /\{s\.orderNo\} · \{formatBusinessDate\(s\.orderDate\)\}/);

  const finance = read('src/components/modules/FinanceView.tsx');
  const financeLines = finance.split('\n').filter((line) => line.includes('bizDate.slice(0, 10)'));
  assert.deepEqual(financeLines, [], '财务视图不再用 UTC 切片');
  assert.match(finance, /import \{ formatBusinessDate \} from '@\/lib\/business-date';/);
  assert.equal((finance.match(/formatBusinessDate\((?:t|f)\.bizDate\)/g) || []).length, 4, '转账与流水各两处');
});
