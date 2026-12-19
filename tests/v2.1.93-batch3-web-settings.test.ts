import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { serializeSystemSettingsForClient } from '../src/lib/system-settings-response';
import { DEFAULT_SALES_PRICE_HINT_FIELDS } from '../src/lib/sales-price-hint';

/**
 * v2.1.93 第三批（第 16–35 项里的 Web 侧中危）回归：
 *
 * 10. 首屏设置统一走 serializeSystemSettingsForClient（下发 salesPriceHintFields）。
 * 11. 设置页按 settings-patch-permissions 的分组绑定禁用态，不再一律 !canEditAnySettings。
 * 12. 新建单据默认日期走业务日（UTC+8），不再用浏览器本地时区。
 * 13. 用户/角色列表加载失败要报错并可重试。
 * 14. 采购退货：新建清空退款账户、列表加载有序号守卫、提交后只触发一次加载。
 * 15. 对账：汇总/明细加载有序号守卫，欠款合计遇脱敏行显示 ***。
 * 16. 库存：列表加载守卫，盘点页无 products.view 时不发请求并给提示。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// ================================================================ 10. 首屏设置

test('v2.1.93-b3 #10 首屏设置走统一序列化，salesPriceHintFields 必须下发', () => {
  const page = codeOnly(read('src/app/page.tsx'));
  assert.match(page, /const initialSettings = serializeSystemSettingsForClient\(dbSettings\) as unknown as SystemSettings;/, '首屏设置由序列化函数生成');
  assert.match(page, /import \{ serializeSystemSettingsForClient \} from '@\/lib\/system-settings-response';/, '引入共享白名单');
  assert.doesNotMatch(page, /orgAccount: dbSettings\.orgAccount/, '手写字段清单已删除');

  const serialized = serializeSystemSettingsForClient({
    shopName: '测试店',
    salesPriceHintFields: ['retailPrice', 'wholesalePrice'],
    notificationSmtpPassword: 'must-not-leak',
  });
  assert.deepEqual(serialized.salesPriceHintFields, ['retailPrice', 'wholesalePrice'], '价格提示列随首屏下发');
  assert.equal(serialized.shopName, '测试店');
  assert.equal('notificationSmtpPassword' in serialized, false, '白名单之外的字段不下发');
  const fallback = serializeSystemSettingsForClient({ salesPriceHintFields: null });
  assert.deepEqual(fallback.salesPriceHintFields, [...DEFAULT_SALES_PRICE_HINT_FIELDS], '非法值回落到默认列');
});

// ================================================================ 11. 设置页禁用态

test('v2.1.93-b3 #11 设置页：分区控件按 settings-patch-permissions 的分组绑定禁用态', () => {
  const view = codeOnly(read('src/components/modules/SettingsView.tsx'));
  const line = (field: string) => {
    const found = view.split('\n').find((row) => row.includes(`form.${field}`) || row.includes(`form.${field}`));
    return found || '';
  };
  /** 取控件所在片段（含跨行的 disabled= 与 value=/checked=） */
  const control = (field: string) => {
    const index = view.indexOf(`value={form.${field}}`) >= 0 ? view.indexOf(`value={form.${field}}`) : view.indexOf(`checked={form.${field}`);
    assert.ok(index >= 0, `找不到 ${field} 的控件`);
    return view.slice(Math.max(0, index - 400), index);
  };
  const permissionOf = (field: string) => {
    const block = control(field);
    const start = Math.max(block.lastIndexOf('<input'), block.lastIndexOf('<select'), block.lastIndexOf('<textarea'));
    const match = /disabled=\{!(canEdit[A-Za-z]+)\}/.exec(block.slice(start));
    return match?.[1] || '';
  };

  // 门店信息与往来/单据偏好 → settings.edit
  assert.equal(permissionOf('shopName'), 'canEditSettings', '店铺名称');
  assert.equal(permissionOf('shopPhone'), 'canEditSettings', '店铺电话');
  assert.equal(permissionOf('shopAddress'), 'canEditSettings', '店铺地址');
  assert.equal(permissionOf('defaultCustomerName'), 'canEditSettings', '默认零售客户');
  assert.equal(permissionOf('showUnpaidSalesOrders'), 'canEditSettings', '未结销售单展示');
  assert.equal(permissionOf('autoFillCustomerPrice'), 'canEditSettings', '客户报价自动带出');
  assert.equal(permissionOf('enableLineDiscount'), 'canEditSettings', '单行折扣');
  assert.equal(permissionOf('priceIncludesTax'), 'canEditSettings', '价格含税');
  assert.equal(permissionOf('roundingRule'), 'canEditSettings', '抹零规则');

  // 商品字段显示与商品类开关 → products.settings.edit
  assert.equal(permissionOf('defaultUnit'), 'canEditProductSettings', '默认主单位');
  assert.equal(permissionOf('barcodePrefix'), 'canEditProductSettings', '条码前缀');
  assert.equal(permissionOf('enableMultiUnit'), 'canEditProductSettings', '多单位');
  assert.equal(permissionOf('enableMultiSpec'), 'canEditProductSettings', '多规格');
  assert.equal(permissionOf('defaultLowStockAlert'), 'canEditProductSettings', '默认库存预警');

  // 系统级开关（settings.edit 或 products.settings.edit 任一）→ canEditAnySettings
  assert.equal(permissionOf('allowNegativeStock'), 'canEditAnySettings', '允许负库存');
  assert.equal(permissionOf('mergeSameProductOnScan'), 'canEditAnySettings', '扫码合并');
  assert.equal(permissionOf('autoCreateProduct'), 'canEditAnySettings', '自动建品');
  assert.equal(permissionOf('priceDecimals'), 'canEditAnySettings', '价格小数位');
  assert.equal(permissionOf('qtyDecimals'), 'canEditAnySettings', '数量小数位');

  // 价格提示列属商品字段显示
  assert.match(view, /disabled=\{!canEditProductSettings\}\s*\n\s*checked=\{\(form\.salesPriceHintFields/, '价格提示列按商品设置权限');

  // 保存按钮与后端字段分组一致
  assert.match(view, /const canEditAnySettings = canEditSettings \|\| canEditProductSettings;/, '任一权限才允许保存');
  assert.match(view, /\{canEditProductSettings && <button[\s\S]*?>保存商品设置<\/button>\}/, '商品设置保存只看商品权限');
  assert.doesNotMatch(line('shopName').concat(''), /disabled=\{!canEditAnySettings\}/, '门店信息不再用「任一权限」判定');
});

