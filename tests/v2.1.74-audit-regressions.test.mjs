import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (path) => readFileSync(path, 'utf8');

test('v2.1.74 #1：加密筛选保留混合标量条件、关系量词与活动事务客户端', () => {
  const matcher = read('src/lib/crypto-field.ts');
  const prisma = read('src/lib/prisma.ts');
  assert.match(matcher, /scalarMatches|matchesScalar|matchScalar/);
  assert.match(matcher, /every/);
  assert.match(matcher, /none/);
  assert.match(matcher, /isNot/);
  assert.match(prisma, /transactionContext\?\.schema === safe \? transactionContext\.tx : baseClient/);
  // 完整记录回查改为分块（同一批命中 id 一次回查），不再受 id 参数上限与整表行对象影响
  assert.match(prisma, /for \(const chunk of chunkIds\(ids, DETAIL_FETCH_CHUNK\)\)/);
  assert.match(prisma, /for \(const chunk of chunkIds\(pageIds, DETAIL_FETCH_CHUNK\)\)/);
});

test('v2.1.74 #2：raw SQL 返回的库存预警与多规格信息均解密后再消费', () => {
  const dashboard = read('src/app/api/dashboard/route.ts');
  assert.match(dashboard, /lowStockProducts:\s*decryptResultDeep\(lowStockProducts\)/);
  const purchase = read('src/app/api/purchases/[id]/route.ts');
  assert.match(purchase, /specName:\s*decryptField\(rows\[0\]\.spec_name\)/);
  const sales = read('src/app/api/sales/[id]/route.ts');
  assert.match(sales, /specName:\s*decryptField\(rows\[0\]\.spec_name\)/);
  assert.match(sales, /barcode:\s*decryptField\(rows\[0\]\.barcode\)/);
});

test('v2.1.74 #3：CSV 备注按权限导出并防公式前缀，Excel 毛利和备注按字段权限', () => {
  const csv = read('src/app/api/sales/route.ts');
  assert.match(csv, /const canExportRemark = canViewRemark/);
  // v2.1.92：公式前缀转义抽到 src/lib/spreadsheet-text.ts（sanitizeSpreadsheetText），销售 CSV 改为复用
  assert.match(csv, /import \{ sanitizeSpreadsheetText \} from '@\/lib\/spreadsheet-text'/);
  assert.match(read('src/lib/spreadsheet-text.ts'), /\/\^\[-=\+@\\t\\r\\n\]\//);
  assert.match(csv, /csvText\(canExportRemark \? r\.remark : ''\)/);

  const excel = read('src/app/api/export/excel/route.ts');
  assert.match(excel, /c\.key !== 'grossProfit' \|\| hasPermission\(auth\.user, 'sensitive\.grossProfit'\)/);
  assert.match(excel, /case 'grossProfit': rowObj\[col\.key\] = hasPermission\(auth\.user, 'sensitive\.grossProfit'\)/);
  assert.match(excel, /case 'orderRemark': rowObj\[col\.key\] = hasPermission\(auth\.user, 'sensitive\.customerAddress'\)/);
});

test('v2.1.74 #3：收付款和对账财务导出成功路径都写入 DATA_EXPORT', () => {
  const orders = read('src/app/api/finance/orders/export/route.ts');
  assert.match(orders, /action:\s*'DATA_EXPORT'/);
  assert.match(orders, /entityType:\s*isReceipt \? 'RECEIPT' : 'PAYMENT'/);
  const reconciliation = read('src/app/api/finance/reconciliation/export/route.ts');
  assert.match(reconciliation, /action:\s*'DATA_EXPORT'/);
  assert.match(reconciliation, /entityType:\s*'RECONCILIATION'/);
});
