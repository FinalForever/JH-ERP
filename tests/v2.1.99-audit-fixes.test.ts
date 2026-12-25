import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import { calculateWeightedVariantCost, calculateWeightedVariantCost4 } from '../src/lib/product-cost';
import { normalizeSmtpHost } from '../src/lib/notification-mail';
import { parseNotificationConfigPatch } from '../src/lib/notifications';

/**
 * v2.1.99 回归单测：12 项全仓审查清单里的桌面端 / 后端 / Web 前端部分
 * （第 11、12 项的移动端部分见 mobile/tests/v2.1.99-mobile-native-locks.test.mjs）
 *
 *  1. desktop：`save-server-url` 只接受本机 setup.html 主框架（assertSetupPage）。
 *  2. 多规格父商品加权成本只对正库存规格加权（4 处）。
 *  3. SMTP 主机：方括号只用于 IPv6 字面量，非 IP 域名禁冒号。
 *  4. CustomersView：stmtAbortRef + closeStatement + 卸载作废。
 *  5. PaperPrinterSettings：saveBusyRef / nativeTestBusyRef / printOptionsSeqRef。
 *  6. FinanceOrderManager：closeUnpaidPicker + 卸载作废 4 个 AbortController。
 *  7. QuickPriceModal：关闭与卸载作废在途查价。
 *  8. SuperAdminWorkspace：closeTenantUsersModal + 卸载中止。
 *  9. ReconciliationView：返回汇总 / 切 kind 时作废明细请求。
 * 10. SalesOrderListView：导出记录判 res.ok 并给出失败原因。
 */

const read = (relativePath: string) => fs.readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source: string, start: string, end?: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const count = (source: string, pattern: RegExp) => (source.match(pattern) || []).length;

// ================================================================ 1. 桌面端 setup 页限定

test('v2.1.99 #1 save-server-url 只接受本机 setup.html 主框架', () => {
  const code = codeOnly(read('desktop/main.js'));
  const assertSetupPage = sliceBetween(code, 'function assertSetupPage(event) {', 'function assertClientUnlocked()');
  assert.match(assertSetupPage, /event\.senderFrame !== event\.sender\?\.mainFrame/, '必须限定主框架');
  assert.match(assertSetupPage, /isSetupFileUrl\(event\.senderFrame\.url, setupFilePath\)/, '必须是本机 setup.html');
  const handler = sliceBetween(code, "ipcMain.handle('save-server-url'", "ipcMain.handle('desktop-idle-lock-status'");
  assert.match(handler, /assertSetupPage\(event\);/, 'save-server-url 必须改用 assertSetupPage');
  assert.doesNotMatch(handler, /assertTrusted\(event\);/, '不能再只做 assertTrusted（服务器页面也算可信）');
  // setup.html 仍是唯一的 saveServerUrl 调用方，菜单里的「切换服务器地址」走的是这个本地页
  assert.match(codeOnly(read('desktop/setup.html')), /window\.erpDesktop\.saveServerUrl\(input\.value\)/);
  assert.match(code, /click: \(\) => \{ if \(!isIdleLocked\) loadSetupPage\(\); \}/, '切换服务器地址必须打开本地 setup 页');
});

// ================================================================ 2. 只对正库存规格加权

test('v2.1.99 #2 加权成本忽略负库存/零库存规格，全部无正库存时回退到调用方给定值', () => {
  const variants = [
    { stockQty: 10, initialCost: 5 },
    { stockQty: -30, initialCost: 100 }, // 负库存：旧算法把分母拉成负数、成本算成负数
    { stockQty: 0, initialCost: 999 },
  ];
  assert.equal(calculateWeightedVariantCost(variants), 5, '2 位小数版本只看正库存规格');
  assert.equal(calculateWeightedVariantCost4(variants), 5, '4 位小数版本同口径');
  // 全部无正库存 → 回退
  const noStock = [{ stockQty: -3, initialCost: 8 }, { stockQty: 0, initialCost: 12 }];
  assert.equal(calculateWeightedVariantCost(noStock, 7.25), 7.25);
  assert.equal(calculateWeightedVariantCost4(noStock, 1.23456), 1.2346, '4 位小数回退也要保留 4 位');
  // 4 位小数精度与 Decimal 输入
  const decimals = calculateWeightedVariantCost4([
    { stockQty: '3' as unknown as number, initialCost: { toString: () => '10.0005' }, purchasePrice: 0 },
    { stockQty: 7, initialCost: 3.33333, purchasePrice: 0 },
  ]);
  assert.equal(decimals, 5.3335, 'Decimal / 字符串输入与 4 位小数舍入');
});

