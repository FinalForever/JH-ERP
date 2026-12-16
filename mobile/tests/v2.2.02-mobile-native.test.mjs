// v2.2.02 移动端回归：本批 9 项里的移动端部分（第 4–9 项）
//
// 4. `DocumentActions.tsx` 用 `activeTemplateIdRef` 追踪当前模板，`generate` 等帧后与写预览前都校验，
//    换了模板就丢弃这一份结果并把 key 从 jobs 里摘掉。
// 5. `ui.tsx` 的 `usePagedList`：reset 时同步清空 items / total / page / totalPages / extra。
// 6. `Finance.tsx` 收付款编辑页：待核销单据加载失败保留 `unpaidError` 并给重试，不再折成「没有未结清的单据」。
// 7. `erp-mobile-bridge.js`：非 uploads / URL 解析失败的分支也要清掉 `jhMobileImageSource` 标记。
// 8. `Finance.tsx` 对账：`ReconciliationPage` 的 Tab 与 `ReconciliationDetailPage` 都要 `finance.view` 门控。
// 9. `Parties.tsx` / `Products.tsx` / `WebEntry.tsx`：局部错误态 + 重试，不再把错误折叠成空数组；
//    `Products.tsx` 详情补 `loadSeq` 序号守卫。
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

test('v2.2.02 #4 DocumentActions：换模板后在途生成作废，不把旧模板画面写进新模板 key', () => {
  const code = codeOnly(read('../app/src/components/DocumentActions.tsx'));

  assert.match(code, /const activeTemplateIdRef = useRef\(''\);/, '缺 activeTemplateIdRef');
  assert.match(code, /activeTemplateIdRef\.current = template\?\.id \|\| '';/, '每次渲染都要同步当前模板 id');

  const generate = sliceBetween(code, 'const generate = useCallback(', 'useEffect(() => {\n    if (!open || !template');
  // 写入前校验：write 里除了代次，还要比对当前渲染的模板
  // v2.2.03：模板不一致时统一走 clearStaleLoading()（同时摘掉 jobs 与 loading 预览）
  const write = sliceBetween(generate, 'const write = (next: PreviewState) => {', '};');
  assert.match(write, /if \(activeTemplateIdRef\.current !== target\.id\) \{\s*clearStaleLoading\(\);\s*return;\s*\}/, 'write 缺模板校验');
  assert.match(write, /if \(gen !== contextGen\.current\) return;/, 'write 缺代次校验');
  const helper = sliceBetween(generate, 'const clearStaleLoading = () => {', 'const job = (async () => {');
  assert.match(helper, /delete jobs\.current\[key\];/, 'clearStaleLoading 必须从 jobs 摘掉');

  // 等帧之后、读 shareRef 之前校验，并清理在途状态
  const waitAt = generate.indexOf('await waitForRender();');
  const checkAt = generate.indexOf('if (activeTemplateIdRef.current !== target.id)', waitAt);
  const refAt = generate.indexOf('const element = shareRef.current;');
  assert.ok(waitAt > 0 && checkAt > waitAt, 'await waitForRender() 之后必须校验模板');
  assert.ok(checkAt < refAt, '校验必须在读 shareRef.current 之前');
  const abortBlock = generate.slice(checkAt, refAt);
  assert.match(abortBlock, /clearStaleLoading\(\);/, '放弃的生成必须清掉在途状态（否则切回来永久卡「正在生成」）');
  assert.match(abortBlock, /return;/, '不一致时直接中止');
});

test('v2.2.02 #5 usePagedList：reset 时同步清空 items/total/page/totalPages/extra', () => {
  const code = codeOnly(read('../app/src/components/ui.tsx'));
  const paged = sliceBetween(code, 'export function usePagedList', 'export function LoadMore(');
  const fetchPage = sliceBetween(paged, 'const fetchPage = useCallback(', 'const reload = useCallback(');

  const resetAt = fetchPage.indexOf('if (reset) {');
  const tryAt = fetchPage.indexOf('try {');
  assert.ok(resetAt > 0 && resetAt < tryAt, 'reset 的清空必须在发请求之前');
  const resetBlock = fetchPage.slice(resetAt, tryAt);
  for (const call of ['setItems([]);', 'setTotal(0);', 'setPage(0);', 'setTotalPages(1);', 'setExtra(null);']) {
    assert.ok(resetBlock.includes(call), `reset 分支缺 ${call}`);
  }
  // 依赖变更的 effect 不再只清 items（清空已移到 fetchPage，两条路径共用）
  assert.match(paged, /useEffect\(\(\) => \{ void fetchPage\(1, true\); \}, deps\);/);
  assert.doesNotMatch(paged, /useEffect\(\(\) => \{ setItems\(\[\]\); void fetchPage\(1, true\); \}, deps\);/);
});

