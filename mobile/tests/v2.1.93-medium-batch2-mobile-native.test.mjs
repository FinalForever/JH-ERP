// v2.1.93 中危第二批 13 项（移动端 9 + Android/iOS 原生 4）
// 权限门控、金额脱敏、防重入/防竞态、进货合计口径、披露与原生加固的回归断言。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { canSeeEntry } from '../app/src/lib/entries.ts';
import { purchaseOrderTotal } from '../app/src/lib/order-lines.ts';
import { sumKnownAmounts, isKnownAmount } from '../../src/lib/print-amounts.mjs';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) => source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^[ \t]*\/\/.*$/gm, '');

const javaPath = '../android/app/src/main/java/com/jherp/mobile/';
const swiftPath = '../ios/App/App/JHNativePlugin.swift';

/** 取出某个 Java 方法（从签名起，到下一个 @PluginMethod 或文件尾） */
function javaMethod(source, name) {
  const start = source.indexOf(`void ${name}(PluginCall call)`);
  assert.ok(start >= 0, `找不到 Java 方法 ${name}`);
  const next = source.indexOf('@PluginMethod', start);
  return source.slice(start, next === -1 ? source.length : next);
}

/** 取出某个 Swift @objc 方法体 */
function swiftMethod(source, name) {
  const marker = new RegExp(`func ${name}\\(_ call: CAPPluginCall\\)`);
  const found = marker.exec(source);
  assert.ok(found, `找不到 Swift 方法 ${name}`);
  const start = found.index;
  const next = source.indexOf('@objc func', start + 10);
  return source.slice(start, next === -1 ? source.length : next);
}

// ================================================================ 1. 对账入口与按钮的欠款权限

test('v2.1.93-2 #1 入口权限模型支持「任一权限即可」，对账要客户欠款或供应商应付', () => {
  // 行为断言：只有 finance.view 的员工看不到对账入口（后端 /api/finance/reconciliation 必 403）
  const reconciliation = { permission: 'finance.view', requiresAny: ['sensitive.customerDebt', 'sensitive.supplierDebt'] };
  assert.equal(canSeeEntry(reconciliation, (k) => k === 'finance.view'), false, '只有 finance.view 不显示');
  assert.equal(canSeeEntry(reconciliation, (k) => k === 'finance.view' || k === 'sensitive.supplierDebt'), true, '有供应商应付即可显示');
  assert.equal(canSeeEntry(reconciliation, (k) => k === 'sensitive.customerDebt'), false, '主权限不满足时附加权限不顶替');
  assert.equal(canSeeEntry({ permission: '' }, () => false), true, '无权限要求的入口恒显示');
  assert.equal(canSeeEntry({ permission: 'sales.view' }, (k) => k === 'sales.view'), true);

  const home = codeOnly(read('../app/src/pages/Home.tsx'));
  const functions = codeOnly(read('../app/src/pages/Functions.tsx'));
  const entry = /\{ label: '对账', icon: 'doc', path: '\/reconciliation', color: '#ef6c57', permission: 'finance\.view', requiresAny: \['sensitive\.customerDebt', 'sensitive\.supplierDebt'\] \}/;
  assert.match(home, entry, '首页对账入口');
  assert.match(functions, entry, '功能列表对账入口');
  assert.match(home, /const gridItems = HOME_GRID\.filter\(\(item\) => canSeeEntry\(item, can\)\);/, '首页统一走 canSeeEntry');
  assert.match(functions, /items: group\.items\.filter\(\(item\) => canSeeEntry\(item, can\)\)/, '功能列表统一走 canSeeEntry');
});

