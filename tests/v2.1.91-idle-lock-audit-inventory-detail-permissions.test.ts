import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { hasAnyUserPermission, hasUserPermission } from '../src/lib/ui-permissions';

/**
 * v2.1.91 单测（第 73–77 项）：桌面锁屏状态刷新、操作日志重置与错误、盘点时间/条码列、
 * 销售单详情与商品详情的按钮权限
 *
 *  73. `DesktopIdleLockGate` 收到锁屏事件只把 locked 置 true，`status`（hasPin / hasHello / 存储修复）还是旧快照，
 *      PIN 解锁可能根本不出现。
 *  74. 操作日志「重置」只清草稿输入，列表仍按旧条件；`load()` 没有 catch，网络错误静默。
 *  75. 盘点详情时间用 UTC 切片（北京时间早上 8 点前显示成前一天）；低库存预警查不到条码列。
 *  76. 销售单详情「修改 / 作废 / 标记已开票」不分权限全员可见，接口失败也没有提示。
 *  77. 商品详情进货价/成本只看 `role === 'ADMIN'`，复制/编辑也不看权限。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');

function codeOnly(source: string): string {
  return source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .split('\n')
    .filter((line) => !line.trim().startsWith('//'))
    .join('\n');
}

// ================================================================ 73. 桌面锁屏

test('v2.1.91 桌面锁屏：状态变更后重新拉 getIdleLockStatus，并按最新 hasPin/hasHello 校正解锁方式', () => {
  const code = codeOnly(read('src/components/DesktopIdleLockGate.tsx'));
  assert.match(code, /const refreshStatus = \(\) => \{/, '抽出刷新函数');
  assert.match(code, /const unsubscribe = bridge\.onIdleLockState\(\(\{ locked: nextLocked \}\) => \{[\s\S]*?refreshStatus\(\);/, '锁屏事件后刷新完整状态');
  assert.match(code, /if \(previous === 'pin' && !nextStatus\.hasPin\) return nextStatus\.hasHello \? 'hello' : 'password';/, 'PIN 被移除时回落');
  assert.match(code, /if \(previous === 'hello' && !nextStatus\.hasHello\) return nextStatus\.hasPin \? 'pin' : 'password';/, 'Hello 被移除时回落');
  assert.match(code, /setStatus\(nextStatus\);\s*\n\s*setSupported\(nextStatus\.supported\);\s*\n\s*setLocked\(nextStatus\.locked\);/, '状态字段整体更新');
});

// ================================================================ 74. 操作日志

test('v2.1.91 操作日志：「重置」同步已提交筛选与页码，加载失败给出错误', () => {
  const code = codeOnly(read('src/components/modules/AuditLogsView.tsx'));
  const reset = code.slice(code.indexOf('function resetFilters()'), code.indexOf('function submitFilters()'));
  assert.match(reset, /setSubmittedFilters\(\{ category: '', userId: '', startDate: '', endDate: '', q: '' \}\);/, '重置已提交筛选');
  assert.match(reset, /setPage\(1\);/, '回第 1 页');
  const load = code.slice(code.indexOf('const load = useCallback'), code.indexOf('useEffect(() => {\n    load();'));
  assert.match(load, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, '容忍非 JSON 响应');
  assert.match(load, /if \(!res\.ok\) \{\s*\n\s*setError\(d\.error \|\| '无权查看操作日志'\);/, 'res.ok 校验');
  // v2.1.95：catch 里先丢过期响应（`if (seq !== loadSeq.current) return;`），再给错误提示
  assert.match(load, /\} catch \{[\s\S]*?if \(seq !== loadSeq\.current\) return;[\s\S]*?setError\('加载操作日志失败，请稍后重试'\);/, '网络异常也有提示');
});

// ================================================================ 75. 盘点时间与预警条码

test('v2.1.91 盘点详情：时间走东八区格式化，低库存预警带上条码列', () => {
  const view = codeOnly(read('src/components/modules/InventoryView.tsx'));
  assert.match(view, /\{formatShanghaiDateTime\(stocktakeDetail\.orderDate\)\}/, '盘点时间按东八区');
  assert.doesNotMatch(view, /stocktakeDetail\.orderDate\.slice\(0, 16\)/, '不再用 UTC 切片');
  assert.match(view, /<th className="py-2 px-2">条码 \/ 货号<\/th>/, '表头对齐条码/货号');
  assert.match(view, /String\(r\.barcode \|\| r\.sku_code \|\| '-'\)/, '优先显示条码');

  const route = codeOnly(read('src/app/api/inventory/route.ts'));
  const alerts = route.slice(route.indexOf("if (tab === 'alerts')"), route.indexOf("if (tab === 'stocktakes')"));
  assert.match(alerts, /SELECT id, name, barcode, sku_code, spec, primary_unit/, '低库存查询带上 barcode');
});

// ================================================================ 76. 销售单详情权限

test('v2.1.91 前端权限判定：与后端 hasPermission 同口径（ADMIN 全通、超管不算、员工看白名单）', () => {
  assert.equal(hasUserPermission({ role: 'ADMIN' }, 'sales.void'), true);
  assert.equal(hasUserPermission({ role: 'STAFF', permissions: { 'sales.void': true } }, 'sales.void'), true);
  assert.equal(hasUserPermission({ role: 'STAFF', permissions: { 'sales.view': true } }, 'sales.void'), false);
  assert.equal(hasUserPermission({ role: 'STAFF', permissions: null }, 'sales.void'), false);
  assert.equal(hasUserPermission({ role: 'ADMIN', isSuperAdmin: true }, 'sales.void'), false, '超管不拿业务权限');
  assert.equal(hasUserPermission(null, 'sales.void'), false);
  assert.equal(hasAnyUserPermission({ role: 'STAFF', permissions: { 'products.edit': true } }, ['products.create', 'products.edit']), true);
  assert.equal(hasAnyUserPermission({ role: 'STAFF', permissions: {} }, ['products.create', 'products.edit']), false);
});

test('v2.1.91 销售单详情：「修改 / 作废 / 标记已开票」按 sales.edit / sales.void 显示，接口失败有提示', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderDetailView.tsx'));
  assert.match(code, /currentUser: CurrentUser;/, '接收当前用户');
  assert.match(code, /const canEditOrder = hasUserPermission\(currentUser, 'sales\.edit'\);/, '修改按 sales.edit');
  assert.match(code, /const canVoidOrder = hasUserPermission\(currentUser, 'sales\.void'\);/, '作废按 sales.void');
  assert.match(code, /\{!isVoided && canEditOrder && \(/, '修改按钮受限');
  assert.match(code, /\{!isVoided && canVoidOrder && \(/, '作废按钮受限');
  assert.match(code, /const canInvoiceOrder = hasUserPermission\(currentUser, 'sales\.invoice'\);/, '开票按 sales.invoice');
  assert.match(code, /\{!isVoided && order\.orderType !== 'QUOTE' && canInvoiceOrder && \(/, '开票标记受限且排除报价单');

  const toggle = code.slice(code.indexOf('async function toggleInvoice()'), code.indexOf('async function handleVoid()'));
  assert.match(toggle, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, '开票容忍非 JSON');
  assert.match(toggle, /if \(!res\.ok\) \{\s*\n\s*await appAlert\(d\.error \|\| '修改开票状态失败'\);/, '开票失败提示');
  const voidFn = code.slice(code.indexOf('async function handleVoid()'), code.indexOf('function renderCellValue'));
  assert.match(voidFn, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);/, '作废容忍非 JSON');
  assert.match(voidFn, /if \(!res\.ok\) \{\s*\n\s*await appAlert\(d\.error \|\| '作废失败'\);/, '作废失败提示');

  assert.match(code, /单据日期：<span className="font-mono">\{formatBusinessDate\(order\.orderDate\)\}<\/span>/, '单据日期走业务日期');
  assert.match(codeOnly(read('src/components/ErpWorkspace.tsx')), /<SalesOrderDetailView\s*\n\s*key=\{tab\.key\}\s*\n\s*order=\{tab\.editingOrder\}\s*\n\s*settings=\{settings\}\s*\n\s*currentUser=\{currentUser\}/, '工作区把当前用户传下去');
});

// ================================================================ 77. 商品详情权限

test('v2.1.91 商品详情：进货价/成本/复制/编辑按敏感权限与商品权限控制', () => {
  const code = codeOnly(read('src/components/modules/ProductDetailView.tsx'));
  assert.match(code, /currentUser: CurrentUser;/, '接收当前用户');
  assert.match(code, /const canSeePurchase = hasUserPermission\(currentUser, 'sensitive\.purchasePrice'\);/, '进货价按敏感权限');
  assert.match(code, /const canSeeCost = hasUserPermission\(currentUser, 'sensitive\.costPrice'\);/, '成本按敏感权限');
  assert.match(code, /const canCopyProduct = hasUserPermission\(currentUser, 'products\.create'\);/, '复制按 products.create');
  assert.match(code, /const canEditProduct = hasUserPermission\(currentUser, 'products\.edit'\);/, '编辑按 products.edit');
  assert.doesNotMatch(code, /role === 'ADMIN'/, '不再写死管理员');
  assert.match(code, /canSeeCost && <th className=\{th\}>初始成本价<\/th>/, '初始成本列按敏感权限');
  assert.match(code, /\{canCopyProduct && <button type="button" onClick=\{\(\) => onCopy\(p\)\}/, '复制按钮受限');
  assert.match(code, /\{canEditProduct && <button type="button" onClick=\{\(\) => onEdit\(p\)\}/, '编辑按钮受限');
  assert.match(codeOnly(read('src/components/ErpWorkspace.tsx')), /<ProductDetailView\s*\n\s*productId=\{productId\}\s*\n\s*currentUser=\{currentUser\}/, '工作区把当前用户传下去');
});
