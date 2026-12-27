// v2.2.08 回归：本批 16 项里的 Web / 服务端部分（第 1、10、11、12、13、14、15、16 项）
//
// 1.  三个常驻挂载编辑器（SalesOrderEditor / PurchasesView / FinanceOrderManager）的全局 Alt+S / Alt+D
//     快捷键入口加 `containerRef.current.closest('[hidden]')` 守卫，后台标签页不再被并发提交。
// 10. `PrintOrderModal` 切单时重置 tip/copies；`SalesOrderEditor` 仅在 printOrder 存在时按 id 为 key 挂载。
// 11. `SalesOrderListView` 工具栏「新增」按当前单据类型校验创建权限。
// 12. `requireAdmin()` 拒绝平台超级管理员（一次性收口 requireAdmin / requireElevatedAdmin / requireSystemInitAccess）。
// 13. `order-search-cache.ts` 定期全量校正触发逻辑移到 dirty.ack 之后。
// 14. 缺失 `Cache-Control: no-store` 的公共辅助与 5 个路由统一改用 `noStoreJson(...)`。
// 15. `PurchasesView` 的「供应商管理」子标签与「管理供应商」按钮按 `canViewSuppliers` 门控，switchSubTab 同步拦截。
// 16. `SalesOrderEditor` 载入挂单前把不在首屏列表中的挂单客户补录进 customers。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');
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

// ================================================================ 1. 后台标签页快捷键守卫

test('v2.2.08 #1 三个编辑器根容器挂 containerRef，keydown 入口拦截 hidden 后台标签页', () => {
  const files = [
    ['../src/components/modules/SalesOrderEditor.tsx', 'if (!containerRef.current || containerRef.current.closest(\'[hidden]\')) return;\n      if (e.altKey && (e.key === \'s\' || e.key === \'S\')) {'],
    ['../src/components/modules/PurchasesView.tsx', 'if (!containerRef.current || containerRef.current.closest(\'[hidden]\')) return;\n      if (e.altKey && e.key.toLowerCase() === \'s\') {'],
    ['../src/components/modules/FinanceOrderManager.tsx', 'if (!containerRef.current || containerRef.current.closest(\'[hidden]\')) return;\n      if (e.altKey && (e.key === \'s\' || e.key === \'S\')) {'],
  ] as const;
  for (const [file, entry] of files) {
    const raw = read(file);
    assert.match(raw, /const containerRef = useRef<HTMLDivElement>\(null\);/, `${file} 要声明 containerRef`);
    assert.ok(raw.includes('ref={containerRef}'), `${file} 根容器要挂 ref={containerRef}`);
    assert.ok(raw.includes(entry), `${file} 的快捷键回调入口要先检查 hidden 祖先`);
    assert.match(raw, /containerRef\.current\.closest\('\[hidden\]'\)/, `${file} 按 hidden 祖先拦截后台标签页`);
    assert.match(raw, /PersistentTabPanes/, `${file} 守卫原因写清楚`);
  }
  const panes = codeOnly(read('../src/components/PersistentTabPanes.tsx'));
  assert.match(panes, /hidden=\{!active\}/, 'PersistentTabPanes 用 hidden={!active} 隐藏后台标签页');
});

// ================================================================ 10. PrintOrderModal 切单重置 + 条件挂载

