// v2.2.02 回归：本批 9 项里的服务端 / 桌面端部分（第 1–3 项）
//
// 1. `order-search-cache.ts` 的 `OrderIndexStore.refresh()` 补齐与 `search-cache.ts` 一致的全量重载判定：
//    空索引、指纹水位回退（全量备份导入 / 初始化回填）、行数变多但 updated_at 没前进（补录旧单）
//    三种情形下增量路径一条都读不到，必须全量重载。
// 2. `SuperAdminWorkspace.tsx` 的 `openTenantUsers` / `closeTenantUsersModal` 都要清空 `tenantUsers`。
// 3. `FinanceOrderManager.tsx` 的 `openUnpaidPicker` / `closeUnpaidPicker` 都要清空 `unpaidDocs`。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { OrderIndexStore, type OrderIndexLoader, type SalesOrderIndexEntry } from '../src/lib/order-search-cache';

// ---------------------------------------------------------------------------------------------
// 可控的假加载器：行集合与 updated_at 都由测试直接改，用来模拟备份导入 / 补录旧单
// ---------------------------------------------------------------------------------------------

interface FakeRow { id: string; updatedAt: number }

function fakeLoader(initial: FakeRow[]) {
  const rows = new Map(initial.map((row) => [row.id, { ...row }]));
  const calls = { fingerprint: 0, all: 0, since: 0, byIds: 0 };
  const build = (row: FakeRow) => ({ id: row.id, updatedAt: row.updatedAt } as unknown as SalesOrderIndexEntry);

  const loader: OrderIndexLoader<SalesOrderIndexEntry> = {
    fingerprint: async () => {
      calls.fingerprint += 1;
      let max = 0;
      for (const row of rows.values()) max = Math.max(max, row.updatedAt);
      return { maxUpdatedAt: max, count: rows.size, itemCount: rows.size };
    },
    loadAll: async () => {
      calls.all += 1;
      return Array.from(rows.values()).map(build);
    },
    loadSince: async (since: number) => {
      calls.since += 1;
      return Array.from(rows.values()).filter((row) => row.updatedAt >= since).map(build);
    },
    loadByIds: async (ids: readonly string[]) => {
      calls.byIds += 1;
      return ids.filter((id) => rows.has(id)).map((id) => build(rows.get(id)!));
    },
  };

  return { loader, rows, calls };
}

const updatedAtOf = (store: OrderIndexStore<SalesOrderIndexEntry>, id: string) =>
  (store.get(id) as unknown as FakeRow | undefined)?.updatedAt;

test('v2.2.02 #1 空索引迎来第一批单据时必须全量重载（旧判定永远补不上）', async () => {
  const fake = fakeLoader([]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });

  await store.ensure();
  assert.equal(store.size, 0);
  assert.equal(fake.calls.all, 1);

  // 空账套开出第一单：count 0 → 1，水位 0 → 5000。
  // 旧代码：parentChanged 为真且水位仍是 0，`loadSince` 压根不发（只在 maxUpdatedAt > 0 时才查），
  // 于是 count 记成 1、索引里一行都没有——按单号/客户搜这一单永远是空。
  fake.rows.set('a', { id: 'a', updatedAt: 5000 });
  await store.ensure();

  assert.equal(fake.calls.all, 2, '空索引 + 已有行 → 走全量重载');
  assert.equal(store.size, 1, '第一单必须真的进索引');
  assert.equal(updatedAtOf(store, 'a'), 5000);
});

test('v2.2.02 #1 指纹水位比索引更旧（全量备份导入 / 回填旧时间戳）时必须全量重载', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 5000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });
  await store.ensure();
  assert.equal(store.size, 1);

  // 导入一份备份：行数变多（1 → 2），但最大 updated_at 比当前水位 5000 更旧（1500）。
  // 旧代码只看行数是否减少，增量按 `updated_at >= 5000` 读不到这些行 → 索引继续拿旧内容。
  fake.rows.clear();
  fake.rows.set('a', { id: 'a', updatedAt: 1000 });
  fake.rows.set('b', { id: 'b', updatedAt: 1500 });
  await store.ensure();

  assert.equal(fake.calls.all, 2, '水位回退 → 全量重载');
  assert.equal(store.size, 2);
  assert.equal(updatedAtOf(store, 'a'), 1000, '索引内容必须换成库里的新版（旧时间戳也算新版）');
  assert.equal(updatedAtOf(store, 'b'), 1500);
});

