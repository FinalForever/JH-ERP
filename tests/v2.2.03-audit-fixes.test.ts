// v2.2.03 回归：本批 9 项里的服务端 / Web 前端部分（第 3–6 项）
//
// 3. `search-cache.ts`：后台全量校正参照 `OrderIndexStore.scheduleBackgroundReload()` 加
//    `generation` + `backgroundReload`：前台提交与 `invalidateSearchCache` 递增 generation，
//    后台快照只在 generation 未变且缓存仍是同一份 state 时提交，同一时刻只跑一个。
// 4. `InventoryView.tsx`：切标签（logs / alerts）、从盘点单返回流水及 `/api/inventory` 请求前
//    同步清空 items / total / totalPages。
// 5. `QuickPriceModal.tsx`：切换客户时作废在途查价并清空 items / error / hasQueried / loading；
//    `if (!open)` 清理 effect 同步清空 items / error / hasQueried。
// 6. `ReconciliationView.tsx`：切 kind 时同步清空 allParties；档案下拉请求补 AbortController +
//    cancelled 标志，cleanup 中 abort。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { invalidateSearchCache } from '../src/lib/search-cache';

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

// ================================================================ 3. search-cache 后台校正代次

test('v2.2.03 #3 invalidateSearchCache 递增被清理 state 的 generation 并摘除条目', () => {
  type AnyState = { generation?: number };
  const holder = (globalThis as unknown as {
    __jhErpSearchCache?: {
      productCaches: Map<string, AnyState>;
      customerCaches: Map<string, AnyState>;
      supplierCaches: Map<string, AnyState>;
    };
  }).__jhErpSearchCache;
  assert.ok(holder, '缓存注册表挂在 globalThis.__jhErpSearchCache 上');

  const schema = 'jh_t_v2203_invalidate_generation';
  const makeState = (generation: number) => ({
    rows: new Map(), maxUpdatedAt: 0, count: 0, loadedAt: 0, refreshing: null, generation, backgroundReload: null,
  });
  const product = makeState(3);
  const customer = makeState(4);
  const supplier = makeState(5);
  holder.productCaches.set(schema, product);
  holder.customerCaches.set(schema, customer);
  holder.supplierCaches.set(schema, supplier);

  invalidateSearchCache(schema);

  assert.equal(product.generation, 4, '按 schema 清理时商品 state 的 generation 必须递增（在途后台快照作废）');
  assert.equal(customer.generation, 5);
  assert.equal(supplier.generation, 6);
  assert.equal(holder.productCaches.has(schema), false, '条目本身也要摘除');
  assert.equal(holder.customerCaches.has(schema), false);
  assert.equal(holder.supplierCaches.has(schema), false);

  // 全量清理（不传 schema）同样递增仍留在表里的 state
  const globalSchema = 'jh_t_v2203_invalidate_generation_all';
  const remaining = makeState(7);
  holder.productCaches.set(globalSchema, remaining);
  invalidateSearchCache();
  assert.equal(remaining.generation, 8, '全量 invalidate 也要递增 generation');
  assert.equal(holder.productCaches.has(globalSchema), false);
});

test('v2.2.03 #3 CacheState 增加 generation / backgroundReload，后台校正只在无在途任务时启动', () => {
  const code = codeOnly(read('../src/lib/search-cache.ts'));

  const state = sliceBetween(code, 'interface CacheState<T> {', 'interface CustomerRankCacheEntry');
  assert.match(state, /generation: number;/, 'CacheState 缺 generation');
  assert.match(state, /backgroundReload: Promise<void> \| null;/, 'CacheState 缺 backgroundReload');
  assert.match(code, /return \{ rows: new Map\(\), maxUpdatedAt: 0, count: -1, loadedAt: 0, refreshing: null, generation: 0, backgroundReload: null \};/, 'emptyState 要初始化两个新字段');

  const schedule = sliceBetween(code, 'function scheduleBackgroundReload<T>(', '\nasync function refreshProducts');
  assert.match(schedule, /if \(state\.backgroundReload\) return;/, '同一时刻只允许一个后台校正');
  assert.match(schedule, /const generation = state\.generation;/, '启动前要捕获 generation');
  assert.match(schedule, /const startWatermark = state\.maxUpdatedAt;/, '启动前要捕获水位');
  const thenBlock = sliceBetween(schedule, '.then((entries) => {', '})\n    .catch(');
  const guardAt = thenBlock.indexOf('if (generation !== state.generation || caches.get(schema) !== state) return;');
  assert.ok(guardAt >= 0, '提交前必须同时校验 generation 与 caches.get(schema) === state');
  const commit = thenBlock.slice(guardAt);
  assert.match(commit, /state\.rows = new Map\(entries\);/, '提交要更新 rows');
  assert.match(commit, /state\.maxUpdatedAt = Math\.min\(state\.maxUpdatedAt, startWatermark\);/, '水位回退到加载开始前');
  assert.match(commit, /state\.count = entries\.length;/, '提交要更新 count');
  assert.match(commit, /state\.generation \+= 1;/, '提交后递增 generation');
  assert.match(schedule, /\.finally\(\(\) => \{\s*state\.backgroundReload = null;\s*\}\);/, '.finally 要置空 backgroundReload');
});

