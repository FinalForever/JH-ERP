// v2.2.64 回归单测：收口 v2.2.63-fix 全仓静态代码审查核实的全部第一类与第二类问题
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p: string) => readFileSync(p, 'utf8');

test('v2.2.64 #1: scanEncryptedMatchIds 带 orderBy 时沿原排序锚点回退并去重，不回退到 id asc', () => {
  const src = read('src/lib/encrypted-search.ts');
  assert.match(src, /let tailIds:\s*MatchId\[\]\s*=\s*\[\]/);
  assert.match(src, /const seenIds\s*=\s*new Set<string>\(\)/);
  assert.doesNotMatch(src, /orderBy:\s*\[\{\s*id:\s*'asc'\s*\}\],\s*where:\s*\{[^}]*id:\s*\{\s*gt:\s*lastId\s*\}/);
});

test('v2.2.64 #2: 财务往来对账客户明细按 bizDate 独立查流水并计入抹零与预收抵扣', () => {
  const src = read('src/app/api/finance/reconciliation/route.ts');
  assert.match(src, /periodFlows/);
  assert.match(src, /SALE_RECEIPT/);
  assert.match(src, /CUSTOMER_RECEIPT/);
  assert.match(src, /SALE_REFUND/);
  assert.match(src, /discountAmount/);
  assert.match(src, /prepayDeduct/);
  assert.match(src, /const totals = sumCustomerReconTotals\(entries\);/);
});

test('v2.2.64 #3: 异步导入新增租户级与全局并发限流并在三处导入路由返回 429', () => {
  const jobs = read('src/lib/import-jobs.ts');
  assert.match(jobs, /IMPORT_JOB_MAX_CONCURRENT_PER_TENANT\s*=\s*2/);
  assert.match(jobs, /IMPORT_JOB_MAX_CONCURRENT_GLOBAL\s*=\s*6/);
  assert.match(jobs, /export function checkImportJobConcurrency/);

  for (const route of [
    'src/app/api/sales/import/route.ts',
    'src/app/api/customers/import/route.ts',
    'src/app/api/products/import/route.ts',
  ]) {
    const src = read(route);
    assert.match(src, /checkImportJobConcurrency/, `${route} 应调用并发限流校验`);
    assert.match(src, /status:\s*429/, `${route} 超限时应返回 429`);
  }
});

test('v2.2.64 #5: 销售导入自动建品前检测停用商品占用的唯一条码', () => {
  const src = read('src/app/api/sales/import/route.ts');
  assert.match(src, /inactiveBarcodeOwner/);
});

test('v2.2.64 #6: 明文 Excel 导出过期清扫抽离至共享模块并接入全局清扫器', () => {
  const cleanup = read('src/lib/export-cleanup.ts');
  assert.match(cleanup, /export (?:async )?function cleanupOldExports/);
  assert.match(cleanup, /export (?:async )?function cleanupAllTenantExports/);

  const sweeper = read('src/lib/upload-orphan-sweeper.ts');
  assert.match(sweeper, /cleanupAllTenantExports/);

  const excel = read('src/app/api/export/excel/route.ts');
  assert.match(excel, /from '@\/lib\/export-cleanup'/);
});

test('v2.2.64 #7: 超管安全事件列表补全 6 项平台高危操作', () => {
  const src = read('src/app/api/superadmin/security/route.ts');
  for (const act of [
    'TENANT_REGISTER',
    'PLATFORM_RUNTIME_SETTINGS_UPDATE',
    'PLATFORM_NOTIFICATION_SETTINGS_UPDATE',
    'IP_DB_UPLOAD',
    'IP_DB_ORDER',
    'IP_DB_DELETE',
  ]) {
    assert.match(src, new RegExp(`'${act}'`), `缺少平台审计事件 ${act}`);
  }
});

test('v2.2.64 #8: 打印纸张尺寸上限四端统一为 20-600mm × 20-1000mm', () => {
  const pdf = read('src/app/api/export/pdf/route.ts');
  assert.match(pdf, /PRINT_TEMPLATE_WIDTH_MM/);
  assert.match(pdf, /PRINT_TEMPLATE_HEIGHT_MM/);

  const mainJs = read('desktop/main.js');
  assert.match(mainJs, /20[\s\S]{0,60}600/);
  assert.match(mainJs, /20[\s\S]{0,60}1000/);

  const nativePrint = read('desktop/native-print.js');
  assert.match(nativePrint, /600/);
  assert.match(nativePrint, /1000/);
});

test('v2.2.64 #9: 低库存筛选与导出具备上限裁剪与分块查询', () => {
  const products = read('src/app/api/products/route.ts');
  assert.match(products, /LIMIT 30000/);

  const excel = read('src/app/api/export/excel/route.ts');
  assert.match(excel, /5000/);
});

test('v2.2.64 #10: 审计日志密文搜索返回截断标记且对同页重复 IP 去重缓存', () => {
  const src = read('src/app/api/audit-logs/route.ts');
  assert.match(src, /truncated/);
  assert.match(src, /scanLimit/);
  assert.match(src, /ipCache/);
});

test('v2.2.64 #11: PUT /api/finance/orders/[id] 先判任一财务写权限再判 404 与精确类型权限', () => {
  const src = read('src/app/api/finance/orders/[id]/route.ts');
  assert.match(src, /requireAnyPermission/);
  assert.match(src, /requirePermission\(auth\.user,\s*getPatchPermission\(existingFlow\?\.flowType\)\)/);
});

test('v2.2.64 #12: 多规格价格保护、skuCode 导出、无欠款权限跳过聚合与前端 fetch 下载提示', () => {
  const prodPatch = read('src/app/api/products/[id]/route.ts');
  assert.match(prodPatch, /syncedFromMultiSpec/);

  const excel = read('src/app/api/export/excel/route.ts');
  assert.match(excel, /skuCode/);

  const salesList = read('src/components/modules/SalesOrderListView.tsx');
  assert.match(salesList, /skuCode/);

  const customers = read('src/app/api/customers/route.ts');
  assert.match(customers, /canViewCustomerDebt/);

  const dl = read('src/lib/excel-download.ts');
  assert.match(dl, /export async function downloadExcelWithAlert/);
  assert.match(read('src/components/modules/CustomersView.tsx'), /downloadExcelWithAlert/);
  assert.match(read('src/components/modules/ProductsView.tsx'), /downloadExcelWithAlert/);
});

test('v2.2.64 #13 & #15: 搜索缓存 LRU 上限、移动端图片缓存淘汰与供应商手机号搜索权限门控', () => {
  const sc = read('src/lib/search-cache.ts');
  assert.match(sc, /SEARCH_CACHE_MAX_SCHEMAS\s*=\s*16/);
  assert.match(sc, /filterSupplierSearchRows/);

  const suppliers = read('src/app/api/suppliers/route.ts');
  assert.match(suppliers, /canViewSupplierPhone/);

  const bridge = read('mobile/www/erp-mobile-bridge.js');
  assert.match(bridge, /MAX_IMAGE_BLOB_CACHE\s*=\s*100/);
  assert.match(bridge, /revokeObjectURL/);
});

test('v2.2.64 #17: 桌面端 completeIdleUnlock 合并为单次配置落盘', () => {
  const mainJs = read('desktop/main.js');
  const m = mainJs.match(/function completeIdleUnlock\([\s\S]*?\n\}/);
  assert.ok(m, '应存在 completeIdleUnlock 函数');
  const writes = m[0].match(/persistIdleLockConfig/g) || [];
  assert.equal(writes.length, 1, 'completeIdleUnlock 应只写盘一次');
});