test('v2.1.93-2 #1 客户/供应商的对账按钮同口径：finance.view 且对应欠款权限', () => {
  const parties = codeOnly(read('../app/src/pages/Parties.tsx'));
  assert.match(parties, /\{can\('finance\.view'\) && can\('sensitive\.customerDebt'\) \? <button type="button" className="option" onClick=\{\(\) => \{ setMenuFor\(null\); navigate\(`\/reconciliation\/customer\/\$\{menuFor\.id\}`\); \}\}>对账单<\/button> : null\}/, '客户列表「对账单」菜单项');
  assert.match(parties, /\{can\('finance\.view'\) && can\('sensitive\.customerDebt'\) \? <button type="button" className="btn ghost" onClick=\{\(\) => navigate\(`\/reconciliation\/customer\/\$\{customer\.id\}`\)\}>对账<\/button> : null\}/, '客户详情「对账」按钮');
  assert.match(parties, /\{can\('finance\.view'\) && can\('sensitive\.supplierDebt'\) \? <button type="button" className="btn ghost" onClick=\{\(\) => guardNav\(\(\) => navigate\(`\/reconciliation\/supplier\/\$\{id\}`\)\)\}>对账<\/button> : null\}/, '供应商「对账」按钮');
  assert.doesNotMatch(parties, /\{can\('finance\.view'\) \? <button[^>]*>对账/, '旧的只看 finance.view 的门控已移除');
});

// ================================================================ 2. 盘点入口与列表

test('v2.1.93-2 #2 盘点入口 inventory.view || inventory.stocktake，列表无 inventory.view 时不发请求', () => {
  const functions = codeOnly(read('../app/src/pages/Functions.tsx'));
  // v2.1.94：可见性完全交给 requiresAny（旧写法主权限钉在 inventory.stocktake 上，只有 inventory.view 的人看不到入口）
  assert.match(
    functions,
    /\{ label: '盘点', icon: 'layers', path: '\/stocktake', color: '#10b981', permission: '', requiresAny: \['inventory\.stocktake', 'inventory\.view'\] \}/,
    '入口按「库存查看或盘点」放行'
  );
  const inventory = codeOnly(read('../app/src/pages/Inventory.tsx'));
  const listPage = inventory.slice(inventory.indexOf('export function StocktakeListPage'), inventory.indexOf('export function StocktakeEditorPage'));
  assert.match(listPage, /const canViewInventory = can\('inventory\.view'\);/, '取 inventory.view');
  assert.match(listPage, /if \(!canViewInventory\) return \{ items: \[\], total: 0, totalPages: 1 \};/, '无权限时连列表请求都不发');
  assert.match(listPage, /\}, \[canViewInventory\]\);/, '权限变化后重新判断');
  assert.match(listPage, /没有「查看库存」权限，无法查看历史盘点单/, '给出说明而不是空白');
});

