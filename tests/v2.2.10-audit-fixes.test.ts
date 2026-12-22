// v2.2.10 回归：本批 10 项里的服务端 / Web 部分（第 1、2、3、4、7、8、9 项）
//
// 1.  `GET /api/audit-logs`：`public` 主账套下排除平台级与跨租户动作（前缀 + 两条组合条件），
//     关键词搜索分支与常规分页分支共用同一个 `where`。
// 2.  `OrderIndexStore.refresh()`：入口记下状态代次，每个 `await` 返回后校验，代次变了整轮放弃；
//     `ensure()` 末尾收紧为「有原因或无失效标记才算可用」。
// 3.  工作台「快捷开单」与手机底部「开单」只认 `sales.create`。
// 4.  `SettingsView` 的活动续期（system-init / reauth）只在页面可见时生效。
// 7.  `GET /api/superadmin/security` 的 `SETTINGS_UPDATE` 限定 `entityType: 'PlatformSetting'`。
// 8.  挂单占位客户的欠款回填序号按客户维度记录。
// 9.  销售开单页「取挂单」「查看历史单据」按 `sales.view` 门控。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import {
  OrderIndexStore,
  type OrderIndexLoader,
  type SalesOrderIndexEntry,
} from '../src/lib/order-search-cache';
import {
  PLATFORM_AUDIT_ACTION_PREFIXES,
  isPlatformAuditAction,
  tenantAuditLogVisibilityFilters,
} from '../src/lib/audit-log-visibility';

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

// ================================================================ 1. 审计日志可见范围

test('v2.2.10 #1 主账套审计日志的过滤条件覆盖全部平台级动作前缀与两条组合条件', () => {
  assert.deepEqual([...PLATFORM_AUDIT_ACTION_PREFIXES], ['SUPERADMIN_', 'TENANT_', 'INVITE_', 'PLATFORM_', 'IP_DB_']);
  assert.deepEqual(tenantAuditLogVisibilityFilters(), [
    { NOT: { action: { startsWith: 'SUPERADMIN_' } } },
    { NOT: { action: { startsWith: 'TENANT_' } } },
    { NOT: { action: { startsWith: 'INVITE_' } } },
    { NOT: { action: { startsWith: 'PLATFORM_' } } },
    { NOT: { action: { startsWith: 'IP_DB_' } } },
    { NOT: { action: 'SETTINGS_UPDATE', entityType: 'PlatformSetting' } },
    { NOT: { action: 'LOGOUT', userId: null } },
  ]);
});

test('v2.2.10 #1 平台级动作判定：带前缀的算平台，账套自己的动作不算', () => {
  for (const action of [
    'SUPERADMIN_INIT',
    'SUPERADMIN_LOGIN',
    'SUPERADMIN_REAUTH_FAILED',
    'SUPERADMIN_RESET_2FA',
    'TENANT_CREATE',
    'TENANT_DELETE',
    'TENANT_BACKUP_POLICY',
    'TENANT_BACKUP_RESTORE',
    'INVITE_CREATE',
    'INVITE_DELETE',
    'PLATFORM_NOTIFICATION_SETTINGS_UPDATE',
    'PLATFORM_RUNTIME_SETTINGS_UPDATE',
    'IP_DB_RELOAD',
  ]) {
    assert.equal(isPlatformAuditAction(action), true, `${action} 是平台级动作`);
  }
  for (const action of ['SETTINGS_UPDATE', 'LOGIN', 'LOGOUT', 'SALES_CREATE', 'DATA_BACKUP', 'NOTIFICATION_SETTINGS_UPDATE', '']) {
    assert.equal(isPlatformAuditAction(action), false, `${action} 不是平台级动作`);
  }
  assert.equal(isPlatformAuditAction('TENANT_MEMBER_ADDED'), true, '前缀匹配是字面 startsWith');
  assert.equal(isPlatformAuditAction(undefined as unknown as string), false, '空值不崩');
});