test('v2.2.03 #3 三份索引都改走 scheduleBackgroundReload，前台提交递增 generation', () => {
  const code = codeOnly(read('../src/lib/search-cache.ts'));
  for (const [caches, mapper] of [
    ['productCaches', 'toProductEntry'],
    ['customerCaches', 'toCustomerEntry'],
    ['supplierCaches', 'toSupplierEntry'],
  ] as const) {
    // v2.2.11：后台校正改用传入的登记表（事务内的克隆副本用的是临时 Map，不排后台校正）
    const call = 'scheduleBackgroundReload(caches, schema, state, () =>';
    assert.ok(code.includes(call), `${caches} 的后台校正缺 scheduleBackgroundReload 调用`);
  }
  // 旧的「void getPrismaForSchema(...).findMany(...).then(...)」写法已移除
  assert.doesNotMatch(code, /void getPrismaForSchema\(schema\)\.(product|customer|supplier)\.findMany/, '旧的无守卫后台加载写法应已移除');
  // 三处前台提交（refreshProducts / refreshCustomers / refreshSuppliers）都以 generation 收尾；
  // v2.2.04：改成「只在真的写了缓存（changed）时」递增，无变更查询不推进代次，
  // 且水位 / 行数在代次之后提交，定期全量校正放到最后调度。
  for (const fn of ['refreshProducts', 'refreshCustomers', 'refreshSuppliers'] as const) {
    const body = sliceBetween(code, `async function ${fn}(`, '\nasync function ');
    assert.match(
      body,
      /if \(changed\) state\.generation \+= 1;\s*state\.maxUpdatedAt = fp\.m;\s*state\.count = fp\.c;/,
      `${fn} 的前台提交：只在 changed 时递增 generation，之后再提交水位与行数`,
    );
  }
  // 4 处 state.generation += 1：3 处前台提交（changed 守卫）+ 1 处后台提交
  assert.equal(count(code, /state\.generation \+= 1;/g), 4, 'generation 递增点应为 3 处前台 + 1 处后台');
});

// ================================================================ 4. InventoryView 切换清空

test('v2.2.03 #4 InventoryView：切标签 / 返回流水 / 发起 /api/inventory 请求前清空列表与分页', () => {
  const code = codeOnly(read('../src/components/modules/InventoryView.tsx'));

  const loadData = sliceBetween(code, 'const loadData = useCallback(async () => {', 'useEffect(() => {\n    loadData();');
  const fetchAt = loadData.indexOf('const res = await fetchJson<{ items?: Array<Record<string, unknown>>');
  assert.ok(fetchAt > 0, '找不到 /api/inventory 请求');
  const beforeFetch = loadData.slice(0, fetchAt);
  const detailReturnAt = beforeFetch.indexOf("if (tab === 'stocktake-detail') return;");
  assert.ok(detailReturnAt >= 0, '找不到 stocktake-detail 早退');
  for (const call of ['setItems([]);', 'setTotal(0);', 'setTotalPages(1);']) {
    const at = beforeFetch.indexOf(call, detailReturnAt);
    assert.ok(at > detailReturnAt && at < fetchAt, `发起 /api/inventory 请求前缺 ${call}`);
  }

  // 标签按钮：切到另一个标签时先清空再 setTab
  const tabBar = sliceBetween(code, "{([\n          ['logs', '库存变动流水'],", '{stocktakeDetail && (');
  const tabOnClick = sliceBetween(tabBar, 'onClick={() => {', '}}');
  assert.match(tabOnClick, /if \(k !== tab\) \{\s*setItems\(\[\]\);\s*setTotal\(0\);\s*setTotalPages\(1\);\s*\}/, '切标签时要先同步清空列表/总数/分页');
  assert.ok(tabOnClick.indexOf('setItems([]);') < tabOnClick.indexOf('setTab(k);'), '清空必须发生在 setTab 之前');

  // 从盘点单「返回库存流水」按钮
  assert.match(
    code,
    /onClick=\{\(\) => \{ setItems\(\[\]\); setTotal\(0\); setTotalPages\(1\); setTab\('logs'\); setPage\(1\); \}\}/,
    '从盘点单返回库存流水时要同步清空列表/总数/分页并重置页码',
  );
});