test('v2.2.08 #10 PrintOrderModal 切单重置 tip 与 copies，SalesOrderEditor 条件挂载并带 key', () => {
  const modal = codeOnly(read('../src/components/PrintOrderModal.tsx'));
  const effectStart = modal.indexOf("    setTip('');\n    setCopies(1);\n    if (!orderId) {");
  assert.ok(effectStart >= 0, 'PrintOrderModal 的加载模板 effect 开头要重置状态');
  const effect = modal.slice(effectStart, modal.indexOf('if (!orderId) {', effectStart));
  const resetTip = effect.indexOf("setTip('');");
  const resetCopies = effect.indexOf('setCopies(1);');
  assert.ok(resetTip >= 0 && resetCopies > resetTip, 'effect 开头依次重置 tip 与 copies');

  const editor = codeOnly(read('../src/components/modules/SalesOrderEditor.tsx'));
  assert.match(editor, /\{printOrder && \(\s*<PrintOrderModal\s+key=\{printOrder\.id\}/, '去掉常驻挂载，按 printOrder.id 重新挂载');
  assert.doesNotMatch(editor, /\n\s*<PrintOrderModal\s*\n\s*order=\{printOrder\}/, '旧的无条件挂载要改掉');
});

// ================================================================ 11. 销售单列表新增按钮权限门控

test('v2.2.08 #11 SalesOrderListView 按当前单据类型计算 canCreateCurrentType 并门控新增按钮', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));
  const isGate = sliceBetween(code, 'const canCreateCurrentType =', 'const canEditSales');
  assert.match(isGate, /hasUserPermission\(currentUser, 'sales\.create'\)/, '基础要有 sales.create');
  assert.match(isGate, /fixedOrderType === 'RETURN'/, '退货单分支');
  assert.match(isGate, /hasUserPermission\(currentUser, 'sales\.return\.create'\)/, '退货单要 sales.return.create');
  assert.match(isGate, /fixedOrderType === 'QUOTE'/, '报价单分支');
  assert.match(isGate, /hasUserPermission\(currentUser, 'sales\.quote\.create'\)/, '报价单要 sales.quote.create');
  assert.match(
    code,
    /\{canCreateCurrentType && \(\s*<button type="button" onClick=\{\(\) => onNewOrder\(fixedOrderType\)\}/,
    '工具栏「新增」按钮要用 canCreateCurrentType 门控',
  );
});

// ================================================================ 12. requireAdmin 拒绝平台超级管理员

test('v2.2.08 #12 requireAdmin 在角色判断前拒绝平台超级管理员（403 + no-store）', () => {
  const code = codeOnly(read('../src/lib/auth.ts'));
  const fn = sliceBetween(code, 'export async function requireAdmin()', 'export async function checkLoginLockout');
  const superGuard = fn.indexOf("if (auth.user.isSuperAdmin) return { user: null, error: noStoreJson({ error: '平台超级管理员不能执行业务账套管理员操作' }, { status: 403 }) };");
  const roleCheck = fn.indexOf('if (auth.user.role !== UserRole.ADMIN)');
  assert.ok(superGuard >= 0, 'requireAdmin 要显式拦住超级管理员');
  assert.ok(roleCheck > superGuard, '超管判断要在角色判断之前');
  // requireElevatedAdmin 调用 requireAdmin，因此自动继承同一闸门
  const elevated = sliceBetween(code, 'export async function requireElevatedAdmin()', 'export async function requireSystemInitAccess()');
  assert.match(elevated, /const auth = await requireAdmin\(\);/, 'requireElevatedAdmin 走 requireAdmin');
});

// ================================================================ 13. order-search-cache ack 顺序

test('v2.2.08 #13 定期全量校正触发移到 dirty.ack(dirty) 之后', () => {
  const code = codeOnly(read('../src/lib/order-search-cache.ts'));
  const refresh = sliceBetween(code, 'private async refresh', 'private scheduleBackgroundReload');
  const ackAt = refresh.indexOf('this.options.dirty?.ack(dirty);');
  const periodicAt = refresh.indexOf('if (!needFull && this.lastFullReloadAt > 0 && now - this.lastFullReloadAt >= (this.options.fullReloadMs ?? FULL_RELOAD_MS))');
  assert.ok(ackAt >= 0, 'refresh 里要有 dirty.ack(dirty)');
  assert.ok(periodicAt > ackAt, '定期校正触发必须在 ack 之后（先登记快照，再排后台全量重载）');
  assert.ok(periodicAt >= 0, '定期校正逻辑仍保留');
  assert.match(
    refresh.slice(periodicAt, periodicAt + 500),
    /this\.lastFullReloadAt = now;\s*this\.scheduleBackgroundReload\(\);/,
    '定期校正仍调用 scheduleBackgroundReload',
  );
  // 不能再在 needFull 分支之前提前触发一次
  const beforeNeedFull = refresh.slice(0, refresh.indexOf('if (needFull) {'));
  assert.equal(count(beforeNeedFull, /scheduleBackgroundReload\(\)/g), 0, '旧位置（needFull 之前）不能再触发');
});

// ================================================================ 14. no-store 统一构造器

test('v2.2.08 #14 auth.ts 与 request-json.ts 的剩余裸 NextResponse.json 改走 noStoreJson', () => {
  const auth = codeOnly(read('../src/lib/auth.ts'));
  assert.match(auth, /import \{ noStoreJson \} from '\.\/api-cache';/, 'auth.ts 引入 noStoreJson');
  assert.doesNotMatch(auth, /NextResponse\.json\(/, 'auth.ts 不再有裸 NextResponse.json');
  assert.ok(count(auth, /noStoreJson\(/g) >= 6, 'requireAuth/requireAdmin/requireSuperAdmin/requireElevatedAdmin/requireSystemInitAccess 的返回都走 noStoreJson');

  const requestJson = codeOnly(read('../src/lib/request-json.ts'));
  assert.doesNotMatch(requestJson, /NextResponse\.json\(/, 'request-json.ts 不再有裸 NextResponse.json');
  assert.match(requestJson, /import \{ noStoreJson \} from '\.\/api-cache';/);
  assert.match(
    requestJson,
    /export function invalidJsonBodyResponse\(message = INVALID_JSON_BODY_MESSAGE\): NextResponse \{\s*return noStoreJson\(\{ error: message, code: 'INVALID_JSON_BODY' \}, \{ status: 400 \}\);/,
    '400 响应走 noStoreJson',
  );
});

test('v2.2.08 #14 五个路由剩余分支全部改用 noStoreJson', () => {
  const files = [
    '../src/app/api/users/route.ts',
    '../src/app/api/notifications/tenant/test/route.ts',
    '../src/app/api/superadmin/notifications/test/route.ts',
    '../src/app/api/superadmin/runtime-settings/route.ts',
    '../src/app/api/tenants/register/route.ts',
  ];
  for (const file of files) {
    const code = codeOnly(read(file));
    assert.match(code, /import \{[^}]*\bnoStoreJson\b[^}]*\} from '@\/lib\/api-cache';/, `${file} 要引入 noStoreJson`);
    assert.doesNotMatch(code, /NextResponse\.json\(/, `${file} 不能再有裸 NextResponse.json`);
    assert.ok(count(code, /noStoreJson\(/g) >= 2, `${file} 返回分支都要走 noStoreJson`);
  }
  // 用户管理：错误映射与 POST/PATCH/DELETE 分支都覆盖
  const users = codeOnly(read('../src/app/api/users/route.ts'));
  assert.match(users, /return noStoreJson\(\{ error: err\.message \}, \{ status: err\.status \}\);/);
  assert.match(users, /return noStoreJson\(\{ user: created \}, \{ status: 201 \}\);/);
  assert.match(users, /return noStoreJson\(\{ ok: true \}\);/);
  // 注册路由：503 的 Retry-After 头仍保留（noStoreJson 合并自定义头）
  const register = codeOnly(read('../src/app/api/tenants/register/route.ts'));
  assert.match(register, /return noStoreJson\(\s*\{ error: publicTenantErrorMessage\(err, '注册主账号失败'\) \},\s*\{ status, \.\.\.\(status === 503 \? \{ headers: \{ 'Retry-After': '5' \} \} : \{\}\) \}\s*\);/);
});

// ================================================================ 15. 供应商管理按权限门控

test('v2.2.08 #15 PurchasesView 供应商子标签与「管理供应商」按钮按 canViewSuppliers 门控', () => {
  const code = codeOnly(read('../src/components/modules/PurchasesView.tsx'));

  const tab = sliceBetween(code, "onClick={() => switchSubTab('suppliers')}", '<Building2 className="w-4 h-4" /> 供应商管理');
  const tabGuard = code.lastIndexOf('{canViewSuppliers && (', code.indexOf("onClick={() => switchSubTab('suppliers')}") + tab.length);
  assert.ok(tabGuard >= 0, '「供应商管理」子标签要被 {canViewSuppliers && (...)} 包裹');

  const manage = sliceBetween(code, '管理供应商', '</button>');
  const manageStart = code.lastIndexOf('{canViewSuppliers && (', code.indexOf('管理供应商'));
  assert.ok(manageStart >= 0, '「管理供应商」按钮要被 {canViewSuppliers && (...)} 包裹');
  assert.ok(manage.length > 0);

  const switchFn = sliceBetween(code, 'const switchSubTab = useCallback(', '}, [canViewPurchases, canViewSuppliers, canCreatePurchase, invalidateOrderDetail, subTab]);');
  assert.match(switchFn, /if \(next === 'suppliers' && !canViewSuppliers\) return;/, 'switchSubTab 也要拦住无权限进入供应商子标签');
});

// ================================================================ 16. 挂单客户补录

test('v2.2.08 #16 载入挂单前把不在首屏列表的客户补录进 customers', () => {
  const code = read('../src/components/modules/SalesOrderEditor.tsx');
  const start = code.indexOf('// v2.2.08：挂单客户可能不在首屏客户列表里');
  assert.ok(start >= 0, '挂单按钮 onClick 要先补录客户');
  const block = code.slice(start, code.indexOf('applyOrderToForm(dr);', start) + 'applyOrderToForm(dr);'.length);
  assert.match(block, /if \(dr\.customerId && !customers\.some\(\(c\) => c\.id === dr\.customerId\)\) \{/, '按 id 判断是否已在客户列表');
  assert.match(block, /setCustomers\(\(prev\) => prev\.some\(\(c\) => c\.id === dr\.customerId\) \? prev : \[\.\.\.prev, \{/, '按 id 去重追加');
  assert.match(block, /id: dr\.customerId,/, '补录档带客户 id');
  assert.match(block, /name: dr\.customerName \|\| '挂单客户',/, '补录档带客户名');
  assert.ok(block.indexOf('setCustomers(') < block.indexOf('applyOrderToForm(dr);'), '先补录再通过 applyOrderToForm 切换客户');
  assert.match(code, /const applyOrderToForm = useCallback\([\s\S]*?changeCustomerId\(ord\.customerId\);/, 'applyOrderToForm 内部调用 changeCustomerId');
});