test('v2.1.99 #2 进货开单与改单/作废 4 处父商品成本都改走 calculateWeightedVariantCost(4)', () => {
  const create = codeOnly(read('src/app/api/purchases/route.ts'));
  assert.match(create, /import \{ calculateWeightedVariantCost4 \} from '@\/lib\/product-cost';/);
  assert.match(
    create,
    /costPrice: calculateWeightedVariantCost4\(aggregate, unitBasePrice\)/,
    '进货开单：父商品成本只对正库存规格加权，零正库存回退本次折算单价',
  );
  assert.doesNotMatch(create, /round2\(totalValue \/ totalStock\)/, '旧的 totalValue/totalStock 口径必须去掉');

  const edit = codeOnly(read('src/app/api/purchases/[id]/route.ts'));
  assert.match(edit, /import \{ calculateWeightedVariantCost4 \} from '@\/lib\/product-cost';/);
  assert.equal(count(edit, /costPrice: calculateWeightedVariantCost4\(/g), 3, '改单回滚、改单入库、作废回滚 3 处');
  assert.match(edit, /calculateWeightedVariantCost4\(variants, posting\.weightedCost\)/, '改单入库：零正库存回退 posting.weightedCost');
  assert.equal(count(edit, /calculateWeightedVariantCost4\(variants, 0\)/g), 2, '两处回滚零正库存回退 0');
  assert.doesNotMatch(edit, /round4\(totalValue \/ totalStock\)/, '旧的 totalValue/totalStock 口径必须去掉');
});

// ================================================================ 3. SMTP 主机

test('v2.1.99 #3 方括号只用于 IPv6 字面量，非 IP 域名禁冒号', () => {
  assert.equal(normalizeSmtpHost('[2001:4860:4860::8888]'), '2001:4860:4860::8888', '公网 IPv6 剥括号后可用');
  assert.throws(() => normalizeSmtpHost('[smtp.example.com]'), /方括号仅用于 IPv6/);
  assert.throws(() => normalizeSmtpHost('[1.2.3.4]'), /方括号仅用于 IPv6/);
  assert.equal(normalizeSmtpHost('smtp.example.com'), 'smtp.example.com', '普通域名不受影响');
  assert.equal(normalizeSmtpHost('1.2.3.4'), '1.2.3.4', '裸 IPv4 不受影响');

  const current = {
    notificationEmailEnabled: false,
    notificationSmtpHost: null,
    notificationSmtpPort: 587,
    notificationSmtpSecure: false,
    notificationSmtpUsername: null,
    notificationSmtpPassword: null,
    notificationEmailFrom: null,
    notificationEmailTo: null,
    notificationTelegramEnabled: false,
    notificationTelegramToken: null,
    notificationTelegramChatId: null,
    notificationWebhookEnabled: false,
    notificationWebhookUrl: null,
    notificationEvents: null,
  } as never;
  const hostOf = (value: string) =>
    parseNotificationConfigPatch(current, { smtpHost: value, emailEnabled: false });

  const ipv6 = hostOf('[2001:4860:4860::8888]');
  assert.equal(ipv6.ok, true, '带方括号的 IPv6 必须能存（旧代码 `[\\s/:?#@]` 在 isIP 之前就把冒号全拒了）');
  if (ipv6.ok) assert.equal(ipv6.data.notificationSmtpHost, '[2001:4860:4860::8888]', '保留用户输入写法');
  assert.equal(hostOf('2001:4860:4860::8888').ok, true, '不带方括号的 IPv6 同样按 IP 接受');
  assert.equal(hostOf('[smtp.example.com]').ok, false, '方括号包域名拒绝');
  assert.equal(hostOf('[1.2.3.4]').ok, false, '方括号包 IPv4 拒绝');
  assert.equal(hostOf('smtp.example.com:587').ok, false, '非 IP 域名不允许带端口（冒号）');
  assert.equal(hostOf('smtp.example.com').ok, true);
  assert.equal(hostOf('bad host.com').ok, false);
});

// ================================================================ 4. 客户对账单

test('v2.1.99 #4 CustomersView 对账单补 stmtAbortRef / closeStatement，关闭与卸载都作废', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(code, /const stmtSeq = useRef\(0\);/, '缺 stmtSeq');
  assert.match(code, /const stmtAbortRef = useRef<AbortController \| null>\(null\);/, '缺 stmtAbortRef');
  const load = sliceBetween(code, 'async function loadStatement(', 'function closeStatement(');
  assert.match(load, /const seq = \+\+stmtSeq\.current;/, 'loadStatement 缺序号自增');
  assert.match(load, /stmtAbortRef\.current = controller;/, 'loadStatement 缺保存 controller');
  assert.match(load, /signal: controller\.signal/, '请求必须带 signal');
  assert.match(load, /if \(seq !== stmtSeq\.current\) return;/, '写回前必须比对序号');
  const close = sliceBetween(code, 'function closeStatement()', 'async function handleImportCustomers(');
  assert.match(close, /stmtSeq\.current \+= 1;/, 'closeStatement 必须作废序号');
  assert.match(close, /stmtAbortRef\.current\?\.abort\(\);/, 'closeStatement 必须 abort');
  assert.match(close, /setStatementCustomer\(null\);/, 'closeStatement 清客户');
  assert.match(close, /setStmtData\(null\);/, 'closeStatement 清数据');
  // 卸载清理
  assert.match(
    code,
    /useEffect\(\(\) => \(\) => \{[\s\S]*?stmtSeq\.current \+= 1;[\s\S]*?stmtAbortRef\.current\?\.abort\(\);[\s\S]*?\}, \[\]\);/,
    '卸载时必须作废对账单请求',
  );
  // 关闭按钮走 closeStatement
  assert.match(code, /onClick=\{closeStatement\}/, '右上角 × 要走 closeStatement');
});

