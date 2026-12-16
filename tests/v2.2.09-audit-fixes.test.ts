// v2.2.09 回归：本批 9 项里的 Web / 服务端部分（第 1、2、3、4、6、9 项）
//
// 1.  `PurchasesView` 的 `containerRef` 不再绑在视图 C（列表）根节点上，而是绑视图 B（新增/修改）根节点，
//     编辑态下 Alt+S 才能被 `closest('[hidden]')` 正确判定为可见（旧写法编辑态永远失效）。
// 2.  `PrintTemplateEditor` 根容器挂 `containerRef`，全局快捷键入口先拦截 `[hidden]` 祖先。
// 3.  退货单/报价单前端创建入口补齐 `sales.create`（与 POST /api/sales 同口径）：
//     `DashboardView` 的「快捷开单 (销售单)」与 `SalesOrderEditor` 的单据类型过滤。
// 4.  `OrderIndexStore`：`markInvalidated()` 前推状态代次、后台全量校正丢弃已失效/被淘汰的快照、
//     校正结果超内存上限时降级为不可用（旧写法只在校验提交里守上限，后台校正能把常驻行数带大）。
// 6.  挂单取单/打开单据的占位客户不再硬编码 `debtBalance: 0`，改为留空后用 `/api/customers/[id]` 回填。
// 9.  403 / 鉴权 / 二次验证守卫统一 `Cache-Control: no-store`（proxy 超管越权分支、permissions 守卫、superadmin-reauth）。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  OrderIndexStore,
  ORDER_INDEX_MAX_ORDERS,
  type OrderIndexLoader,
  type SalesOrderIndexEntry,
} from '../src/lib/order-search-cache';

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

// ================================================================ 1. PurchasesView containerRef

test('v2.2.09 #1 PurchasesView 的 containerRef 绑在编辑态（视图 B）根容器，不再绑列表', () => {
  const raw = read('../src/components/modules/PurchasesView.tsx');
  assert.match(raw, /const containerRef = useRef<HTMLDivElement>\(null\);/, '要声明 containerRef');

  // 视图 B（mode === 'create' || mode === 'edit'）的根 <div> 必须挂 ref
  const viewB = sliceBetween(raw, "if (mode === 'create' || mode === 'edit') {", '// 视图 C');
  assert.match(
    viewB,
    /<div ref=\{containerRef\} className="flex flex-col h-full bg-white text-xs">/,
    '编辑态根容器要挂 ref={containerRef}'
  );

  // 视图 C（主列表）不能再挂着同一个 ref，否则编辑态时 ref 指向隐藏的列表容器
  const viewC = sliceBetween(raw, 'return (\n    <div', 'switchSubTab(\'orders\')');
  assert.doesNotMatch(viewC, /ref=\{containerRef\}/, '列表视图不能再绑 containerRef');

  // 全文件只允许一处 ref={containerRef}
  assert.equal((raw.match(/ref=\{containerRef\}/g) || []).length, 1, 'containerRef 只能挂一处（编辑态根容器）');

  // 快捷键守卫照旧：只认当前可见容器
  assert.match(
    raw,
    /if \(!containerRef\.current \|\| containerRef\.current\.closest\('\[hidden\]'\)\) return;\s*\n\s*if \(e\.altKey && e\.key\.toLowerCase\(\) === 's'\)/,
    'Alt+S 入口仍要按 hidden 祖先拦截'
  );
});

// ================================================================ 2. PrintTemplateEditor 快捷键守卫

test('v2.2.09 #2 PrintTemplateEditor 根容器挂 containerRef，快捷键入口拦截 hidden 祖先', () => {
  const raw = read('../src/components/print/PrintTemplateEditor.tsx');
  assert.match(raw, /const containerRef = useRef<HTMLDivElement>\(null\);/, '要声明 containerRef');
  assert.match(
    raw,
    /<div ref=\{containerRef\} data-print-template-editor/,
    '编辑器根容器要挂 ref={containerRef}'
  );
  const keydown = sliceBetween(raw, 'function onKeyDown(e: KeyboardEvent) {', 'const tag = (e.target as HTMLElement)?.tagName;');
  assert.match(keydown, /if \(editingTextId\) return;/, '正在编辑文字时仍要先退出');
  assert.match(
    keydown,
    /if \(!containerRef\.current \|\| containerRef\.current\.closest\('\[hidden\]'\)\) return;/,
    '编辑器被隐藏时不能再吃掉 Delete / 方向键 / Ctrl+Z'
  );
  // 守卫必须排在所有快捷键处理之前（slice 刚好截到 tag 判断这一行为止，所以只看括号内位置）
  const guard = keydown.indexOf("closest('[hidden]')");
  assert.ok(guard >= 0, 'hidden 守卫要写在 onKeyDown 开头');
});