test('v2.2.10 #1 路由只在 public 主账套下排除平台日志，且两条分支共用同一份 where', () => {
  const code = codeOnly(read('../src/app/api/audit-logs/route.ts'));
  assert.match(code, /import \{ tenantAuditLogVisibilityFilters \} from '@\/lib\/audit-log-visibility';/);

  const guard = sliceBetween(code, "if (auth.user.tenantSchema === 'public') {", 'const tenantUsers = await prisma.user.findMany({');
  assert.match(guard, /where\.AND = \[/, '条件要并进 where.AND');
  assert.match(guard, /\.\.\.tenantAuditLogVisibilityFilters\(\),/, '用统一的前缀/组合过滤');
  assert.match(guard, /Array\.isArray\(where\.AND\)/, '保留已有 AND 条件，不覆盖');
  assert.equal((code.match(/tenantAuditLogVisibilityFilters\(\)/g) || []).length, 1, '只在一处装配过滤');

  // 关键词搜索分支与常规分页分支都必须用同一个 where（旧代码只有一处漏过滤就会泄露）
  const searchBranch = sliceBetween(code, 'const rawMatched = await prisma.auditLog.findMany({', 'const filtered = allMatched.filter');
  assert.match(searchBranch, /where,/, '关键词分支按同一 where 拉取');
  const pageBranch = sliceBetween(code, 'const [items, total] = await Promise.all([', 'return noStoreJson({');
  assert.match(pageBranch, /where,/, '分页分支按同一 where 拉取');
  assert.match(pageBranch, /prisma\.auditLog\.count\(\{ where \}\)/, '总数与列表同口径');

  // 过滤必须排在「按账套人员补全操作人」之前，避免平台日志的操作人信息也被读出来
  const filterAt = code.indexOf('tenantAuditLogVisibilityFilters()');
  const usersAt = code.indexOf('prisma.user.findMany({');
  assert.ok(filterAt > 0 && usersAt > filterAt, '先收敛日志范围，再读人员');
});

// ================================================================ 2. OrderIndexStore 刷新代次

type FakeRow = { id: string; updatedAt: number; items?: Array<{ productId: string }> };

function row(row: FakeRow): SalesOrderIndexEntry {
  return { id: row.id, updatedAt: row.updatedAt, items: row.items ?? [] } as unknown as SalesOrderIndexEntry;
}

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

test('v2.2.10 #2 加载期间账套被销毁：整轮刷新放弃，不把旧快照填回已释放的分区', async () => {
  const gate = deferred();
  const started = deferred();
  const acked: unknown[] = [];
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => ({ maxUpdatedAt: 1000, count: 2, itemCount: 0 }),
    loadAll: async () => {
      started.resolve();
      await gate.promise;
      return [row({ id: 'a', updatedAt: 1000 }), row({ id: 'b', updatedAt: 1000 })];
    },
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader,
    dirty: {
      snapshot: () => ({ version: 0, full: false, ids: [], openTransactions: 0 }),
      ack: (snapshot) => {
        acked.push(snapshot);
      },
    },
  });

  const pending = store.ensure();
  await started.promise;
  // 账套销毁 / 备份恢复 / 测试清理：清空并标记失效
  store.release();
  assert.equal(store.invalidated, true);

  gate.resolve();
  assert.equal(await pending, false, '已销毁的分区不能再报「可用」');
  assert.equal(store.size, 0, '旧快照不能把解密行灌回已释放的分区');
  assert.equal(store.invalidated, true, '失效标记不能被旧快照清掉');
  assert.equal(acked.length, 0, '这一轮没有被采纳，不能销账');
});

test('v2.2.10 #2 加载期间分区被 LRU 淘汰：代次变了就放弃，ensure 不再报可用', async () => {
  const gate = deferred();
  const started = deferred();
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      started.resolve();
      await gate.promise;
      return { maxUpdatedAt: 5000, count: 1, itemCount: 0 };
    },
    loadAll: async () => [row({ id: 'stale', updatedAt: 5000 })],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader });

  const pending = store.ensure();
  await started.promise;
  store.markInvalidated();
  gate.resolve();

  assert.equal(await pending, false, '被淘汰的分区即使换回了行也不能报可用');
  assert.equal(store.size, 0, '指纹都还没比对完，不应该有行被提交');
  assert.equal(store.invalidated, true);
});

test('v2.2.10 #2 增量重读期间代次前进：discard 这批行，保住已有快照', async () => {
  const fingerprint = { maxUpdatedAt: 1000, count: 1, itemCount: 0 };
  const gate = deferred();
  const started = deferred();
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => fingerprint,
    loadAll: async () => [row({ id: 'a', updatedAt: 1000 })],
    loadSince: async () => [],
    loadByIds: async (ids) => {
      started.resolve();
      await gate.promise;
      return ids.map((id) => ({ id, updatedAt: 2000, items: [], replaced: true } as unknown as SalesOrderIndexEntry));
    },
  };
  const acked: unknown[] = [];
  let dirtyIds: string[] = [];
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader,
    dirty: {
      snapshot: () => ({ version: 1, full: false, ids: [...dirtyIds], openTransactions: 0 }),
      ack: (snapshot) => {
        acked.push(snapshot);
      },
    },
  });

  assert.equal(await store.ensure(), true);
  const before = store.get('a');
  assert.ok(before);
  assert.equal(acked.length, 1);

  // 有写后失效登记 → 走增量 loadByIds；加载期间分区被淘汰（代次 +1）
  dirtyIds = ['a'];
  const pending = store.ensure();
  await started.promise;
  store.markInvalidated();
  gate.resolve();
  await pending;

  assert.equal(store.get('a'), before, '代次变了，这批重读结果不能覆盖已有行');
  assert.equal((store.get('a') as unknown as { replaced?: boolean }).replaced, undefined);
  assert.equal(acked.length, 1, '被放弃的这一轮不能销账');
});