// ================================================================ 5. QuickPriceModal 切客户 / 关闭清空

test('v2.2.03 #5 QuickPriceModal：切客户作废在途查价并清空结果，关闭时也清空结果/错误/已查标记', () => {
  const code = codeOnly(read('../src/components/QuickPriceModal.tsx'));

  const closeEffect = sliceBetween(code, 'useEffect(() => {\n    if (open) return;', 'useEffect(() => () => {');
  assert.match(closeEffect, /searchSeq\.current \+= 1;/, '关闭仍要作废序号');
  assert.match(closeEffect, /searchAbortRef\.current\?\.abort\(\);/, '关闭仍要 abort 在途请求');
  for (const call of ['setItems([]);', "setError('');", 'setHasQueried(false);', 'setLoading(false);']) {
    assert.ok(closeEffect.includes(call), `if (!open) 清理 effect 缺 ${call}`);
  }

  const select = sliceBetween(code, 'value={customerId}', '</select>');
  const onChange = sliceBetween(select, 'onChange={(e) => {', '}}\n            className');
  for (const part of [
    'setCustomerId(e.target.value);',
    'searchSeq.current += 1;',
    'searchAbortRef.current?.abort();',
    'searchAbortRef.current = null;',
    'setItems([]);',
    "setError('');",
    'setHasQueried(false);',
    'setLoading(false);',
  ]) {
    assert.ok(onChange.includes(part), `客户下拉 onChange 缺 ${part}`);
  }
  assert.ok(
    onChange.indexOf('searchSeq.current += 1;') < onChange.indexOf('setItems([]);'),
    '先作废序号/中止请求，再清空旧结果',
  );
});

// ================================================================ 6. ReconciliationView 档案下拉请求

test('v2.2.03 #6 ReconciliationView：切 kind 清空 allParties，档案请求带 abort + cancelled', () => {
  const code = codeOnly(read('../src/components/modules/ReconciliationView.tsx'));

  const kindEffect = sliceBetween(code, '}, [kind, appliedFilters, page, pageSize]);', '}, [kind]);');
  assert.match(kindEffect, /setAllParties\(\[\]\);/, '切 kind 时必须同步清空往来方下拉');

  const archiveEffect = sliceBetween(code, 'if (selectedPartyId && canViewPartyArchive) {', '}, [selectedPartyId, isCustomer, canViewPartyArchive]);');
  assert.match(archiveEffect, /const controller = new AbortController\(\);/, '缺 AbortController');
  assert.match(archiveEffect, /let cancelled = false;/, '缺 cancelled 标志');
  assert.match(archiveEffect, /fetch\(endpoint, \{ signal: controller\.signal \}\)/, 'fetch 要带 signal');
  const setAt = archiveEffect.indexOf('setAllParties((d.items || []).map(');
  const cancelCheckAt = archiveEffect.lastIndexOf('if (cancelled) return;', setAt);
  assert.ok(cancelCheckAt > 0 && cancelCheckAt < setAt, '写 allParties 前必须判 cancelled');
  const cleanup = sliceBetween(archiveEffect, 'return () => {', '};');
  assert.match(cleanup, /cancelled = true;/, 'cleanup 要置 cancelled');
  assert.match(cleanup, /controller\.abort\(\);/, 'cleanup 要 abort 在途请求');
  assert.ok(archiveEffect.indexOf('return () => {') > archiveEffect.indexOf('fetch(endpoint'), 'cleanup 必须是 fetch 之后的 effect 返回值');
});