// ================================================================ 3. 创建入口权限口径

test('v2.2.09 #3 DashboardView 快捷开单按 sales.create 门控（不再放宽到退货/报价权限）', () => {
  const code = codeOnly(read('../src/components/modules/DashboardView.tsx'));
  assert.match(
    code,
    /const canQuickCreateSales = hasUserPermission\(currentUser, 'sales\.create'\);/,
    '「快捷开单 (销售单)」只认 sales.create'
  );
  assert.doesNotMatch(code, /hasAnyUserPermission\(currentUser, \['sales\.create', 'sales\.return\.create', 'sales\.quote\.create'\]\)/, '旧写法要改掉');
  assert.match(code, /\{canQuickCreateSales && \(/, '按钮仍按 canQuickCreateSales 显隐');
});

test('v2.2.09 #3 SalesOrderEditor 单据类型过滤同时要求 sales.create 与细分权限', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderEditor.tsx'));
  assert.match(code, /const canCreateAny = hasUserPermission\(user, 'sales\.create'\);/, '要有 sales.create 前置条件');
  assert.match(
    code,
    /const allowedOrderTypes = \(\['SALE', 'RETURN', 'QUOTE'\] as const\)\.filter\(\(t\) => canCreateAny && hasUserPermission\(user, createPermissionByType\[t\]\)\);/,
    '三种类型都要叠上 sales.create'
  );
  assert.doesNotMatch(
    code,
    /\.filter\(\(t\) => hasUserPermission\(user, createPermissionByType\[t\]\)\)/,
    '旧写法（只看细分权限）要改掉'
  );

  // 与后端同口径：POST /api/sales 先校验 sales.create，再叠 RETURN / QUOTE 的细分权限
  const api = codeOnly(read('../src/app/api/sales/route.ts'));
  assert.match(api, /requirePermission\(auth\.user, 'sales\.create'\)/, '后端先校验 sales.create');
  const specialized = sliceBetween(api, "const specializedPermissionError = d.orderType === 'RETURN'", 'if (specializedPermissionError)');
  assert.match(specialized, /requirePermission\(auth\.user, 'sales\.return\.create'\)/, '退货单叠 sales.return.create');
  assert.match(specialized, /requirePermission\(auth\.user, 'sales\.quote\.create'\)/, '报价单叠 sales.quote.create');

  // 列表页 v2.2.08 已是同一口径，保持一致
  const list = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));
  assert.match(list, /const canCreateCurrentType = hasUserPermission\(currentUser, 'sales\.create'\) && \(/, '列表页口径不变');
});

// ================================================================ 4. OrderIndexStore 后台校正竞态与上限

type FakeRow = { id: string; updatedAt: number; items?: Array<{ productId: string }> };

function fakeLoader(initial: FakeRow[]) {
  const rows = new Map(initial.map((row) => [row.id, { ...row }]));
  const calls = { fingerprint: 0, all: 0, since: 0, byIds: 0 };
  const build = (row: FakeRow) =>
    ({ id: row.id, updatedAt: row.updatedAt, items: row.items ?? [] } as unknown as SalesOrderIndexEntry);
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      calls.fingerprint += 1;
      let max = 0;
      let itemCount = 0;
      for (const row of rows.values()) {
        max = Math.max(max, row.updatedAt);
        itemCount += (row.items ?? []).length;
      }
      return { maxUpdatedAt: max, count: rows.size, itemCount };
    },
    loadAll: async () => {
      calls.all += 1;
      return Array.from(rows.values()).map(build);
    },
    loadSince: async (since: number) =>
      Array.from(rows.values()).filter((row) => row.updatedAt >= since).map(build),
    loadByIds: async (ids: readonly string[]) => ids.filter((id) => rows.has(id)).map((id) => build(rows.get(id)!)),
  };
  return { loader, rows, calls };
}