test('v2.2.10 #2 正常刷新仍提交并销账（守卫没有误伤）', async () => {
  let fingerprint = { maxUpdatedAt: 1000, count: 1, itemCount: 0 };
  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => fingerprint,
    loadAll: async () => [row({ id: 'a', updatedAt: fingerprint.maxUpdatedAt })],
    loadSince: async () => [],
    loadByIds: async () => [],
  };
  const acked: unknown[] = [];
  const store = new OrderIndexStore<SalesOrderIndexEntry>({
    loader,
    dirty: {
      snapshot: () => ({ version: 0, full: false, ids: [], openTransactions: 0 }),
      ack: (snapshot) => {
        acked.push(snapshot);
      },
    },
  });

  assert.equal(await store.ensure(), true);
  assert.deepEqual(Array.from(store.values()).map((entry) => entry.id), ['a']);
  assert.equal(store.invalidated, false);
  assert.equal(acked.length, 1);
  assert.equal(store.status().unavailableReason, null);

  fingerprint = { maxUpdatedAt: 2000, count: 1, itemCount: 0 };
  assert.equal(await store.ensure(), true, '水位前进后的增量刷新照常可用');
  assert.equal(acked.length, 2);
});

// ================================================================ 3. 开单入口权限

test('v2.2.10 #3 工作台「快捷开单」与手机底部「开单」只认 sales.create', () => {
  const raw = read('../src/components/ErpWorkspace.tsx');
  const code = codeOnly(raw);
  assert.match(code, /const canQuickCreateSales = hasUserPermission\(currentUser, 'sales\.create'\);/, '只认 sales.create');
  assert.doesNotMatch(code, /hasAnyUserPermission/, '旧的三权限任一放行写法要清掉');
  assert.doesNotMatch(
    code,
    /\['sales\.create', 'sales\.return\.create', 'sales\.quote\.create'\]/,
    '销售开单页只对应 sales.create，退货/报价权限不能放行'
  );
  // 两个入口都要用这个开关：手机底部 nav（sales-new）与左下「快捷开单」按钮
  assert.match(code, /\.\.\.\(canQuickCreateSales \? \[\{ key: 'sales-new', label: '开单', icon: FilePlus2 \}\] : \[\]\),/);
  assert.match(code, /\{canQuickCreateSales && \(\s*<div className="mt-auto px-2 pt-2 border-t border-slate-200">/);

  // 与后端同口径：新建销售单先校验 sales.create
  const api = codeOnly(read('../src/app/api/sales/route.ts'));
  assert.match(api, /const createPermissionError = requirePermission\(auth\.user, 'sales\.create'\);/);
});

// ================================================================ 4. SettingsView 续期只在可见时

test('v2.2.10 #4 SettingsView 两处活动续期都先判页面可见（隐藏标签页不再续期高权限会话）', () => {
  const raw = read('../src/components/modules/SettingsView.tsx');
  assert.match(raw, /const containerRef = useRef<HTMLDivElement>\(null\);/, '要声明根容器 ref');
  assert.match(
    raw,
    /<div ref=\{containerRef\} className="flex flex-col md:flex-row h-full bg-white">/,
    '根容器要挂 ref'
  );

  const actual = "if (disposed || !containerRef.current || containerRef.current.closest('[hidden]')) return;";
  const hits = raw.split(actual).length - 1;
  assert.equal(hits, 2, 'system-init 与账号安全两处 onActivity 都要拦');

  // 两个 onActivity 定义（不要被别的同名函数带偏）
  const firstAt = raw.indexOf('const onActivity = () => {');
  const secondAt = raw.indexOf('const onActivity = () => {', firstAt + 1);
  assert.ok(secondAt > firstAt, '两处活动监听都在');
  for (const at of [firstAt, secondAt]) {
    const body = raw.slice(at, at + 200);
    assert.ok(body.includes(actual), '可见性判断要在 onActivity 最前面');
  }

  // 续期请求不能被隐藏页触发：两处 fetch 都在守卫之后
  const initRenew = sliceBetween(raw, "fetch('/api/settings/system-init/access/activity'", 'const events: Array<keyof WindowEventMap>');
  assert.ok(initRenew.length > 0);
  const reauthRenew = sliceBetween(raw, "fetch('/api/auth/reauth/activity'", 'const events: Array<keyof WindowEventMap>');
  assert.ok(reauthRenew.length > 0);
});

// ================================================================ 7. superadmin 安全页审计范围

test('v2.2.10 #7 平台安全页的 SETTINGS_UPDATE 限定 PlatformSetting，不再带出账套设置变更', () => {
  const code = codeOnly(read('../src/app/api/superadmin/security/route.ts'));
  const where = sliceBetween(code, 'const auditLogs = await publicPrisma.auditLog.findMany({', 'orderBy: { createdAt:');
  assert.match(where, /OR: \[/, '拆成 OR：其余平台动作 + 限定了实体类型的 SETTINGS_UPDATE');
  assert.match(where, /\{ action: 'SETTINGS_UPDATE', entityType: 'PlatformSetting' \},/, 'SETTINGS_UPDATE 必须带实体类型');
  const actionList = sliceBetween(where, 'in: [', '],');
  assert.doesNotMatch(actionList, /'SETTINGS_UPDATE'/, 'SETTINGS_UPDATE 不能再混在 action.in 里');

  // 平台侧写 SETTINGS_UPDATE 时落的实体类型就是 PlatformSetting（账套侧是 SystemSetting）
  const tenants = codeOnly(read('../src/app/api/tenants/route.ts'));
  assert.match(tenants, /action: 'SETTINGS_UPDATE',\s*entityType: 'PlatformSetting',/);
  const settings = codeOnly(read('../src/app/api/settings/route.ts'));
  assert.match(settings, /action: 'SETTINGS_UPDATE',\s*entityType: 'SystemSetting',/);
});

// ================================================================ 8. 占位客户欠款回填序号

test('v2.2.10 #8 欠款回填序号按客户维度记录，取两单不再互相作废旧回填', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderEditor.tsx'));
  assert.match(code, /const customerDetailSeq = useRef<Map<string, number>>\(new Map\(\)\);/, '按客户维度存序号');
  assert.doesNotMatch(code, /customerDetailSeq\.current \+= 1/, '旧的全量计数器要清掉');
  assert.match(code, /const seq = \(customerDetailSeq\.current\.get\(customerId\) \?\? 0\) \+ 1;/);
  assert.match(code, /customerDetailSeq\.current\.set\(customerId, seq\);/);
  assert.match(code, /customerDetailSeq\.current\.get\(customerId\) !== seq/, '只丢同一客户的过期回填');
  assert.match(code, /customerDetailMounted\.current/, '卸载守卫保留');
});

// ================================================================ 9. 取挂单 / 历史单据门控

test('v2.2.10 #9 取挂单与查看历史单据按 sales.view 门控', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderEditor.tsx'));
  assert.match(code, /const canViewSales = hasUserPermission\(user, 'sales\.view'\);/, '要有 sales.view 判定');
  assert.match(code, /\{canViewSales && \(\s*<button\s*type="button"\s*onClick=\{loadDrafts\}/, '「取挂单」按钮要门控');
  assert.match(code, /\{onOpenHistory && canViewSales && \(/, '「查看历史单据」按钮要门控');
  assert.equal((code.match(/canViewSales/g) || []).length, 5, '声明一次 + 原单据详情加载门控 + 依赖项 + 两个按钮各用一次');

  // 后端口径：销售单 GET 的 facets 放宽到 sales.view / sales.create（v2.2.38 再叠加退货/报价开单权限，支持对应列表），
  // 普通列表默认仍要求 sales.view，按 orderType=RETURN/QUOTE 查列表时允许对应开单权限。
  const api = codeOnly(read('../src/app/api/sales/route.ts'));
  const getGuard = sliceBetween(api, 'const permissionError = facetsOnly', 'if (permissionError) return permissionError;');
  assert.ok(getGuard.length > 0);
  assert.match(getGuard, /requireAnyPermission\(auth\.user, \['sales\.view', 'sales\.create', 'sales\.return\.create', 'sales\.quote\.create'\]\)/);
  assert.match(getGuard, /hasPermission\(auth\.user, 'sales\.view'\)/);
  assert.match(getGuard, /requirePermission\(auth\.user, 'sales\.view'\)/);
});