// ================================================================ 5. 打印设置

test('v2.1.99 #5 PaperPrinterSettings 补同步闩与打印模式保存序号', () => {
  const code = codeOnly(read('src/components/print/PaperPrinterSettings.tsx'));
  assert.match(code, /import \{[^}]*useRef[^}]*\} from 'react';/, '缺 useRef');
  assert.match(code, /const saveBusyRef = useRef\(false\);/, '缺 saveBusyRef');
  assert.match(code, /const nativeTestBusyRef = useRef\(false\);/, '缺 nativeTestBusyRef');
  assert.match(code, /const printOptionsSeqRef = useRef\(0\);/, '缺 printOptionsSeqRef');

  const save = sliceBetween(code, 'async function save() {', 'return (');
  assert.match(save, /if \(saveBusyRef\.current\) return;\s*saveBusyRef\.current = true;/, 'save 缺同步闩');
  assert.match(save, /finally \{\s*saveBusyRef\.current = false;/, 'save 缺 finally 复位');

  const native = sliceBetween(code, 'async function testNativePrint()', 'function updateMapping(');
  assert.match(native, /if \(nativeTestBusyRef\.current\) return;\s*nativeTestBusyRef\.current = true;/, '原生测试打印缺同步闩');
  assert.match(native, /finally \{\s*nativeTestBusyRef\.current = false;/, '原生测试打印缺 finally 复位');

  const options = sliceBetween(code, 'async function savePrintOptions(', 'async function testNativePrint()');
  assert.match(options, /const seq = \+\+printOptionsSeqRef\.current;/, '缺序号');
  assert.match(options, /const previous = printOptions;/, '必须记住保存前的选项');
  assert.equal(count(options, /if \(seq !== printOptionsSeqRef\.current\) return;/g), 2, '成功与失败两条路径都要丢过期响应');
  assert.match(options, /setPrintOptions\(previous\);/, '失败且仍是最新序号时回滚');
});

// ================================================================ 6. 待核销单据弹窗