test('v2.1.93-2 #2 新建盘点的选品/扫码对齐 products.view', () => {
  const inventory = codeOnly(read('../app/src/pages/Inventory.tsx'));
  const editor = inventory.slice(inventory.indexOf('export function StocktakeEditorPage'), inventory.indexOf('interface AlertRow'));
  assert.match(editor, /const canViewProducts = can\('products\.view'\);/, '取 products.view');
  assert.match(editor, /\{canViewProducts \? \(/, '选品/扫码按钮按权限显隐');
  assert.match(editor, /\{picking && canViewProducts \? <ProductPicker/, '选择器只在有权限时渲染');
  assert.match(editor, /没有「查看商品」权限，无法选品或扫码添加商品/, '无权限时说明原因');
});

// ================================================================ 3. 跨模块快捷跳转

test('v2.1.93-2 #3 跨模块快捷跳转按目标页面权限门控', () => {
  const salesDetail = codeOnly(read('../app/src/pages/SalesDetail.tsx'));
  assert.match(salesDetail, /<KV k="客户" v=\{can\('customers\.view'\)/, '销售详情客户名只在有 customers.view 时可点');
  assert.doesNotMatch(salesDetail, /<KV k="客户" v=\{<button type="button" className="accent" onClick=\{\(\) => navigate\(`\/customers\/\$\{order\.customerId\}`\)\}/, '旧的无条件跳转已移除');

  const salesEditor = codeOnly(read('../app/src/pages/SalesEditor.tsx'));
  assert.match(salesEditor, /const canViewSales = can\('sales\.view'\);/, '取 sales.view');
  assert.match(salesEditor, /\{canViewSales \? <button type="button" onClick=\{\(\) => \(dirty \? setSheet\('leave-sales'\) : navigate\('\/sales'\)\)\}><Icon name="doc" size=\{14\} \/>查看历史单据<\/button> : null\}/, '「查看历史单据」要 sales.view');
  assert.match(
    salesEditor,
    /if \(!canViewSales\) \{\s*\n\s*if \(!editId\) resetForm\(\);\s*\n\s*else back\('\/'\);\s*\n\s*return;\s*\n\s*\}/,
    '保存后无 sales.view 时不跳详情：新单清空、改单回首页'
  );

  const purchases = codeOnly(read('../app/src/pages/Purchases.tsx'));
  assert.match(purchases, /const canViewPurchases = can\('purchases\.view'\);/, '取 purchases.view');
  assert.match(purchases, /\{canViewPurchases \? <button type="button" onClick=\{\(\) => \(dirty \? setSheet\('leave-list'\) : navigate\('\/purchases'\)\)\}>/, '紧凑样式「返回列表」要 purchases.view');
  assert.match(purchases, /if \(!canViewPurchases\) \{ navigate\('\/', undefined, \{ replace: true \}\); return; \}/, '保存后无 purchases.view 时回首页');

  const quickPrice = codeOnly(read('../app/src/pages/QuickPrice.tsx'));
  assert.match(quickPrice, /const canViewProducts = can\('products\.view'\);/, '查价页取 products.view');
  assert.match(quickPrice, /onClick=\{\(\) => openProduct\(product\.id\)\}/, '结果行统一走 openProduct');
  assert.match(quickPrice, /function openProduct\(productId: string\) \{\s*\n\s*if \(!canViewProducts\) \{/, 'openProduct 先判权限');
  assert.doesNotMatch(quickPrice, /navigate\(`\/products\/\$\{product\.id\}`\)/, '旧的无条件跳转已移除');

  const inventory = codeOnly(read('../app/src/pages/Inventory.tsx'));
  const alerts = inventory.slice(inventory.indexOf('export function StockAlertsPage'));
  assert.match(alerts, /const canViewProducts = can\('products\.view'\);/, '库存预警页取 products.view');
  assert.match(alerts, /function openProductDetail\(productId: string\) \{\s*\n\s*if \(!canViewProducts\) \{/, 'openProductDetail 先判权限');
  assert.match(alerts, /onClick=\{\(\) => openProductDetail\(row\.id\)\}/, '预警行走统一入口');

  const mine = codeOnly(read('../app/src/pages/Mine.tsx'));
  assert.match(mine, /permission: 'products\.view' \}/, '库存预警提醒标目标权限');
  assert.match(mine, /permission: 'customers\.view' \}/, '客户欠款提醒标目标权限');
  assert.match(mine, /can\(item\.permission\) \? \(\s*\n\s*<button key=\{item\.key\}/, '无权限时提醒不可点');

  const productEditor = codeOnly(read('../app/src/pages/ProductEditor.tsx'));
  assert.match(productEditor, /const canViewSuppliers = can\('suppliers\.view'\)/, '商品编辑取 suppliers.view');
  assert.match(productEditor, /<Field label="供应商" onClick=\{canViewSuppliers \? \(\) => setSheet\('supplier'\) : undefined\}>/, '无权限时供应商字段不可点');
  assert.match(productEditor, /\{sheet === 'supplier' && canViewSuppliers \? \(/, '选择器只在有权限时渲染');
});

// ================================================================ 4. 经营分析失败态

test('v2.1.93-2 #4 经营分析接口失败（含 403）时不再渲染假 ¥0.00 KPI', () => {
  const analytics = codeOnly(read('../app/src/pages/Analytics.tsx'));
  assert.match(analytics, /\{!data \? \(error \? null : <Loading \/>\) : \(/, '无数据时只转圈，有错误就交给 ErrorBox');
  assert.doesNotMatch(analytics, /\{!data && !error \? <Loading \/> : \(/, '旧的「有错误也渲染 KPI」写法已移除');
  assert.ok(analytics.indexOf('<ErrorBox error={error} onRetry={load} />') < analytics.indexOf('{!data ? (error ? null : <Loading />) : ('), '错误提示在 KPI 卡片之前');
});

// ================================================================ 5. 金额脱敏

test('v2.1.93-2 #5 折后金额、本单应收、商品金额、整单优惠、实收、本单欠款与行金额都走 <Amount>', () => {
  const sales = codeOnly(read('../app/src/pages/SalesEditor.tsx'));
  for (const [pattern, label] of [
    [/<span className="we-input num ro" aria-label="折后金额"><Amount value=\{totals\.discountedAmount\} hide=\{hideAmounts\} \/><\/span>/, '折后金额'],
    [/<span>本单应收<\/span><b className="num"><Amount value=\{totals\.receivable\} hide=\{hideAmounts\} \/><\/b>/, '本单应收'],
    [/<Field label="商品金额"><span className="value num"><Amount value=\{totals\.goodsAmount\} hide=\{hideAmounts\} \/><\/span><\/Field>/, '商品金额'],
    [/<Field label="整单优惠"><span className="value num danger">-<Amount value=\{totals\.goodsAmount - totals\.discountedAmount\} hide=\{hideAmounts\} \/><\/span><\/Field>/, '整单优惠'],
    [/<span className="value num"><Amount value=\{receivedAmount\} hide=\{hideAmounts\} \/>（零售客户全额收款）<\/span>/, '全额收款'],
    [/<Field label="本单欠款"><span className="value num"><Amount value=\{Math\.max\(0, totals\.receivable - receivedAmount\)\} hide=\{hideAmounts\} \/><\/span><\/Field>/, '本单欠款'],
  ]) {
    assert.match(sales, pattern, label);
  }
  assert.doesNotMatch(sales, /money\(totals\.(discountedAmount|receivable|goodsAmount)\)/, '金额不再直接印 money()');
  assert.doesNotMatch(sales, /money\(Math\.max\(0, totals\.receivable - receivedAmount\)\)/, '本单欠款不再直接印 money()');

  const lineItems = codeOnly(read('../app/src/components/LineItems.tsx'));
  assert.match(lineItems, /<Amount value=\{lineAmount\(line, showDiscount\)\} hide=\{hideAmounts\} \/>/, '经典样式行金额');
  assert.match(lineItems, /<div className="cl-amount num"><Amount value=\{lineAmount\(line, showDiscount\)\} hide=\{hideAmounts\} \/><\/div>/, '紧凑样式行金额');
  assert.doesNotMatch(lineItems, /money\(lineAmount\(/, '行金额不再直接印 money()');
  assert.match(lineItems, /const \{ hideAmounts \} = useApp\(\);/, '紧凑明细卡取 hideAmounts');

  const webEntry = codeOnly(read('../app/src/components/WebEntry.tsx'));
  assert.match(webEntry, /<div className="we-amount num"><Amount value=\{lineAmount\(line, Boolean\(showDiscount\)\)\} hide=\{hideAmounts\} \/><\/div>/, '网页样式行金额');
  assert.match(webEntry, /<div className="we-amount num"><Amount value=\{0\} hide=\{hideAmounts\} \/><\/div>/, '空行金额也跟隐藏开关');
  assert.doesNotMatch(webEntry, /¥\{money\(lineAmount/, '网页样式不再直接印 money()');
});

// ================================================================ 6. 进货合计口径

test('v2.1.93-2 #6 进货单应付合计逐行取整后累加，与后端 payableAmount 同口径', () => {
  // 旧写法：整单未取整乘积求和再取整 → 0.125 × 3 = 0.375 → 0.38
  assert.equal(purchaseOrderTotal([{ qty: 1, unitPrice: 0.125 }, { qty: 1, unitPrice: 0.125 }, { qty: 1, unitPrice: 0.125 }]), 0.39, '逐行 0.13 后累加 = 0.39（后端每行 round2）');
  assert.notEqual(Math.round((0.375) * 100) / 100, 0.39, '与旧的整单取整口径确实不同');
  assert.equal(purchaseOrderTotal([{ qty: 3, unitPrice: 12.5 }]), 37.5);
  assert.equal(purchaseOrderTotal([{ qty: '2', unitPrice: '19.99' }, { qty: 1, unitPrice: 0.1 }]), 40.08, '字符串数量/单价同样按 round2 处理');
  assert.equal(purchaseOrderTotal([]), 0);
  assert.equal(purchaseOrderTotal([{ qty: 1.005, unitPrice: 3 }]), 3.03, '先按提交口径 round2 数量再相乘');

  const purchases = codeOnly(read('../app/src/pages/Purchases.tsx'));
  assert.match(purchases, /import \{ purchaseOrderTotal, toPurchaseItemPayload, validateLines, type OrderLine \} from '\.\.\/lib\/order-lines\.ts';/, '使用共享合计函数');
  assert.match(purchases, /const total = useMemo\(\(\) => purchaseOrderTotal\(lines\), \[lines\]\);/, '页面合计走 purchaseOrderTotal');
  assert.doesNotMatch(purchases, /lines\.reduce\(\(sum, line\) => sum \+ Number\(line\.qty \|\| 0\) \* Number\(line\.unitPrice \|\| 0\), 0\)/, '旧的整体求和写法已移除');
});

// ================================================================ 7. 多规格停用商品

test('v2.1.93-2 #7 多规格商品规格全停用时提示并无可用规格，不再落进单规格分支', () => {
  const web = codeOnly(read('../app/src/components/WebEntry.tsx'));
  assert.match(web, /if \(product\.hasMultiSpec && active\.length === 0\) \{/, '联想列表：按 hasMultiSpec 判定');
  assert.match(web, /该多规格商品暂无可用规格/, '给出明确提示');
  assert.match(web, /if \(product\.hasMultiSpec\) \{/, '多规格分支不再要求 active.length > 0');
  assert.doesNotMatch(web, /if \(product\.hasMultiSpec && active\.length > 0\) \{/, '旧条件已移除');
  // v2.2.06：回车直选的分支抽成 `pickFirst()`（型号全停用照样拦住），断言改看那一处
  assert.match(
    web,
    /function pickFirst\(key: string, product: LineProduct\) \{\s*\n\s*if \(product\.hasMultiSpec\) \{\s*\n\s*const active = \(product\.variants \|\| \[\]\)\.filter\(\(variant\) => !variant\.isDisabled\);\s*\n[\s\S]*?if \(active\.length === 0\) \{ toast\('该多规格商品暂无可用规格'\); return; \}\s*\n\s*setVariantOf\(product\.id\);\s*\n\s*return;\s*\n\s*\}\s*\n\s*choose\(key, product, null\);/,
    '回车直选同样拦住'
  );
  assert.doesNotMatch(web, /if \(first\.hasMultiSpec && active\.length > 0\) setVariantOf/, '旧的回车分支已移除');
});

// ================================================================ 8. 防重入与防竞态

test('v2.1.93-2 #8 五处保存函数首行防重入', () => {
  // v2.1.96：state 判定 `if (saving) return` 换成同步 `if (savingRef.current) return`
  const cases = [
    ['../app/src/pages/Purchases.tsx', /async function save\(\) \{\s*\n\s*if \(savingRef\.current\) return;/, 'PurchaseEditorPage'],
    ['../app/src/pages/Finance.tsx', /if \(savingRef\.current\) return;\s*\n\s*if \(!canCreate\)/, 'FinanceOrderEditorPage'],
    ['../app/src/pages/Finance.tsx', /if \(savingRef\.current\) return;\s*\n\s*if \(!canRecord\)/, 'DailyFinanceEditorPage'],
    ['../app/src/pages/Parties.tsx', /async function save\(\) \{\s*\n\s*if \(savingRef\.current\) return;\s*\n\s*if \(readOnly\) return;/, 'CustomerEditorPage'],
    ['../app/src/pages/Parties.tsx', /async function save\(\) \{\s*\n\s*if \(savingRef\.current\) return;\s*\n\s*const readOnly = !can\('suppliers\.manage'\);\s*\n\s*if \(readOnly\) return;/, 'SupplierEditorPage'],
  ];
  for (const [file, pattern, label] of cases) {
    assert.match(codeOnly(read(file)), pattern, `${label} 保存防重入`);
  }
});

test('v2.1.93-2 #8 三处异步查询用请求序号防旧响应覆盖新状态', () => {
  const finance = codeOnly(read('../app/src/pages/Finance.tsx'));
  assert.match(finance, /const unpaidSeq = useRef\(0\);/, '收付款：请求序号');
  assert.match(
    finance,
    /const id = \+\+unpaidSeq\.current;\s*\n\s*if \(!canCreate \|\| !canSeeUnpaid \|\| !party\)/,
    '收付款：切换往来单位时递增序号'
  );
  // v2.2.02：待核销单据改成 await + 单独的 unpaidError（失败不再折成空列表），序号判定保留
  assert.match(finance, /if \(id === unpaidSeq\.current\) setOrders\(data\.items \|\| \[\]\);/, '收付款：只接受最新响应');
  assert.match(finance, /const loadSeq = useRef\(0\);/, '对账单：请求序号');
  // v2.2.02：缺权限时不发请求（`if (!allowed) return;` 在 try 之前）
  assert.match(
    finance,
    /const seq = \+\+loadSeq\.current;\s*\n\s*setError\(null\);\s*\n\s*setData\(null\);\s*\n\s*if \(!allowed\) return;\s*\n\s*try \{\s*\n\s*const next = await api\.get<[\s\S]*?'\/api\/finance\/reconciliation'[\s\S]*?;\s*\n\s*if \(seq === loadSeq\.current\) setData\(next\);/,
    '对账单：切月份时旧响应被丢弃'
  );
  const analytics = codeOnly(read('../app/src/pages/Analytics.tsx'));
  assert.match(analytics, /const loadSeq = useRef\(0\);/, '经营分析：请求序号');
  assert.match(analytics, /const id = \+\+loadSeq\.current;/, '经营分析：切换时间范围时递增');
  assert.match(analytics, /if \(id === loadSeq\.current\) setData\(next\);/, '经营分析：主数据只接受最新响应');
  assert.match(analytics, /if \(id === loadSeq\.current\) setPurchase\(/, '经营分析：进货汇总同样判序号');
  assert.match(analytics, /if \(id === loadSeq\.current\) setOther\(/, '经营分析：其他收支同样判序号');
});

// ================================================================ 9. 客户编辑页加载失败

test('v2.1.93-2 #9 客户编辑页加载失败渲染可重试的 ErrorBox，不再永久转圈', () => {
  const parties = codeOnly(read('../app/src/pages/Parties.tsx'));
  const editor = parties.slice(parties.indexOf('export function CustomerEditorPage'), parties.indexOf('export function SuppliersPage'));
  assert.match(editor, /const \[loadError, setLoadError\] = useState<unknown>\(null\);/, '有 loadError 状态');
  // v2.1.96：catch / finally 里先校验加载序号（换 id 或卸载后不再 setState）
  assert.match(editor, /const load = useCallback\(async \(\) => \{[\s\S]*?catch \(err\) \{\s*\n\s*if \(seq !== loadSeq\.current\) return;\s*\n\s*setLoadError\(err\);/, 'load 捕获错误');
  assert.match(editor, /finally \{\s*\n\s*if \(seq === loadSeq\.current\) setLoaded\(true\);/, '无论成败都结束 loading（仅最新请求）');
  assert.match(editor, /if \(loadError\) return <Page title=\{id \? '编辑客户' : '新增客户'\} backFallback=\{editorBackFallback\}><ErrorBox error=\{loadError\} onRetry=\{load\} \/><\/Page>;/, '失败时可重试');
  assert.doesNotMatch(editor, /\.catch\(\(err\) => toast\(describeError\(err\)\)\);/, '不再只 toast 一下就卡住');
});

// ================================================================ 10. Android 备份

test('v2.1.93-2 #10 Android 禁止自动备份，并排除 WebView 缓存与私有偏好', () => {
  const manifest = read('../android/app/src/main/AndroidManifest.xml');
  assert.match(manifest, /android:allowBackup="false"/, '关闭自动备份');
  assert.doesNotMatch(manifest, /android:allowBackup="true"/, '旧值已移除');
  assert.match(manifest, /android:dataExtractionRules="@xml\/data_extraction_rules"/, 'Android 12+ 规则');
  assert.match(manifest, /android:fullBackupContent="@xml\/backup_rules"/, 'Android 11 及更早规则');

  const extraction = read('../android/app/src/main/res/xml/data_extraction_rules.xml');
  assert.match(extraction, /<cloud-backup>[\s\S]*<exclude domain="sharedpref" path="\." \/>[\s\S]*<\/cloud-backup>/, '云备份排除 sharedpref');
  assert.match(extraction, /<device-transfer>[\s\S]*<exclude domain="root" path="\." \/>[\s\S]*<\/device-transfer>/, '换机迁移同样排除');
  assert.match(extraction, /<exclude domain="file" path="\." \/>/, 'app_webview 等私有文件在 file 域内排除');

  const backup = read('../android/app/src/main/res/xml/backup_rules.xml');
  assert.match(backup, /<full-backup-content>[\s\S]*<exclude domain="database" path="\." \/>[\s\S]*<\/full-backup-content>/, '低版本备份排除数据库');
  assert.match(backup, /<exclude domain="sharedpref" path="\." \/>/, '低版本备份排除偏好');
});

// ================================================================ 11. Android 明文与证书

test('v2.1.93-2 #11 Android：移除冗余 usesCleartextTraffic，WebView 层拒绝非局域网 http', () => {
  const manifest = read('../android/app/src/main/AndroidManifest.xml');
  assert.doesNotMatch(manifest, /usesCleartextTraffic/, '冗余属性已移除');

  const store = codeOnly(read(javaPath + 'ServerStore.java'));
  assert.match(store, /static boolean blockedCleartextRequest\(Uri uri\) \{[\s\S]{0,400}?if \(!"http"\.equals\(scheme\)\) return false;[\s\S]{0,120}?return !isLocalNetworkHost\(uri\.getHost\(\)\);/, '明文拦截判定与 cleartextPolicyError 同口径');

  const main = codeOnly(read(javaPath + 'MainActivity.java'));
  assert.match(main, /bridge\.setWebViewClient\(new LocalNetworkWebViewClient\(bridge\)\);/, '装自定义 WebViewClient');
  assert.match(main, /class LocalNetworkWebViewClient extends BridgeWebViewClient/, '继承 Capacitor 客户端，桥功能不受影响');
  assert.match(
    main,
    /public WebResourceResponse shouldInterceptRequest\(WebView view, WebResourceRequest request\) \{\s*\n\s*Uri url = request == null \? null : request\.getUrl\(\);\s*\n\s*if \(ServerStore\.blockedCleartextRequest\(url\)\) return blockedCleartext\(\);/,
    '请求层拦截公网 http'
  );
  assert.match(main, /public boolean shouldOverrideUrlLoading\(WebView view, WebResourceRequest request\) \{[\s\S]{0,200}?if \(ServerStore\.blockedCleartextRequest\(url\)\) return true;/, '顶层跳转同样拦截');
});

test('v2.1.93-2 #11 Android：公网 HTTPS 不再信任用户 CA，局域网自签名仍有兜底', () => {
  const nsc = read('../android/app/src/main/res/xml/network_security_config.xml');
  const baseConfig = nsc.slice(nsc.indexOf('<base-config'), nsc.indexOf('</base-config>'));
  assert.match(baseConfig, /<certificates src="system" \/>/, 'base-config 只信任系统 CA');
  assert.doesNotMatch(baseConfig, /<certificates src="user" \/>/, 'base-config 不再无条件信任用户 CA');
  assert.match(nsc, /<domain-config cleartextTrafficPermitted="true">[\s\S]*?<domain includeSubdomains="true">localhost<\/domain>[\s\S]*?<certificates src="user" \/>[\s\S]*?<\/domain-config>/, '用户 CA 只保留在可静态声明的局域网域名上');
  assert.match(nsc, /<domain includeSubdomains="true">local<\/domain>/, '*.local 主机名');

  const main = codeOnly(read(javaPath + 'MainActivity.java'));
  // v2.1.94：只放行「单纯 UNTRUSTED」——过期/域名不匹配/尚未生效/格式非法任何一个成立都拒绝
  assert.match(
    main,
    /boolean onlyUntrusted = error\.hasError\(SslError\.SSL_UNTRUSTED\)[\s\S]{0,600}?!error\.hasError\(SslError\.SSL_EXPIRED\)[\s\S]{0,400}?!error\.hasError\(SslError\.SSL_IDMISMATCH\)[\s\S]{0,400}?!error\.hasError\(SslError\.SSL_NOTYETVALID\)[\s\S]{0,400}?!error\.hasError\(SslError\.SSL_DATE_INVALID\)[\s\S]{0,400}?!error\.hasError\(SslError\.SSL_INVALID\)/,
    '混合错误（过期/域名不匹配/尚未生效）不再被一并放行'
  );
  assert.match(main, /String rawUrl = error\.getUrl\(\);/, 'getUrl() 判空');
  assert.match(
    main,
    /if \(onlyUntrusted && host != null && !host\.isEmpty\(\) && ServerStore\.isLocalNetworkHost\(host\)\) \{\s*\n\s*handler\.proceed\(\);/,
    '只有局域网地址的单纯自签名证书放行'
  );
  assert.match(main, /handler\.cancel\(\);/, '其余证书错误一律取消');

  const java = codeOnly(read(javaPath + 'JHNativePlugin.java'));
  const testServer = javaMethod(java, 'testServer');
  assert.match(testServer, /isSslTrustFailure\(e\) && ServerStore\.isLocalNetworkHost\(Uri\.parse\(base\)\.getHost\(\)\)/, '「测试连接」只对局域网地址重试自签名');
  assert.match(testServer, /openHealthConnection\(base, true\)/, '重试使用局域网专用连接');
  assert.match(java, /private static boolean isSslTrustFailure\(Throwable error\) \{[\s\S]{0,400}?SSLHandshakeException[\s\S]{0,200}?CertificateException/, '只识别证书信任失败');
  assert.match(java, /private HttpURLConnection openHealthConnection\(String base, boolean localSelfSigned\)[\s\S]{0,900}?https\.setSSLSocketFactory\(ServerStore\.localSelfSignedSocketFactory\(\)\)/, '仅在 localSelfSigned 时换工厂');
  assert.match(codeOnly(read(javaPath + 'ServerStore.java')), /static SSLSocketFactory localSelfSignedSocketFactory\(\) throws Exception/, '工厂由 ServerStore 统一提供');
});

// ================================================================ 12. iOS 生物识别

test('v2.1.93-2 #12 iOS：getBiometricLoginCredential 在 URL 校验后把 Keychain 读取派发到后台队列', () => {
  const swift = codeOnly(read(swiftPath));
  const body = swiftMethod(swift, 'getBiometricLoginCredential');
  const guardIndex = body.indexOf('expectedServer == ServerStore.shared.savedServerURL');
  const dispatchIndex = body.indexOf('DispatchQueue.global(qos: .userInitiated).async {');
  const copyIndex = body.indexOf('SecItemCopyMatching(query as CFDictionary, &result)');
  assert.ok(guardIndex >= 0, '仍先校验服务器地址');
  assert.ok(dispatchIndex > guardIndex, '校验完成之后才派发');
  assert.ok(copyIndex > dispatchIndex, 'SecItemCopyMatching 在后台队列里执行');
  assert.match(
    body,
    /let payload: \[String: Any\] = \["ok": true, "credential":[\s\S]{0,200}?DispatchQueue\.main\.async \{ call\.resolve\(payload\) \}/,
    '结果仍通过同一个 call 回到主队列回报',
  );
});

// ================================================================ 13. iOS 分享 ZIP

test('v2.1.93-2 #13 iOS：ZIP 临时文件用 .completeFileProtection，并发会话上限 2', () => {
  const swift = codeOnly(read(swiftPath));
  assert.match(swift, /private static let maxConcurrentZipTransfers = 2/, '并发上限常量');
  const body = swiftMethod(swift, 'beginShareZipTransfer');
  assert.match(
    body,
    /FileManager\.default\.createFile\(atPath: fileURL\.path, contents: nil, attributes: \[\.protectionKey: FileProtectionType\.complete\]\)/,
    '创建时即带完整文件保护'
  );
  assert.match(body, /guard self\.zipShareTransfers\.count < Self\.maxConcurrentZipTransfers else \{/, '先判并发上限');
  assert.match(body, /同时进行的分享会话过多/, '超限给出明确错误');
  assert.ok(body.indexOf('self.cleanupExpiredZipShareTransfers()') < body.indexOf('zipShareTransfers.count < Self.maxConcurrentZipTransfers'), '先清理过期会话再判上限');
});

// ================================================================ 附加：Node 可直接加载的金额模块

test('v2.1.93-2 附加：打印金额判定抽到纯 JS 模块，print-template 可被 Node 直接加载', () => {
  assert.equal(isKnownAmount(0), true);
  assert.equal(isKnownAmount(undefined), false);
  assert.equal(isKnownAmount(null), false);
  assert.equal(isKnownAmount(''), false);
  assert.equal(isKnownAmount(Number.NaN), false);
  assert.equal(sumKnownAmounts([1, 2.005]), 3.01);
  assert.ok(Number.isNaN(sumKnownAmounts([1, undefined])), '任一行缺失即整项未知');
  const template = codeOnly(read('../../src/lib/print-template.ts'));
  assert.match(template, /import \{ sumKnownAmounts, sumRounded2 \} from '\.\/print-amounts\.mjs';/, 'print-template 只从纯 JS 模块取值');
  assert.doesNotMatch(template, /from '\.\/print-geometry'/, '不再有 Node 解析不了的扩展名导入');
  const geometry = codeOnly(read('../../src/lib/print-geometry.ts'));
  assert.match(geometry, /export \{ MASKED_MONEY_TEXT, isKnownAmount, sumKnownAmounts \};/, '原有导入路径保持不变');
});