test('v2.2.09 #4 markInvalidated 前推状态代次，被淘汰后的后台校正快照不再提交', async () => {
  let clock = 1_000_000;
  const fake = fakeLoader([
    { id: 'a', updatedAt: 1000 },
    { id: 'b', updatedAt: 2000 },
  ]);
  let releaseBackground: (() => void) | null = null;
  let holdNextLoadAll = false;
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    ...fake.loader,
    loadAll: async () => {
      fake.calls.all += 1;
      if (holdNextLoadAll) {
        holdNextLoadAll = false;
        await new Promise<void>((resolve) => {
          releaseBackground = resolve;
        });
        return [{ id: 'evicted-stale', updatedAt: 1 } as unknown as SalesOrderIndexEntry];
      }
      return Array.from(fake.rows.values()).map((row) => ({ id: row.id, updatedAt: row.updatedAt } as unknown as SalesOrderIndexEntry));
    },
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader, now: () => clock, fullReloadMs: 1000 });
  assert.equal(await store.ensure(), true);
  assert.deepEqual(Array.from(store.values()).map((row) => row.id).sort(), ['a', 'b']);

  // 到点触发后台全量校正，加载卡住
  clock += 2000;
  holdNextLoadAll = true;
  await store.ensure();
  assert.equal(fake.calls.all, 2, '后台全量校正已发起');

  // LRU 淘汰：只标失效、保留行给在途请求；分区此后不再被刷新与写后同步维护
  store.markInvalidated();
  assert.equal(store.invalidated, true);
  assert.equal(store.size, 2, '淘汰时保留行，避免在途请求读到少行');

  // 同一时刻另一个仍在用这个快照的请求又 ensure 了一次：无变化的增量刷新会把
  // invalidated 标记清掉（refresh 成功提交），只剩「状态代次」还能认出这份快照已过期。
  assert.equal(await store.ensure(), true);

  releaseBackground!();
  await store.whenIdle();
  assert.deepEqual(
    Array.from(store.values()).map((row) => row.id).sort(),
    ['a', 'b'],
    '已淘汰分区的后台校正结果必须丢弃，不能把 stale 行灌回来冒充可用快照'
  );
});

test('v2.2.09 #4 后台全量校正结果超内存上限时降级为 size-limit，不把常驻行数带大', async () => {
  let clock = 1_000_000;
  const fake = fakeLoader([
    { id: 'a', updatedAt: 1000, items: [{ productId: 'p1' }] },
    { id: 'b', updatedAt: 2000, items: [{ productId: 'p2' }] },
  ]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader: fake.loader,
    now: () => clock,
    fullReloadMs: 1000,
    maxOrders: 2,
    maxItems: 100,
  });
  assert.equal(await store.ensure(), true);
  assert.equal(store.size, 2);

  // 加载开始后、提交之前库里涨到 3 单（指纹还没跑，走的是后台校正这条不比对指纹的路径）
  const originalLoadAll = fake.loader.loadAll;
  fake.loader.loadAll = async () => {
    const entries = await originalLoadAll();
    fake.rows.set('c', { id: 'c', updatedAt: 3000, items: [{ productId: 'p3' }] });
    return [...entries, { id: 'c', updatedAt: 3000, items: [{ productId: 'p3' }] } as unknown as SalesOrderIndexEntry];
  };

  clock += 2000;
  await store.ensure();
  await store.whenIdle();

  assert.equal(store.status().unavailableReason, 'size-limit', '后台校正越限必须降级');
  assert.equal(store.size, 0, '降级时不保留部分索引');
  assert.equal(store.itemRows, 0);
  assert.ok(ORDER_INDEX_MAX_ORDERS > 2, '生产上限仍是 500,000 单');
});

test('v2.2.09 #4 正常周期下后台校正仍能提交（守卫没有误伤）', async () => {
  let clock = 1_000_000;
  const fake = fakeLoader([
    { id: 'a', updatedAt: 1000 },
    { id: 'b', updatedAt: 2000 },
  ]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader, now: () => clock, fullReloadMs: 1000 });
  assert.equal(await store.ensure(), true);
  assert.equal(fake.calls.all, 1);

  clock += 2000;
  assert.equal(await store.ensure(), true);
  await store.whenIdle();
  assert.equal(fake.calls.all, 2, '到点要做一次全量校正');
  assert.equal(store.status().lastFullReloadAt, clock, '校正成功后前进计时');
  assert.deepEqual(Array.from(store.values()).map((row) => row.id).sort(), ['a', 'b']);
  assert.equal(store.invalidated, false, '正常校正后仍可用');
  assert.equal(store.status().unavailableReason, null);
});

// ================================================================ 6. 挂单占位客户欠款