test('v2.1.99 #6 FinanceOrderManager 补 closeUnpaidPicker，卸载作废全部 4 个在途请求', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  const close = sliceBetween(code, 'function closeUnpaidPicker()', 'function syncPayAmountFromAllocs(');
  assert.match(close, /unpaidSeq\.current \+= 1;/, 'closeUnpaidPicker 必须作废序号');
  assert.match(close, /unpaidAbortRef\.current\?\.abort\(\);/, 'closeUnpaidPicker 必须 abort');
  assert.match(close, /setPickerLoading\(false\);/, 'closeUnpaidPicker 必须复位加载态');
  assert.match(close, /setPickerOpen\(false\);/, 'closeUnpaidPicker 必须关弹窗');

  const cleanup = sliceBetween(code, 'useEffect(() => () => {', 'useEffect(() => {');
  for (const ref of ['detailAbortRef', 'listAbortRef', 'unpaidAbortRef', 'partiesAbortRef']) {
    assert.match(cleanup, new RegExp(`${ref}\\.current\\?\\.abort\\(\\);`), `卸载缺 ${ref} 中止`);
  }
  for (const seq of ['detailSeq', 'listSeq', 'unpaidSeq', 'partiesSeq']) {
    assert.match(cleanup, new RegExp(`${seq}\\.current \\+= 1;`), `卸载缺 ${seq} 作废`);
  }
  // 两个关闭入口（右上角 × / 取消）与确认选择都不再直接 setPickerOpen(false)
  assert.equal(count(code, /setPickerOpen\(false\)/g), 1, '只剩 closeUnpaidPicker 里那一次 setPickerOpen(false)');
  assert.equal(count(code, /onClick=\{closeUnpaidPicker\}/g), 2, '× 与取消都走 closeUnpaidPicker');
  const confirm = sliceBetween(code, 'function confirmPickerSelection() {', 'function handleQuickDiscount(');
  assert.match(confirm, /closeUnpaidPicker\(\);/, '确认选择后也要作废在途列表请求');
});

// ================================================================ 7. 快速查价

test('v2.1.99 #7 QuickPriceModal 关闭与卸载时作废在途查价', () => {
  const code = codeOnly(read('src/components/QuickPriceModal.tsx'));
  // v2.2.00：关闭复位与卸载 cleanup 拆为两个独立 effect，卸载 effect 以 `[]` 始终注册 cleanup
  const closeEffect = sliceBetween(code, 'useEffect(() => {\n    if (open) return;', 'useEffect(() => () => {');
  assert.match(closeEffect, /searchSeq\.current \+= 1;/, '缺序号作废');
  assert.match(closeEffect, /searchAbortRef\.current\?\.abort\(\);/, '缺 abort');
  assert.match(closeEffect, /setLoading\(false\);/, '关闭时必须复位 loading');
  const cleanup = sliceBetween(code, 'useEffect(() => () => {', 'async function submitQuickPriceSearch()');
  assert.match(cleanup, /\}, \[\]\);/ , '卸载 cleanup 必须用空依赖数组始终注册');
  assert.match(cleanup, /searchSeq\.current \+= 1;/, 'cleanup 缺序号作废');
  assert.match(cleanup, /searchAbortRef\.current\?\.abort\(\);/, 'cleanup 缺 abort');
  assert.match(cleanup, /searchAbortRef\.current = null;/, 'cleanup 缺置空句柄');
  assert.match(cleanup, /setLoading\(false\);/, 'cleanup 缺 loading 复位');
});

// ================================================================ 8. 主账号用户弹窗

test('v2.1.99 #8 SuperAdminWorkspace 补 closeTenantUsersModal 与卸载中止', () => {
  const code = codeOnly(read('src/components/SuperAdminWorkspace.tsx'));
  const close = sliceBetween(code, 'function closeTenantUsersModal()', 'async function handleForceResetPassword(');
  assert.match(close, /tenantUsersSeq\.current \+= 1;/, '缺序号作废');
  assert.match(close, /tenantUsersAbortRef\.current\?\.abort\(\);/, '缺 abort');
  assert.match(close, /setLoadingUsers\(false\);/, '缺 loadingUsers 复位');
  assert.match(close, /setInspectTenant\(null\);/, '缺关闭弹窗');
  assert.match(close, /setResetTarget\(null\);/, '缺复位重置目标');
  assert.match(
    code,
    /useEffect\(\(\) => \(\) => \{[\s\S]*?tenantUsersSeq\.current \+= 1;[\s\S]*?tenantUsersAbortRef\.current\?\.abort\(\);[\s\S]*?\}, \[\]\);/,
    '卸载时必须中止在途请求',
  );
  assert.match(code, /onClick=\{closeTenantUsersModal\}/, '右上角 × 要走 closeTenantUsersModal');
});

