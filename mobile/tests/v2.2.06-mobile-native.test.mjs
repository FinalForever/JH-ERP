// v2.2.06 移动端回归：本批第 2、3 项（编辑页请求权限闸门与网页同款开单的商品搜索竞态）
//
// 2. `mobile/app/src/pages/SalesEditor.tsx`：
//    - 三个拉取 useEffect 开头统一校验 `canAccessEditor`
//      （`editId ? can('sales.edit') && can('sales.view') : allowedTypes.length > 0`），没权限就不发请求；
//    - 拉取默认零售客户（`GET /api/customers`）前再校验 `customers.view`；
//    - 渲染前的「权限不足」判定与闸门同口径（改单要 sales.edit + sales.view，否则停在 Loading 页）。
// 3. `mobile/app/src/components/WebEntry.tsx`：
//    - 补卸载 cleanup：清 `timer.current`、递增 `seq.current`、清 `pendingPick`；
//    - `search()` 在 220ms 防抖之前同步清空 `suggestions` 并置 `searching`（旧写法候选要等回调才换）；
//    - `Enter` 分支：空输入不选、仍在防抖 / 搜索中不选旧候选，改为立即发一次搜索，
//      结果回来后在 `runSearch` 里落到第一项（多规格仍先展开规格）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

function sliceBetween(source, start, end) {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

const count = (source, pattern) => (source.match(pattern) || []).length;

const salesEditor = '../app/src/pages/SalesEditor.tsx';
const webEntry = '../app/src/components/WebEntry.tsx';

// ================================================================ 2. 移动端销售编辑页的权限闸门

test('v2.2.06 #2 SalesEditor 三个拉取 effect 都先校验 canAccessEditor', () => {
  const code = codeOnly(read(salesEditor));

  assert.match(
    code,
    /const canAccessEditor = editId \? can\('sales\.edit'\) && can\('sales\.view'\) : allowedTypes\.length > 0;/,
    '闸门口径：改单要 sales.edit + sales.view，新单要有任一开单权限',
  );
  assert.match(code, /const canViewCustomers = can\('customers\.view'\);/, '客户查看权限要单独取出（进依赖数组）');

  // 三个 effect：账户/业务员、默认零售客户、编辑页拉单
  const accounts = sliceBetween(code, 'useEffect(() => {\n    if (!canAccessEditor) return;', '}, [api, canAccessEditor]);');
  assert.match(accounts, /loadAccounts\(api\)/, '无权限时连账户列表都不拉');
  assert.match(accounts, /loadUsers\(api\)/, '业务员列表同样');

  assert.equal(
    count(code, /if \(!canAccessEditor\) return;/g),
    3,
    '三个拉取 effect 开头都要有闸门',
  );

  const editLoad = sliceBetween(code, 'if (!canAccessEditor) return;\n    if (!editId) return;', 'return () => { alive = false; };');
  assert.match(editLoad, /api\.get<\{ order: ExistingOrder \}>\(`\/api\/sales\/\$\{editId\}`\)/, '有权限才拉单据详情');
  assert.doesNotMatch(code, /useEffect\(\(\) => \{\s*void loadAccounts/, '旧的无闸门写法必须替换');
});

test('v2.2.06 #2 SalesEditor 默认零售客户要 customers.view', () => {
  const code = codeOnly(read(salesEditor));
  const walkIn = sliceBetween(code, "void api.get<{ items: PartyOption[] }>('/api/customers'", '}).catch(');

  const guard = code.indexOf("if (!canViewCustomers) return;");
  const fetchAt = code.indexOf("api.get<{ items: PartyOption[] }>('/api/customers'");
  assert.ok(guard >= 0 && fetchAt > guard, '拉默认零售客户之前要先判 customers.view');
  assert.ok(walkIn.includes('isDefaultWalkIn'), '仍然按 isDefaultWalkIn 挑默认客户');
});

test('v2.2.06 #2 SalesEditor 渲染前的权限不足判定与闸门同口径', () => {
  const code = codeOnly(read(salesEditor));
  assert.match(
    code,
    /if \(editId \? !\(can\('sales\.edit'\) && can\('sales\.view'\)\) : allowedTypes\.length === 0\) \{/,
    '改单缺 sales.view 也要直接显示权限不足（否则会永远停在加载中）',
  );
  // 判定必须早于 loading 分支
  const guardAt = code.indexOf("if (editId ? !(can('sales.edit') && can('sales.view'))");
  const loadingAt = code.indexOf('if (loading) return');
  assert.ok(guardAt >= 0 && loadingAt > guardAt, '权限判定要在 loading 之前');
});

// ================================================================ 3. 网页同款开单：搜索竞态与卸载清理

test('v2.2.06 #3 WebEntry 卸载时清防抖定时器并作废在途请求', () => {
  const code = codeOnly(read(webEntry));

  assert.match(code, /const pendingPick = useRef<\{ key: string; text: string \} \| null>\(null\);/, '待确认的首选要落 ref');
  const cleanup = sliceBetween(code, 'useEffect(() => () => {', '}, []);');
  assert.match(cleanup, /if \(timer\.current\) \{ window\.clearTimeout\(timer\.current\); timer\.current = null; \}/, '清掉在途防抖');
  assert.match(cleanup, /seq\.current \+= 1;/, '递增序号作废在途请求');
  assert.match(cleanup, /pendingPick\.current = null;/, '清掉待确认的首选');
});

test('v2.2.06 #3 search 在防抖之前同步清空候选并置 searching', () => {
  const code = codeOnly(read(webEntry));
  const search = sliceBetween(code, 'function search(key: string, text: string) {', 'async function runSearch(');

  const clearAt = search.indexOf('setSuggestions([]);');
  const searchingAt = search.indexOf('setSearching(true);');
  const pendingAt = search.indexOf('pendingPick.current = null;');
  const timerAt = search.indexOf('timer.current = window.setTimeout(');
  assert.ok(clearAt >= 0, '防抖开始就要清掉上一轮候选');
  assert.ok(searchingAt > clearAt, '并置为搜索中');
  assert.ok(pendingAt >= 0 && pendingAt < timerAt, '新一轮搜索要清掉上一轮的待确认首选');
  assert.ok(timerAt > searchingAt, '清空与置位都要在 220ms 定时器之前同步完成');
  // v2.2.07：关键词统一 trim 成 keyword，回调一触发就把 timer.current 置空
  assert.match(
    search,
    /window\.setTimeout\(\(\) => \{[\s\S]*?timer\.current = null;[\s\S]*?void runSearch\(key, keyword, id\);\s*\}, keyword \? 220 : 0\);/,
    '定时器只负责触发 runSearch',
  );
  // 旧写法：定时器回调里才 setSearching / setSuggestions
  assert.doesNotMatch(search, /setTimeout\(async \(\) => \{\s*setSearching\(true\);/, '旧的延迟置位写法必须替换');
});

test('v2.2.06 #3 Enter 分支：空输入与搜索中都不选旧候选，改为立即搜索后确认', () => {
  const code = codeOnly(read(webEntry));
  // v2.2.08：onBlur 改走 blurTimer 托管（不再是一条内联 setTimeout），切片终点改用 onBlur 入口
  const enter = sliceBetween(code, "if (e.key !== 'Enter') return;", 'onBlur={() =>');

  assert.match(enter, /if \(!text\) return;/, '空输入不猜着选第一项');
  const searchingBranch = sliceBetween(enter, 'if (searching) {', 'if (first) pickFirst(key, first);');
  assert.match(searchingBranch, /pendingPick\.current = \{ key, text \};/, '记下待确认的首选');
  assert.match(searchingBranch, /if \(timer\.current\) flushSearch\(key, text\);/, '还在防抖就直接发出去');
  assert.doesNotMatch(enter, /suggestions\[0\]\) \{[\s\S]*choose\(/, '搜索中不能再直接 choose suggestions[0]');
  assert.match(enter, /if \(first\) pickFirst\(key, first\);/, '已搜完才落到第一项');

  const flush = sliceBetween(code, 'function flushSearch(key: string, text: string) {', 'async function byBarcode(');
  assert.match(flush, /if \(timer\.current\) \{ window\.clearTimeout\(timer\.current\); timer\.current = null; \}/, '取消还没发出的防抖');
  assert.match(flush, /const id = \+\+seq\.current;/, '递增序号');
  assert.match(flush, /setSuggestions\(\[\]\);/, '清空旧候选');
  assert.match(flush, /void runSearch\(key, text, id\);/, '立即发起这次搜索');
});

test('v2.2.06 #3 runSearch 回来时按 pendingPick 确认第一项（多规格先展开规格）', () => {
  const code = codeOnly(read(webEntry));
  const run = sliceBetween(code, 'async function runSearch(', 'function closeSearch(');

  assert.match(run, /const items = data\.items \|\| \[\];/, '结果做空数组兜底');
  assert.match(run, /if \(pending && pending\.key === key && pending\.text === text\) \{/, '只认同一行、同一输入');
  assert.match(run, /if \(items\[0\]\) pickFirst\(key, items\[0\]\);/, '结果回来后才确认第一项');
  assert.match(run, /if \(id !== seq\.current\) return;/, '过期响应丢弃');
  assert.match(run, /setSuggestError\(err\);/, 'v2.2.02 的错误态保留');

  const pick = sliceBetween(code, 'function pickFirst(key: string, product: LineProduct) {', 'function flushSearch(');
  assert.match(pick, /if \(product\.hasMultiSpec\) \{/, '多规格仍走规格分支');
  assert.match(pick, /if \(active\.length === 0\) \{ toast\('该多规格商品暂无可用规格'\); return; \}/, '规格全停用只提示');
  assert.match(pick, /setVariantOf\(product\.id\);/, '展开该商品的规格');
  assert.match(pick, /choose\(key, product, null\);/, '单规格直接选');
});