test('v2.2.09 #6 占位客户不再硬编码 debtBalance: 0，改为留空并按 /api/customers/[id] 回填', () => {
  const raw = read('../src/components/modules/SalesOrderEditor.tsx');
  const code = codeOnly(raw);

  // 两处占位（打开单据的客户不在首屏列表 / 挂单取单）都不能再写 0
  assert.doesNotMatch(code, /debtBalance: 0,/, '占位客户不能写假 0 欠款');
  assert.equal((code.match(/debtBalance: undefined as unknown as number,/g) || []).length, 2, '两处占位客户都要留空');
  assert.equal((code.match(/creditLimit: undefined as unknown as number,/g) || []).length, 2, '授信额度同理');

  // 回填函数：拉 /api/customers/[id]，取 customer.debtBalance / creditLimit，带序号 + 卸载守卫
  const backfill = sliceBetween(code, 'const backfillCustomerDetail = useCallback((customerId: string) => {', 'const [customerSearchQuery');
  assert.match(backfill, /fetch\(`\/api\/customers\/\$\{encodeURIComponent\(customerId\)\}`\)/, '按客户 id 拉详情');
  // v2.2.10 起序号按客户维度记录（Map<customerId, seq>）：「取一个序号 / 旧响应作废」的语义不变，
  // 只是不再让另一个客户的在途回填把本次回填顶掉。
  assert.match(backfill, /const seq = \(customerDetailSeq\.current\.get\(customerId\) \?\? 0\) \+ 1;/, '每次请求都要取一个序号');
  assert.match(backfill, /customerDetailSeq\.current\.get\(customerId\) !== seq/, '后返回的旧响应要按序号丢弃');
  assert.match(backfill, /customerDetailMounted\.current/, '卸载后不再写 state');
  assert.match(backfill, /typeof detail\.debtBalance === 'number'/, '只回填真实数字（无权限时字段被剔除，保持未知）');
  assert.match(backfill, /typeof detail\.creditLimit === 'number'/, 'creditLimit 同理');
  assert.equal((code.match(/backfillCustomerDetail\(dr\.customerId\)/g) || []).length, 1, '挂单取单补录后要回填');
  assert.equal((code.match(/backfillCustomerDetail\(targetOrder\.customerId\)/g) || []).length, 1, '打开单据补录后要回填');

  // 打印仍按「未知印 —」：不能因为占位对象把累计欠款印成 0.00
  assert.match(code, /customerDebt=\{printCustomerDebt \?\? selectedCustomer\?\.debtBalance\}/, '打印仍传实时欠款（undefined 时由 resolvePrintDebt 输出 —）');
  const modal = codeOnly(read('../src/components/PrintOrderModal.tsx'));
  assert.match(modal, /const isKnownMoney = \(value: unknown\) =>/, '未知金额不能归零成 0.00');
  assert.match(modal, /const liveDebtKnown = isKnownMoney\(/, '实时欠款是否已知要单独判定');
});

// ================================================================ 9. 403 / 鉴权守卫的 no-store

test('v2.2.09 #9 代理层超管越权 403 带 Cache-Control: no-store', () => {
  const raw = read('../src/proxy.ts');
  const line = sliceBetween(raw, "if (payload.isSuperAdmin === true && pathname.startsWith('/api/') && !isSuperAdminApiRoute)", 'const res = forward();');
  assert.match(line, /status: 403/, '仍是 403');
  assert.match(line, /headers: \{ 'Cache-Control': 'no-store' \}/, '越权拒绝也必须禁缓存');
});

test('v2.2.09 #9 permissions 守卫与 superadmin 二次验证统一 noStoreJson', () => {
  const perms = codeOnly(read('../src/lib/permissions.ts'));
  assert.match(perms, /import \{ noStoreJson \} from '@\/lib\/api-cache';/, '要引 noStoreJson');
  const requireOne = sliceBetween(perms, 'export function requirePermission(', 'export function requireAnyPermission(');
  const requireAny = sliceBetween(perms, 'export function requireAnyPermission(');
  assert.match(requireOne, /noStoreJson\(\{ error: '权限不足' \}, \{ status: 403 \}\)/, 'requirePermission 走 noStoreJson');
  assert.doesNotMatch(requireOne, /NextResponse\.json/, '不要再裸用 NextResponse.json');
  assert.match(requireAny, /noStoreJson\(\{ error: '权限不足' \}, \{ status: 403 \}\)/, 'requireAnyPermission 同样');
  assert.doesNotMatch(requireAny, /NextResponse\.json/, '不要再裸用 NextResponse.json');

  const reauth = codeOnly(read('../src/lib/superadmin-reauth.ts'));
  assert.match(reauth, /import \{ noStoreJson \} from '@\/lib\/api-cache';/, '二次验证要引 noStoreJson');
  assert.doesNotMatch(reauth, /NextResponse\.json\(/, '二次验证的所有返回都要禁缓存');
  assert.equal((reauth.match(/noStoreJson\(/g) || []).length, 5, '5 个返回分支全部改掉');

  // 调用方无需再补头：备份路由本来就返回 noStoreJson
  const backups = codeOnly(read('../src/app/api/superadmin/backups/route.ts'));
  assert.match(backups, /if \(reauthError\) return reauthError;/, '备份路由直接透传守卫响应');
});
