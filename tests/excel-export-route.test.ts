import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import ExcelJS from 'exceljs';
import { hasPermission, requirePermission } from '../src/lib/permissions';

const route = readFileSync('src/app/api/export/excel/route.ts', 'utf8');

test('Excel export keeps sales unit price independent from purchase-price permission', () => {
  const gating = route.match(/const canExportColumn = \(c: SalesExportColDef\) =>([\s\S]*?);/)?.[1] ?? '';
  assert.ok(gating);
  assert.doesNotMatch(gating, /unitPrice.*sensitive\.purchasePrice/);
  assert.match(route, /case 'unitPrice': rowObj\[col\.key\] = unitPrice/);
  assert.doesNotMatch(route, /finalCols\.some\(\(c\) => c\.key === 'unitPrice'\).*sensitive\.purchasePrice/);
});

test('sales XLSX tax-code column prefers the line variant code and falls back to the product code', () => {
  // v2.1.78：规格编码优先、商品编码回退（销售明细表没有 taxCode 列，明细与规格间只有 variantId）
  assert.match(route, /import \{ resolveLineTaxCode \} from '@\/lib\/line-tax-code';/);
  assert.match(route, /variants: \{ select: \{ id: true, taxCode: true \} \}/);
  assert.match(route, /case 'taxCode': rowObj\[col\.key\] = resolveLineTaxCode\(it\); break;/);
  assert.doesNotMatch(route, /case 'taxCode': rowObj\[col\.key\] = it\.product\?\.taxCode/);
  // 商品级才读 taxCode、不带 variants 的旧 select 不能再出现（否则规格编码读不到）
  assert.doesNotMatch(route, /select: \{ brand: true, category: true, taxCode: true \}/);
});