// ================================================================ 9. 对账明细

test('v2.1.99 #9 ReconciliationView 返回汇总 / 切 kind 时作废明细请求', () => {
  const code = codeOnly(read('src/components/modules/ReconciliationView.tsx'));
  const kindEffect = sliceBetween(code, 'useEffect(() => {', '}, [kind]);');
  assert.match(kindEffect, /detailSequenceRef\.current \+= 1;/, '切 kind 必须作废明细序号');
  assert.match(kindEffect, /detailRequestRef\.current\?\.controller\.abort\(\);/, '切 kind 必须 abort 明细请求');
  assert.match(kindEffect, /setDetailLoading\(false\);/, '切 kind 必须复位 loading');

  const partyEffect = sliceBetween(code, '}, [kind]);', '}, [selectedPartyId, loadSummary]);');
  // v2.2.00：修正 v2.1.99 写反的分支——选中往来方时直接返回，仅未选往来方时清明细并重新加载汇总
  assert.match(partyEffect, /useEffect\(\(\) => \{\s*if \(selectedPartyId\) return;/, '汇总分支必须仅在未选往来方时执行');
  assert.doesNotMatch(partyEffect, /if \(selectedPartyId\) \{[\s\S]*?loadSummary\(\);/, '选中往来方时不能反过来去加载汇总');
  assert.match(partyEffect, /void loadSummary\(\);/, '返回汇总必须重新加载汇总');
  const summaryEffect = partyEffect;
  assert.match(summaryEffect, /detailSequenceRef\.current \+= 1;/, '返回汇总必须作废明细序号');
  assert.match(summaryEffect, /detailRequestRef\.current\?\.controller\.abort\(\);/, '返回汇总必须 abort');
  assert.match(summaryEffect, /setDetail\(null\);/, '返回汇总必须清明细');
  assert.match(summaryEffect, /setDetailLoading\(false\);/, '返回汇总必须复位 loading');

  const loadDetail = sliceBetween(code, 'const loadDetail = useCallback(', 'useEffect(() => {\n    if (selectedPartyId && canViewPartyArchive)');
  const emptyPid = sliceBetween(loadDetail, 'if (!pid) {', 'return;\n      }');
  assert.match(emptyPid, /detailSequenceRef\.current \+= 1;/, '空 pid 也要作废序号');
  assert.match(emptyPid, /setDetailLoading\(false\);/, '空 pid 也要复位 loading');
});

// ================================================================ 10. 导出记录

test('v2.1.99 #10 SalesOrderListView 导出记录判 res.ok 并明示失败原因', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderListView.tsx'));
  assert.match(code, /const exportHistorySeq = useRef\(0\);/, '缺请求序号');
  assert.match(code, /const \[exportHistoryError, setExportHistoryError\] = useState\(''\);/, '缺错误态');
  const fn = sliceBetween(code, 'async function openExportHistory()', 'async function handleImportSales(');
  assert.match(fn, /const seq = \+\+exportHistorySeq\.current;/, '缺序号自增');
  assert.match(fn, /res\.json\(\)\.catch\(/, 'res.json 必须有 catch 兜底（HTML 错误页会抛）');
  assert.match(fn, /if \(!res\.ok\) \{/, '必须判 res.ok');
  assert.match(fn, /setExportHistoryError\(/, '失败要写错误态');
  assert.match(fn, /appAlert\(/, '失败要提示');
  assert.match(fn, /if \(seq !== exportHistorySeq\.current\) return;/, '过期响应不能写回');
  // 弹窗渲染错误态，不再把 403/500 显示成「暂无导出记录」
  const modal = sliceBetween(code, "{showExportHistory && (", "{showImport && (");
  assert.match(modal, /exportHistoryError \?/, '弹窗必须渲染错误态');
  assert.match(modal, /exportHistoryLoading \?/, '弹窗必须渲染加载态');
});
