// v2.2.07 回归：本批 15 项里的 Web / 服务端部分（第 1、2、3、4、5、9、10 项）
//
// 1. `src/app/api/settings/route.ts`：GET / PATCH 入口拒绝平台超级管理员（会话落在 public，
//    旧写法会往 public 里 upsert 账套 system_settings）；`isAdmin` 布尔判定排除超级管理员。
// 2. `src/app/api/print-templates/route.ts`、`src/app/api/print-templates/[id]/route.ts`：
//    两个 GET 都在进入账套 schema 之前拒绝超级管理员。
// 3. `src/components/ErpWorkspace.tsx`：销售单保存成功走 forceCloseTab，不再弹「未保存将丢失」。
// 4. `src/components/modules/SalesOrderListView.tsx`：列表刷新 / 开票切换都同步底部抽屉的 selectedOrder。
// 5. `src/components/modules/PurchasesView.tsx`：进货列表刷新同步 selectedOrder。
// 9. `src/app/api/users/route.ts`：GET 拒绝超级管理员（403 + no-store）。
// 10. `src/app/api/export/excel/route.ts`：枚举参数 400 带改造后的 no-store（并推广到同模式的其余三个列表接口）。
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

// ================================================================ 1. 账套设置：超级管理员拒绝 + isAdmin 口径

const SUPERADMIN_SETTINGS_ERROR = '平台超级管理员不能访问或修改业务账套设置';

test('v2.2.07 #1 settings GET / PATCH 在进入账套 schema 之前拒绝平台超级管理员', () => {
  const code = codeOnly(read('../src/app/api/settings/route.ts'));
  const get = sliceBetween(code, 'export async function GET()', 'export async function PATCH(');
  const patch = sliceBetween(code, 'export async function PATCH(');

  for (const [label, block] of [['GET', get], ['PATCH', patch]] as const) {
    const guard = block.indexOf(`if (auth.user.isSuperAdmin) return noStoreJson({ error: '${SUPERADMIN_SETTINGS_ERROR}' }, { status: 403 });`);
    assert.ok(guard >= 0, `${label} 要在 auth.error 之后立刻挡超级管理员`);
    // 必须在任何账套读写之前：enterTenantSchema / systemSetting 都不能先跑
    const firstTenantUse = Math.min(
      ...[block.indexOf('enterTenantSchema('), block.indexOf('prisma.systemSetting'), block.indexOf('readJsonBody(req)')]
        .filter((i) => i >= 0),
    );
    assert.ok(Number.isFinite(firstTenantUse) && guard < firstTenantUse, `${label} 的闸门要在账套读写之前`);
  }

  assert.equal(count(code, new RegExp(`if \\(auth\\.user\\.isSuperAdmin\\) return noStoreJson`, 'g')), 2, 'GET 与 PATCH 各一处');
});

test('v2.2.07 #1 设置 PATCH 的 isAdmin 布尔判定排除超级管理员', () => {
  const code = codeOnly(read('../src/app/api/settings/route.ts'));
  assert.match(
    code,
    /isAdmin: auth\.user\.role === UserRole\.ADMIN && !auth\.user\.isSuperAdmin,/,
    'role 为 ADMIN 的超级管理员不能算「老板」（否则主账号身份类字段对他放开）',
  );
  assert.doesNotMatch(code, /isAdmin: auth\.user\.role === UserRole\.ADMIN,/, '旧写法要改掉');
});

// ================================================================ 2. 打印模板 GET：超级管理员拒绝

test('v2.2.07 #2 两个打印模板 GET 都拒绝平台超级管理员（403 + no-store）', () => {
  for (const file of ['../src/app/api/print-templates/route.ts', '../src/app/api/print-templates/[id]/route.ts']) {
    const code = codeOnly(read(file));
    const guard = code.indexOf("if (auth.user.isSuperAdmin)");
    assert.ok(guard >= 0, `${file} 缺少超级管理员闸门`);
    const enter = code.indexOf('enterTenantSchema(', guard);
    assert.ok(enter > guard, `${file} 的闸门要在 enterTenantSchema 之前`);
    const block = code.slice(guard, enter);
    assert.match(block, /平台超级管理员不能访问账套打印模板/, `${file} 的提示文案`);
    assert.match(block, /status: 403/, `${file} 要返回 403`);
    assert.match(block, /'Cache-Control': 'no-store'/, `${file} 的 403 不能进中间层缓存`);
    assert.doesNotMatch(code.slice(guard, enter), /noStoreJson/, '该路由未引入 noStoreJson，用 NextResponse + 头');
  }
});

// ================================================================ 3. 销售单保存成功：forceCloseTab

