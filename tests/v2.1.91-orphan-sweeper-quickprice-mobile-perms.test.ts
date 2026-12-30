import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.91 单测（第 78–82 项）：孤儿上传文件批量差集与租户轮转、快速查价回车与进货价权限、
 * 移动端新建入口权限、收付款打印兜底、开单页进货价与仪表盘毛利权限
 *
 *  78. 孤儿清理每个文件都跑一次 7 张表 + LOCK TABLE 的事务；预算被第一个账套吃光后其余账套永远轮不到；
 *      `.trash/` 到期清理还占孤儿扫描预算。
 *  79. 快速查价输入框回车无反应；进货价列只看 `role === 'ADMIN'`。
 *  80. 移动端 6 处新建入口（收款/付款、记一笔、新建盘点、去进货、进货、开单）与对账导出不看权限，点进去 403。
 *  81. 收付款打印 `handlePrint` 没有 catch，失败无提示；单据日期用 UTC 切片。
 *  82. 开单页进货价参考/低于进货价预警和仪表盘毛利卡片只看 `role === 'ADMIN'`。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 78. 孤儿上传清理

test('v2.1.91 孤儿清理：一次只读查询取全部引用，只对疑似孤儿做终审并扣预算', () => {
  const code = codeOnly(read('src/lib/upload-orphan-sweeper.ts'));

  // 7 张核心表在同一批查询里取引用
  const collect = code.slice(code.indexOf('export async function collectReferencedUploadNames'), code.indexOf('export async function sweepAllUploadOrphans'));
  for (const table of ['products', 'product_variants', 'sales_orders', 'purchase_orders', 'fund_flows', 'system_settings', 'print_templates']) {
    assert.ok(collect.includes(table), `引用查询覆盖 ${table}`);
  }
  assert.match(collect, /SELECT DISTINCT value FROM \(/, '一次差集查询');
  assert.match(collect, /const name = parseOwnedUploadUrl\(row\.value\);/, '按合法上传地址归一化文件名');

  const sweep = code.slice(code.indexOf('export async function sweepSchemaUploads'), code.indexOf('export async function purgeTrashUploads'));
  assert.match(sweep, /const references = await collectReferencedUploadNames\(schema\)\.catch\(\(\) => null\);/, '先批量取引用');
  assert.match(sweep, /if \(!references\) \{[\s\S]*?return result;/, '表结构异常时宁可不清');
  assert.match(sweep, /if \(references\.names\.has\(name\) \|\| references\.layoutTexts\.some\(\(text\) => text\.includes\(name\)\)\) \{[\s\S]*?continue;/, '命中的直接跳过');
  const candidate = sweep.indexOf('const stat = await fs.stat(path.join(root, name))');
  const budget = sweep.indexOf('budget.left -= 1;');
  const remove = sweep.indexOf('removeUploadIfUnreferenced(schema, name, ');
  assert.ok(candidate > 0 && budget > candidate && remove > budget, '先判龄、再扣预算、最后终审');
  assert.equal((sweep.match(/removeUploadIfUnreferenced\(/g) || []).length, 1, '每个文件最多一次终审（不再遍历全部文件都开事务)');

  // .trash 独立清理，不吃孤儿预算
  assert.match(sweep, /result\.purged \+= await purgeTrashUploads\(schema, now, trashMs\);/, 'trash 到期清理独立执行');
  const purge = code.slice(code.indexOf('export async function purgeTrashUploads'), code.indexOf('export async function collectReferencedUploadNames'));
  assert.doesNotMatch(purge, /budget/, 'trash 清理不动预算');

  // 租户公平轮转
  const all = code.slice(code.indexOf('export async function sweepAllUploadOrphans'), code.indexOf('const SWEEPER_KEY'));
  assert.match(all, /let schemaRotation = 0;|schemaRotation = \(schemas\.indexOf\(schema\) \+ 1\) % schemas\.length;/, '维护轮转游标');
  assert.match(all, /\[\.\.\.schemas\.slice\(schemaRotation % schemas\.length\), \.\.\.schemas\.slice\(0, schemaRotation % schemas\.length\)\]/, '按游标轮转账套顺序');
});

// ================================================================ 79. 快速查价

test('v2.1.91 快速查价：回车即查询，进货价列按 sensitive.purchasePrice', () => {
  const code = codeOnly(read('src/components/QuickPriceModal.tsx'));
  assert.match(code, /onKeyDown=\{onEnterKeyDown\(\(\) => \{ void submitQuickPriceSearch\(\); \}\)\}/, '回车触发查询');
  assert.match(code, /currentUser: CurrentUser;/, '接收当前用户');
  assert.match(code, /const canSeePurchase = hasUserPermission\(currentUser, 'sensitive\.purchasePrice'\) && showPurchasePriceInQuickPrice !== false;/, '进货价按敏感权限并叠加设置项v2.2.78');
  assert.match(code, /\{canSeePurchase && <th className="py-2 px-2 text-right text-amber-700">进货价/, '表头受限');
  assert.match(code, /\{canSeePurchase && \(\s*\n\s*<td className="py-2 px-2 text-right font-mono text-amber-700">/, '单元格受限');
  assert.doesNotMatch(code, /role === 'ADMIN'/, '不再写死管理员');
  assert.match(codeOnly(read('src/components/ErpWorkspace.tsx')), /<QuickPriceModal\s*\n\s*open=\{quickPriceOpen\}\s*\n\s*onClose=\{\(\) => setQuickPriceOpen\(false\)\}\s*\n\s*currentUser=\{currentUser\}/, '工作区传当前用户');
});

// ================================================================ 80. 移动端新建入口

test('v2.1.91 移动端：收款/付款、记一笔、新建盘点、去进货、进货、开单与对账导出都按权限显示', () => {
  const finance = codeOnly(read('mobile/app/src/pages/Finance.tsx'));
  assert.match(finance, /const canCreateOrder = kind === 'RECEIPT' \? can\('finance\.collect'\) : can\('finance\.pay'\);/, '收/付款按对应权限');
  assert.match(finance, /\{canCreateOrder && <Fab label=\{kind === 'RECEIPT' \? '收款' : '付款'\}/, '收付款入口受限');
  assert.match(finance, /\{can\('finance\.record'\) && <Fab label="记一笔"/, '记一笔按 finance.record');
  // v2.1.99：导出按钮补 disabled={exporting} 与「导出中…」文案，权限门控不变
  // v2.2.02：allowed 已含 finance.view + 对应往来欠款敏感权限（缺任一不渲染导出入口），导出仍要 finance.export
  assert.match(finance, /right=\{allowed && data && can\('finance\.export'\) \? <button type="button" className="sub accent" disabled=\{exporting\} onClick=\{exportExcel\}>\{exporting \? '导出中…' : '导出'\}<\/button> : undefined\}/, '对账导出按 finance.export + 往来欠款权限');

  const inventory = codeOnly(read('mobile/app/src/pages/Inventory.tsx'));
  assert.match(inventory, /const canStocktake = can\('inventory\.stocktake'\);/, '新建盘点按 inventory.stocktake');
  assert.match(inventory, /\{canStocktake && <Fab label="新建盘点"/, '新建盘点入口受限');
  assert.match(inventory, /\{can\('purchases\.create'\) && <Fab label="去进货"/, '去进货按 purchases.create');

  assert.match(codeOnly(read('mobile/app/src/pages/Purchases.tsx')), /\{can\('purchases\.create'\) && <Fab label="进货"/, '进货按 purchases.create');
  // v2.2.11：三种单据都先要 sales.create（后端 POST /api/sales 同口径），再叠 Tab 对应的细分权限
  assert.match(codeOnly(read('mobile/app/src/pages/SalesList.tsx')), /\{can\('sales\.create'\) && can\(tab === 'RETURN' \? 'sales\.return\.create' : tab === 'QUOTE' \? 'sales\.quote\.create' : 'sales\.create'\) && <Fab label="开单"/, '开单按 Tab 对应创建权限');
});

// ================================================================ 81. 收付款打印

test('v2.1.91 收付款单打印：失败要有提示，单据日期走业务日期', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderPrintModal.tsx'));
  const print = code.slice(code.indexOf('async function handlePrint()'), code.indexOf('async function handleExportPdf()'));
  assert.match(print, /\} catch \(e\) \{/, 'handlePrint 补 catch');
  assert.match(print, /setTip\([^\n]*打印失败/, '失败写进提示');
  assert.match(print, /finally \{\s*\n\s*setBusy\(null\);/, '仍然复位 busy');
  assert.match(code, /formatBusinessDate\(order\.bizDate\)/, '单据日期按东八区');
  assert.match(code, /\{doc\?\.orderDate \? formatBusinessDate\(doc\.orderDate\) : '-'\}/, '明细单据日期按东八区');
  assert.doesNotMatch(code, /order\.bizDate\.slice\(0, 10\)/, '不再 UTC 切片');
});

// ================================================================ 82. 进价与毛利权限

test('v2.1.91 开单页与仪表盘：进货价参考、低于进货价预警、毛利卡片按敏感权限', () => {
  const editor = codeOnly(read('src/components/modules/SalesOrderEditor.tsx'));
  assert.match(editor, /const canSeePurchasePrice = hasUserPermission\(user, 'sensitive\.purchasePrice'\);/, '进货价按敏感权限');
  assert.match(editor, /field !== 'purchasePrice' \|\| canSeePurchasePrice/, '价格提示字段按权限过滤');
  assert.match(editor, /const belowPurchase = settings\.warnBelowPurchasePrice && canSeePurchasePrice &&/, '低于进货价预警按权限');
  assert.doesNotMatch(editor, /user\.role === 'ADMIN'/, '不再写死管理员');

  const dashboard = codeOnly(read('src/components/modules/DashboardView.tsx'));
  assert.match(dashboard, /currentUser: CurrentUser;/, '接收当前用户');
  assert.match(dashboard, /const canSeeProfit = hasUserPermission\(currentUser, 'sensitive\.grossProfit'\);/, '毛利按 sensitive.grossProfit');
  // v2.1.93：毛利卡片还要看得到销售数据（sales.view || analytics.view），否则是空汇总上的假 ¥0.00
  assert.match(dashboard, /\{canSeeProfit && canSeeSalesData \? '本月估算毛利/, '毛利卡片标题');
  assert.match(dashboard, /\{canSeeProfit && canSeeSalesData \? \(/, '毛利卡片内容');
  assert.match(codeOnly(read('src/components/ErpWorkspace.tsx')), /<DashboardView currentUser=\{currentUser\}/, '工作区传当前用户');
});