test('customer XLSX hides contact and remark columns without their matching permissions', async () => {
  assert.match(route, /hasPermission\(auth\.user, 'sensitive\.customerPhone'\) \? \[\{ header: '联系人', key: 'contact'/);
  assert.match(route, /hasPermission\(auth\.user, 'sensitive\.customerAddress'\) \? \[\{ header: '备注', key: 'remark'/);
  assert.match(route, /hasPermission\(auth\.user, 'sensitive\.customerPhone'\) \? \{ contact: c\.contact \|\| '' \} : \{\}/);
  assert.match(route, /hasPermission\(auth\.user, 'sensitive\.customerPhone'\) \? \{ phone: c\.phone \|\| '' \} : \{\}/);
  assert.match(route, /hasPermission\(auth\.user, 'sensitive\.customerAddress'\) \? \{ remark: c\.remark \|\| '' \} : \{\}/);
  assert.match(route, /hasPermission\(auth\.user, 'sensitive\.customerAddress'\) \? \['sensitive\.customerAddress'\] : \[\]/);
  assert.doesNotMatch(route, /sensitive\.remark/);

  const workbook = new ExcelJS.Workbook();
  const sheet = workbook.addWorksheet('客户欠款表');
  const canPhone = false;
  const canAddress = false;
  sheet.columns = [
    { header: '客户名称', key: 'name' },
    ...(canPhone ? [{ header: '联系人', key: 'contact' }] : []),
    ...(canPhone ? [{ header: '联系电话', key: 'phone' }] : []),
    ...(canAddress ? [{ header: '收货地址', key: 'address' }] : []),
    { header: '授信额度', key: 'creditLimit' },
    { header: '当前累计欠款', key: 'debtBalance' },
    ...(canAddress ? [{ header: '备注', key: 'remark' }] : []),
  ];
  const customer = { name: '示例客户', contact: '机密联系人', phone: '13800000000', remark: '经销商备注' };
  sheet.addRow({
    name: customer.name,
    ...(canPhone ? { contact: customer.contact } : {}),
    ...(canPhone ? { phone: customer.phone } : {}),
    creditLimit: 10000,
    debtBalance: 500,
    ...(canAddress ? { remark: customer.remark } : {}),
  });
  const bytes = await workbook.xlsx.writeBuffer();
  const loaded = new ExcelJS.Workbook();
  await loaded.xlsx.load(bytes as unknown as Parameters<typeof loaded.xlsx.load>[0]);
  const exported = loaded.getWorksheet('客户欠款表')!;
  assert.deepEqual(
    Array.from({ length: 3 }, (_, index) => exported.getRow(1).getCell(index + 1).value),
    ['客户名称', '授信额度', '当前累计欠款']
  );
  assert.equal(exported.getRow(2).getCell(1).value, '示例客户');
  assert.equal(exported.getRow(2).getCell(2).value, 10000);
  assert.equal(exported.getRow(2).getCell(3).value, 500);
});

test('supplier reconciliation XLSX hides purchase unit prices without purchase-price permission', () => {
  const reconciliationExport = readFileSync('src/app/api/finance/reconciliation/export/route.ts', 'utf8');
  // v2.1.87：明细渲染移到 src/lib/reconciliation-export.ts（真库集成测试渲染的是同一份代码），权限判定仍在路由
  const reconciliationExportRenderer = readFileSync('src/lib/reconciliation-export.ts', 'utf8');
  assert.match(reconciliationExport, /const canExportUnitPrice = isCustomer \|\| hasPermission\(auth\.user, 'sensitive\.purchasePrice'\)/);
  assert.match(reconciliationExportRenderer, /hasProduct && canExportUnitPrice \? round2\(it\.unitPrice\) : ''/);
  const staffWithoutPermission = { role: 'STAFF', permissions: { 'sensitive.supplierDebt': true } } as never;
  const staffWithPermission = { role: 'STAFF', permissions: { 'sensitive.supplierDebt': true, 'sensitive.purchasePrice': true } } as never;
  assert.equal(hasPermission(staffWithoutPermission, 'sensitive.purchasePrice'), false);
  assert.equal(hasPermission(staffWithPermission, 'sensitive.purchasePrice'), true);
});

test('customer export requires debt permission and denies a STAFF user with an actual 403 response', async () => {
  const branch = route.slice(route.indexOf("} else if (type === 'customers')"), route.indexOf("  } else {\n    return NextResponse.json({ error: '不支持的导出类型'", route.indexOf("} else if (type === 'customers')")));
  assert.match(branch, /requirePermission\(auth\.user, 'sensitive\.customerDebt'\)/);
  assert.match(branch, /if \(sensitivePermissionError\) return withNoStore\(sensitivePermissionError\);[\s\S]*?prisma\.customer\.findMany/);
  assert.match(branch, /sensitivePermissions = \[\s*\/\/[\s\S]*?'sensitive\.customerDebt'/);
  // v2.1.94：导出接口的错误分支统一补 no-store（旧代码只给成功响应写头）
  assert.match(route, /const permissionError = requirePermission\(auth\.user, requiredPermission\);\s*if \(permissionError\) return withNoStore\(permissionError\);/);
  const response = requirePermission({ role: 'STAFF', permissions: { 'customers.export': true } } as never, 'sensitive.customerDebt');
  assert.ok(response);
  assert.equal(response.status, 403);
  assert.deepEqual(await response.json(), { error: '权限不足' });
});

test('v2.2.70-fix2: sumMoney, round2, and sales export summary preserve exact cent precision up to 10,000 max-value orders', async () => {
  const { round2, sumMoney, sumDecimal4 } = await import('../src/lib/money');
  const { resolveSalesExportSummaryPlan } = await import('../src/lib/sales-export-summary');

  assert.equal(round2(1.005), 1.01);
  assert.equal(round2(2.675), 2.68);
  assert.equal(round2(20000000000000), 20000000000000);
  assert.equal(round2(100000000000000), 100000000000000);
  assert.equal(round2(10000000000000000), 10000000000000000);
  assert.equal(round2(90071992547409.91), 90071992547409.91);

  const total25T = sumMoney(Array.from({ length: 10000 }, () => 2500000000));
  assert.equal(total25T, 25000000000000);
  const plan25T = resolveSalesExportSummaryPlan(
    [{ key: 'seq' }, { key: 'productName' }, { key: 'amount' }],
    10001,
    { itemAmount: total25T, receivableAmount: total25T, discountedAmount: total25T },
  );
  assert.equal(plan25T.amountValue, 25000000000000);
  assert.equal(plan25T.chineseText, '贰拾伍万亿元整');

  const total2250Max = sumMoney(Array.from({ length: 2250 }, () => 9999999999.99));
  assert.equal(total2250Max, 22499999999977.5);
  const plan2250Max = resolveSalesExportSummaryPlan(
    [{ key: 'seq' }, { key: 'productName' }, { key: 'amount' }],
    2251,
    { itemAmount: total2250Max, receivableAmount: total2250Max, discountedAmount: total2250Max },
  );
  assert.equal(plan2250Max.amountValue, 22499999999977.5);
  assert.ok(plan2250Max.chineseText.endsWith('伍角整'));

  const totalMaxRoute = sumMoney(Array.from({ length: 10000 }, () => 9999999999.99));
  assert.equal(totalMaxRoute, 99999999999900);
  const planMaxRoute = resolveSalesExportSummaryPlan(
    [{ key: 'seq' }, { key: 'productName' }, { key: 'amount' }],
    10001,
    { itemAmount: totalMaxRoute, receivableAmount: totalMaxRoute, discountedAmount: totalMaxRoute },
  );
  assert.equal(planMaxRoute.amountValue, 99999999999900);
  assert.equal(planMaxRoute.chineseText, '玖拾玖万玖仟玖佰玖拾玖亿玖仟玖佰玖拾玖万玖仟玖佰元整');

  assert.equal(sumDecimal4([0.0005, 0.0005]), 0.001);
  assert.equal(sumDecimal4([1000000000000, 0.0001]), 1000000000000.0001);
});