test('v2.2.07 #3 销售单保存成功直接关标签页，不再走会弹确认的 closeTab', () => {
  const code = codeOnly(read('../src/components/ErpWorkspace.tsx'));
  const editor = sliceBetween(code, '<SalesOrderEditor', "if (tab.key.startsWith('sales-view-') && tab.editingOrder)");
  const block = sliceBetween(editor, 'onSaved={() => {', '}}');

  assert.match(block, /forceCloseTab\(tab\.key\);/, '编辑页要 forceCloseTab');
  assert.match(block, /if \(editedId\) forceCloseTab\(`sales-view-\$\{editedId\}`\);/, '详情页也要 forceCloseTab');
  assert.equal(count(block, /\bcloseTab\(/g), 0, '保存成功后不能再调 closeTab（子组件仍报 dirty，会弹「未保存将丢失」）');
  // 对比：采购/销售的新建页与其它需要确认的地方仍然走 closeTab
  assert.match(code, /async function closeTab\(key: string\)/, 'closeTab 本身保留给「带未保存内容」的场景');
});

// ================================================================ 4. 销售单列表：selectedOrder 同步

test('v2.2.07 #4 销售单列表每次落地都按 id 刷新底部抽屉的 selectedOrder', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));
  const fetchOrders = sliceBetween(code, 'const fetchOrders = useCallback(', '}, [buildParams, canViewSales]);');

  assert.match(fetchOrders, /const nextItems: SalesOrderRow\[\] = data\?\.items \|\| \[\];/, '先取同一批 items');
  assert.match(fetchOrders, /setItems\(nextItems\);/, '列表用这一批');
  assert.match(
    fetchOrders,
    /setSelectedOrder\(\(prev\) => \(prev \? nextItems\.find\(\(x\) => x\.id === prev\.id\) \?\? null : null\)\);/,
    '抽屉里的旧快照要换成同一批里的新行（找不到就关掉抽屉）',
  );
});

test('v2.2.07 #4 行内切换开票状态同时同步 selectedOrder', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));
  const toggle = sliceBetween(code, 'async function toggleInvoice(', 'async function handleVoid(');

  assert.match(
    toggle,
    /setSelectedOrder\(\(prev\) => \(prev && prev\.id === order\.id \? \{ \.\.\.prev, invoiceStatus: next \} : prev\)\);/,
    '抽屉里那一行的开票状态要跟着改',
  );
  const items = toggle.indexOf('setItems((prev) => prev.map(');
  const selected = toggle.indexOf('setSelectedOrder((prev) => (prev && prev.id === order.id');
  assert.ok(items >= 0 && selected > items, '两处同步放在 PATCH 成功之后');
});

// ================================================================ 5. 进货列表：selectedOrder 同步

test('v2.2.07 #5 进货列表每次落地都按 id 刷新底部抽屉的 selectedOrder', () => {
  const code = codeOnly(read('../src/components/modules/PurchasesView.tsx'));
  const block = sliceBetween(code, 'const loadOrders = useCallback(async () => {', '}, [page, pageSize, submittedOrderFilters, currentUser, canViewPurchases]);');

  assert.match(block, /const nextItems: PurchaseRow\[\] = d\?\.items \|\| \[\];/, '先取同一批 items');
  assert.match(block, /setItems\(nextItems\);/, '列表用这一批');
  assert.match(
    block,
    /setSelectedOrder\(\(prev\) => \(prev \? nextItems\.find\(\(x\) => x\.id === prev\.id\) \?\? null : null\)\);/,
    '抽屉里的旧快照要换成同一批里的新行',
  );
});

// ================================================================ 9. 员工列表 GET：超级管理员拒绝

test('v2.2.07 #9 GET /api/users 拒绝平台超级管理员，且 403 不被缓存', () => {
  const code = codeOnly(read('../src/app/api/users/route.ts'));
  const get = sliceBetween(code, 'export async function GET(', 'const onlyOptions');
  assert.match(get, /if \(auth\.user\.isSuperAdmin\) \{/, '要有超级管理员分支');
  assert.match(get, /平台超级管理员不能访问账套员工列表/, '提示文案');
  assert.match(get, /status: 403/, '403');
  assert.match(get, /'Cache-Control': 'no-store'/, '403 也不能被缓存');
  const guard = get.indexOf('if (auth.user.isSuperAdmin)');
  const enter = get.indexOf('enterTenantSchema(');
  assert.ok(guard >= 0 && enter > guard, '闸门要在进入账套 schema 之前（options=1 与完整列表两条分支都被挡住）');
});

// ================================================================ 10. 枚举参数 400：no-store

test('v2.2.07 #10 枚举型查询参数的 400 带 no-store（含 export/excel 与同模式的三个列表接口）', () => {
  for (const file of [
    '../src/app/api/export/excel/route.ts',
    '../src/app/api/sales/route.ts',
    '../src/app/api/finance/route.ts',
    '../src/app/api/print-templates/route.ts',
  ]) {
    const code = codeOnly(read(file));
    assert.match(code, /import \{[^}]*withNoStore[^}]*\} from '@\/lib\/api-cache';/, `${file} 要引入 withNoStore`);
    assert.match(code, /if \(badEnum\) return withNoStore\(badEnum\);/, `${file} 的 400 不能进缓存`);
    assert.doesNotMatch(code, /if \(badEnum\) return badEnum;/, `${file} 还留着旧写法`);
  }
});