// ================================================================ 12. 业务日期

test('v2.1.93-b3 #12 新建进货单/销售单默认日期走 formatBusinessDate（UTC+8）', () => {
  const purchases = read('src/components/modules/PurchasesView.tsx');
  assert.match(purchases, /const \[orderDate, setOrderDate\] = useState\(\(\) => formatBusinessDate\(new Date\(\)\)\);/, '进货单默认日期');
  assert.match(purchases, /const today = formatBusinessDate\(new Date\(\)\);/, '进货日期筛选默认值');
  assert.doesNotMatch(purchases, /localDateInputValue/, '不再使用本地时区日期');

  const editor = read('src/components/modules/SalesOrderEditor.tsx');
  assert.match(editor, /editingOrder \? formatBusinessDate\(editingOrder\.orderDate\) : formatBusinessDate\(new Date\(\)\)/, '销售单默认日期');
  assert.doesNotMatch(editor, /localDateInputValue/, '不再使用本地时区日期');
});

// ================================================================ 13. 用户/角色加载

test('v2.1.93-b3 #13 用户与角色列表：加载失败报错并给重试按钮', () => {
  const view = read('src/components/modules/RolePermissionsManager.tsx');
  const loadAll = view.slice(view.indexOf('const loadAll = useCallback('), view.indexOf('useEffect(() => {\n    loadAll();'));
  assert.match(loadAll, /try \{/, 'loadAll 必须 try/catch');
  assert.match(loadAll, /if \(!uRes\.ok \|\| !rRes\.ok\) \{/, '两个响应都要判 res.ok');
  assert.match(loadAll, /throw new Error\(typeof body\?\.error === 'string'/, '把服务端错误抛出来');
  assert.match(loadAll, /if \(!Array\.isArray\(uData\.items\) \|\| !Array\.isArray\(rData\.items\)\) \{\s*\n\s*throw new Error\('返回数据格式异常/, '非数组不再静默吞掉');
  assert.match(loadAll, /setLoadError\(/, '记录错误');
  assert.match(view, /const \[loadError, setLoadError\] = useState\(''\);/, '错误状态');
  assert.match(view, /\{loadError && \(/, '错误提示块');
  assert.match(view, /加载用户与角色失败：\{loadError\}/, '错误文案');
  assert.match(view, /onClick=\{\(\) => loadAll\(\)\}/, '重试按钮');
});

// ================================================================ 14. 采购退货

test('v2.1.93-b3 #14 采购退货：清空退款账户、列表守卫、提交后只触发一次加载', () => {
  const view = read('src/components/modules/PurchaseReturnManager.tsx');
  const startCreate = view.slice(view.indexOf('async function startCreate()'), view.indexOf('const supplierRequestRef'));
  assert.match(startCreate, /setAccountId\(''\);/, '新建时清空上一单的退款账户');

  assert.match(view, /const listRequestRef = useRef<\{ controller: AbortController; sequence: number \} \| null>\(null\);/, '列表请求守卫');
  assert.match(view, /if \(sequence !== listSequenceRef\.current\) return;/, '丢弃过期响应');
  assert.match(view, /const res = await fetch\(`\/api\/purchases\/returns\?page=\$\{page\}&pageSize=\$\{pageSize\}&hideVoided=1`, \{ signal: controller\.signal \}\);/, '中止在途请求');
  assert.match(view, /if \(controller\.signal\.aborted \|\| sequence !== listSequenceRef\.current\) return;/, '中止/过期的错误不展示');

  assert.match(
    view,
    /\/\/ v2\.1\.93：第 1 页直接重拉；不在第 1 页时只切页，由 effect 触发一次加载[\s\S]{0,200}?if \(page === 1\) await loadList\(\);\s*\n\s*else setPage\(1\);/,
    '提交后不再同时 setPage(1) 与 loadList()',
  );
});

// ================================================================ 15. 对账

test('v2.1.93-b3 #15 对账：汇总与明细都有序号守卫，欠款合计遇脱敏行显示 ***', () => {
  const view = read('src/components/modules/ReconciliationView.tsx');
  assert.match(view, /const summaryRequestRef = useRef<\{ controller: AbortController; sequence: number \} \| null>\(null\);/, '汇总请求守卫');
  assert.match(view, /const detailRequestRef = useRef<\{ controller: AbortController; sequence: number \} \| null>\(null\);/, '明细请求守卫');
  assert.match(view, /if \(sequence !== summarySequenceRef\.current\) return;/, '汇总丢弃过期响应');
  assert.match(view, /if \(sequence !== detailSequenceRef\.current\) return;/, '明细丢弃过期响应');
  assert.match(view, /fetchJson<PartyDetail>\(`\/api\/finance\/reconciliation\?\$\{sp\}`, \{ signal: controller\.signal \}, '加载对账明细失败'\)/, '明细请求可中止');
  assert.match(
    view,
    /detail\.unpaidOrders\.some\(\(u\) => u\.unpaidAmount === undefined \|\| u\.unpaidAmount === null\)\s*\n\s*\? '\*\*\*'\s*\n\s*: fmtMoney\(sumMoney\(detail\.unpaidOrders\.map\(\(u\) => u\.unpaidAmount \?\? 0\)\)\)\}/,
    '欠款合计：有脱敏行时整格 ***，无脱敏时按整数分累加（sumMoney）',
  );
  assert.doesNotMatch(view, /\{fmtMoney\(detail\.unpaidOrders\.reduce\(\(s, u\) => s \+ Number\(u\.unpaidAmount \?\? 0\), 0\)\)\}/, '旧的 0 兜底合计已移除');
});

// ================================================================ 16. 库存

test('v2.1.93-b3 #16 库存：列表加载守卫，盘点页缺 products.view 时不发请求并给提示', () => {
  const view = read('src/components/modules/InventoryView.tsx');
  assert.match(view, /const canViewProducts = hasUserPermission\(currentUser, 'products\.view'\);/, '盘点先判 products.view');
  assert.match(view, /const listRequestRef = useRef<\{ controller: AbortController; sequence: number \} \| null>\(null\);/, '列表请求守卫');
  assert.match(view, /if \(tab === 'stocktake' && canStocktake\) \{\s*\n\s*if \(!canViewProducts\) return;/, '无权限直接不发 /api/products');
  assert.match(view, /const res = await fetchJson<\{ items\?: ProductItem\[\] \}>\(`\/api\/products\?\$\{params\.toString\(\)\}`, \{ signal: controller\.signal \}, '加载商品列表失败'\);/, '商品搜索可中止');
  assert.match(view, /if \(!isCurrent\(\)\) return;/g, '过期响应丢弃');
  assert.match(
    view,
    /tab === 'stocktake' && canStocktake && !canViewProducts \? \(\s*\n\s*<div[^>]*>\s*\n\s*盘点需要先能查看商品/,
    '无权限时给出明确提示而不是空下拉',
  );
});