test('v2.2.02 #1 行数变多但最大 updated_at 没前进（补录旧单）时必须全量重载', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 5000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });
  await store.ensure();
  assert.equal(store.size, 1);

  // 补录一张 12-10 的旧单：行数 1 → 2，最大 updated_at 仍是 5000。
  // `gte 水位` 在「等于水位」时按说读得到，但旧代码这条分支根本不发请求（要严格大于才发）。
  fake.rows.set('b', { id: 'b', updatedAt: 3000 });
  await store.ensure();

  assert.equal(fake.calls.all, 2, '行数变多 + 水位没前进 → 全量重载');
  assert.equal(store.size, 2, '补录的旧单必须进索引');
  assert.equal(updatedAtOf(store, 'b'), 3000);
});

test('v2.2.02 #1 正常新增（updated_at 前进）仍走增量，不回到全表解密', async () => {
  const fake = fakeLoader([{ id: 'a', updatedAt: 1000 }]);
  const store = new OrderIndexStore<SalesOrderIndexEntry>({ loader: fake.loader });
  await store.ensure();

  fake.rows.set('b', { id: 'b', updatedAt: 2000 });
  await store.ensure();

  assert.equal(fake.calls.all, 1, '新行带更新的时间戳 → 增量即可，全表只读一次');
  assert.equal(fake.calls.since, 1);
  assert.equal(store.size, 2);
});

// ---------------------------------------------------------------------------------------------
// 前端 state 复位：源码断言（切换主账号 / 切换往来方时不能残留上一家的列表）
// ---------------------------------------------------------------------------------------------

const read = (rel: string) => readFileSync(new URL(rel, import.meta.url), 'utf8');

function functionBody(source: string, signature: string, endMarker: string) {
  const from = source.indexOf(signature);
  assert.ok(from >= 0, `源码里找不到：${signature}`);
  const to = source.indexOf(endMarker, from + signature.length);
  assert.ok(to > from, `源码里找不到 ${signature} 的结束标记：${endMarker}`);
  return source.slice(from, to);
}

test('v2.2.02 #2 主账号用户弹窗：打开与关闭都清空 tenantUsers', () => {
  const source = read('../src/components/SuperAdminWorkspace.tsx');

  const open = functionBody(source, 'async function openTenantUsers(', 'function closeTenantUsersModal(');
  const clearAt = open.indexOf('setTenantUsers([]);');
  assert.ok(clearAt >= 0, 'openTenantUsers 缺 setTenantUsers([])');
  assert.ok(clearAt < open.indexOf("setLoadingUsers(true);"), '先清空上一个主账号的成员，再进入加载态');

  const close = functionBody(source, 'function closeTenantUsersModal()', 'async function handleForceResetPassword(');
  assert.match(close, /setTenantUsers\(\[\]\);/, 'closeTenantUsersModal 也要清空成员列表');
  assert.ok(close.indexOf('setTenantUsers([]);') < close.indexOf('setInspectTenant(null);'), '清空成员在关闭弹窗之前');
});

test('v2.2.02 #3 待核销单据弹窗：打开与关闭都清空 unpaidDocs', () => {
  const source = read('../src/components/modules/FinanceOrderManager.tsx');

  const open = functionBody(source, 'async function openUnpaidPicker()', 'async function fetchUnpaidDocs(');
  const clearAt = open.indexOf('setUnpaidDocs([]);');
  assert.ok(clearAt >= 0, 'openUnpaidPicker 缺 setUnpaidDocs([])');
  assert.ok(clearAt < open.indexOf('await fetchUnpaidDocs('), '先清空上一个往来方的单据，再发请求');

  const close = functionBody(source, 'function closeUnpaidPicker()', 'function syncPayAmountFromAllocs(');
  assert.match(close, /setUnpaidDocs\(\[\]\);/, 'closeUnpaidPicker 也要清空单据列表');
});