test('v2.2.02 #6 收付款编辑页：待核销单据加载失败保留错误态并可重试', () => {
  const code = codeOnly(read('../app/src/pages/Finance.tsx'));
  const editor = sliceBetween(code, 'export function FinanceOrderEditorPage()', 'export function DailyFinancePage()');

  assert.match(editor, /const \[unpaidError, setUnpaidError\] = useState<unknown>\(null\);/, '缺 unpaidError 状态');
  const loadUnpaid = sliceBetween(editor, 'const loadUnpaid = useCallback(', 'useEffect(() => { void loadUnpaid(); }, [loadUnpaid]);');
  assert.match(loadUnpaid, /catch \(err\) \{[\s\S]*setUnpaidError\(err\);/, 'catch 里必须保留错误');
  assert.doesNotMatch(loadUnpaid, /catch \(\) \{/, '不能再吞掉错误');
  // 卡片里渲染 ErrorBox + 重试；失败时不再显示「没有未结清的单据」
  const card = sliceBetween(editor, '按单核销 <small>', 'section>');
  assert.match(card, /<ErrorBox error=\{unpaidError\} onRetry=\{loadUnpaid\} \/>/, '按单核销卡片缺错误与重试入口');
  assert.match(card, /orders\.length === 0 \? \(unpaidError \? null : <div className="empty">没有未结清的单据<\/div>\)/, '有错误时不能再说「没有未结清的单据」');
});

test('v2.2.02 #7 图片桥接：非 uploads 分支也清掉来源标记', () => {
  const bridge = codeOnly(read('../www/erp-mobile-bridge.js'));
  const process = sliceBetween(bridge, 'function processImage(image, value) {', 'if (imageSrcDescriptor && imageSrcDescriptor.get');

  // v2.2.03：外部非 uploads / 解析失败分支同时清掉 internalImageSrc（桥接自己写入的值在入口放行）
  assert.match(process, /catch \(e\) \{ delete image\.dataset\.jhMobileImageSource; internalImageSrc\.delete\(image\); return false; \}/, 'URL 解析失败分支缺清理');
  const nonUploads = sliceBetween(process, 'if (target.origin !== window.location.origin', 'if (image.dataset.jhMobileImageSource === target.href)');
  assert.match(nonUploads, /delete image\.dataset\.jhMobileImageSource;/, '非 uploads 分支缺清理');
  const deleteAt = nonUploads.indexOf('delete image.dataset.jhMobileImageSource;');
  assert.ok(deleteAt < nonUploads.indexOf('return false;'), '先清标记再 return false');
});

test('v2.2.02 #8 对账页：Tab 与详情页都接上 finance.view 门控', () => {
  const code = codeOnly(read('../app/src/pages/Finance.tsx'));

  const listPage = sliceBetween(code, 'export function ReconciliationPage()', 'export function ReconciliationDetailPage()');
  assert.match(listPage, /const canViewFinance = can\('finance\.view'\);/, '列表页缺 finance.view 判定');
  assert.match(listPage, /canViewFinance && can\('sensitive\.customerDebt'\)/, '客户对账 Tab 要两个权限同时成立');
  assert.match(listPage, /canViewFinance && can\('sensitive\.supplierDebt'\)/, '供应商对账 Tab 要两个权限同时成立');

  const detail = sliceBetween(code, 'export function ReconciliationDetailPage()');
  assert.match(detail, /const canViewFinance = can\('finance\.view'\);/);
  assert.match(detail, /const canSeeDebt = can\(kind === 'CUSTOMER' \? 'sensitive\.customerDebt' : 'sensitive\.supplierDebt'\);/);
  assert.match(detail, /const allowed = canViewFinance && canSeeDebt;/, '缺统一的 allowed 判定');
  const load = sliceBetween(detail, 'const load = useCallback(', 'useEffect(() => { void load(); }, [load]);');
  const guardAt = load.indexOf('if (!allowed) return;');
  const requestAt = load.indexOf("api.get<");
  assert.ok(guardAt > 0 && guardAt < requestAt, '无权限时不发请求');
  assert.match(detail, /!allowed \? <div className="empty">权限不足<\/div> : null/, '缺无权限提示');
  assert.match(detail, /right=\{allowed && data && can\('finance\.export'\)/, '导出入口也要 allowed');
});

test('v2.2.02 #9 客户详情：最近单据加载失败保留错误态并可重试', () => {
  const code = codeOnly(read('../app/src/pages/Parties.tsx'));
  const detail = sliceBetween(code, 'export function CustomerDetailPage()', 'export function CustomerEditorPage()');

  assert.match(detail, /const \[ordersError, setOrdersError\] = useState<unknown>\(null\);/, '缺 ordersError 状态');
  assert.match(detail, /setOrders\(\[\]\);\s*setOrdersError\(err\);/, 'catch 里既要清列表也要记错误');
  assert.doesNotMatch(detail, /catch\(\(\) => \{ if \(seq === loadSeq\.current\) setOrders\(\[\]\); \}\)/, '旧的吞错写法要换掉');
  const card = sliceBetween(detail, '最近单据', '</section>');
  assert.match(card, /<ErrorBox error=\{ordersError\} onRetry=\{load\} \/>/, '最近单据卡缺错误与重试');
  assert.match(card, /ordersError \? null : <div className="empty">暂无单据<\/div>/, '有错误时不能再说「暂无单据」');
});

test('v2.2.02 #9 商品详情：库存流水错误态 + loadSeq 序号守卫', () => {
  const code = codeOnly(read('../app/src/pages/Products.tsx'));
  const detail = sliceBetween(code, 'export function ProductDetailPage()');

  assert.match(detail, /const \[logsError, setLogsError\] = useState<unknown>\(null\);/, '缺 logsError 状态');
  assert.match(detail, /const loadSeq = useRef\(0\);/, '缺 loadSeq 序号');
  assert.match(detail, /const seq = \+\+loadSeq\.current;/, 'load 入口要取序号');
  assert.match(detail, /setLogs\(\[\]\);\s*\n\s*setLogsError\(err\);/, 'catch 里既要清列表也要记错误');
  assert.match(detail, /if \(seq !== loadSeq\.current\) return;/, '响应回来要校验序号');
  const card = sliceBetween(detail, '库存流水 <small>', '</section>');
  assert.match(card, /<ErrorBox error=\{logsError\} onRetry=\{load\} \/>/, '库存流水卡缺错误与重试');
  assert.match(card, /logsError \? null : <div className="empty">暂无库存流水或无查看权限<\/div>/, '有错误时不能再说「暂无库存流水」');
});

test('v2.2.02 #9 网页同款开单：客户/供应商下拉与商品联想都保留错误态并可重试', () => {
  const code = codeOnly(read('../app/src/components/WebEntry.tsx'));

  const combo = sliceBetween(code, 'export function WebPartyCombo(', 'const BLANK_PREFIX');
  assert.match(combo, /const \[error, setError\] = useState<unknown>\(null\);/, '下拉缺 error 状态');
  assert.match(combo, /setError\(err\);/, 'catch 里要记错误');
  assert.match(combo, /setRetryTick\(\(tick\) => tick \+ 1\)/, '缺重试入口');
  assert.match(combo, /!error && !loading && items\.length === 0/, '错误时不能再显示「没有匹配客户/供应商」');

  const lines = sliceBetween(code, 'export function WebLineRows(', 'function nameField(');
  assert.match(lines, /const \[suggestError, setSuggestError\] = useState<unknown>\(null\);/, '商品联想缺错误状态');
  assert.match(lines, /setSuggestError\(err\);/, 'catch 里要记错误');
  const suggest = sliceBetween(lines, 'function renderSuggestions(');
  assert.match(suggest, /data-we-suggest-error/, '联想面板缺错误块');
  assert.match(suggest, /onClick=\{\(\) => search\(key, queries\[key\] \?\? ''\)\}/, '缺重试入口');
  assert.match(suggest, /!suggestError && !searching && suggestions\.length === 0 && text/, '错误时不能再显示「没有匹配的商品」');
});
