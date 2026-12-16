// v2.1.95 移动端回归：31 项清单剩余 15 项里的移动端部分（第 9–11、13–15 项）
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (rel) => readFileSync(new URL(rel, import.meta.url), 'utf8');
const codeOnly = (source) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');
const path = (rel) => new URL(rel, import.meta.url);

const count = (source, pattern) => (source.match(pattern) || []).length;

// ================================================================ 9. 启动会话探测

test('v2.1.95 #9 refreshSession 的 401/403 分支清设置、模块缓存与原生令牌', () => {
  const src = codeOnly(read('../app/src/lib/app-context.tsx'));
  const start = src.indexOf('const refreshSession = useCallback(');
  assert.ok(start >= 0, '找不到 refreshSession');
  const body = src.slice(start, src.indexOf('useEffect(() => { void refreshSession(); }', start));
  const branch = body.indexOf('if (status === 401 || status === 403) {');
  assert.ok(branch >= 0, '找不到 401/403 分支');
  const branchBody = body.slice(branch, body.indexOf('} else {', branch));
  assert.match(branchBody, /setUser\(null\);/, '必须置空用户');
  assert.match(branchBody, /setSettings\(null\);/, '账套设置不能留给下一个登录的人');
  assert.match(branchBody, /resetSessionCaches\(\);/, '模块级缓存必须清');
  assert.match(branchBody, /bridge\(\)\?\.clearAuthContext\?\.\(\)/, '原生层令牌与图片缓存必须清');
});

// ================================================================ 10. 确认框与盘点提交

test('v2.1.95 #10 ConfirmSheet 用同步 ref 拦住同一 tick 的连点', () => {
  const src = codeOnly(read('../app/src/components/ui.tsx'));
  const start = src.indexOf('export function ConfirmSheet(');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('export function StickyBar('));
  assert.match(body, /const busyRef = useRef\(false\);/, '缺同步闩');
  assert.match(body, /if \(busyRef\.current \|\| busy\) return; onClose\(\);/, '关闭也要看 ref');
  assert.match(body, /onClick=\{async \(\) => \{\s*if \(busyRef\.current\) return;\s*busyRef\.current = true;/, '点击入口先判 ref 再上锁');
  assert.match(body, /finally \{ busyRef\.current = false; setBusy\(false\); \}/, 'finally 必须复位');
});

test('v2.1.95 #10 移动端盘点提交补防重守卫', () => {
  const src = codeOnly(read('../app/src/pages/Inventory.tsx'));
  assert.match(src, /const submitRef = useRef\(false\);/, '缺同步闩');
  const start = src.indexOf('async function submit() {');
  assert.ok(start >= 0, '找不到 submit');
  const body = src.slice(start, src.indexOf('const diffCount =', start));
  assert.match(body, /if \(submitRef\.current\) return;/, '入口必须判 ref');
  assert.match(body, /submitRef\.current = true;/, '必须同步上锁');
  assert.match(body, /finally \{\s*submitRef\.current = false;/, 'finally 必须复位');
  // 旧写法直接 setSaving(true)，同一 tick 的第二次点击照样发 POST
  assert.doesNotMatch(body, /^async function submit\(\) \{\s*setSaving\(true\);$/m);
});

// ================================================================ 11. 保存后跳转

test('v2.1.95 #11 收付款单与日常收支保存后按 finance.view 决定跳列表或回首页', () => {
  const src = codeOnly(read('../app/src/pages/Finance.tsx'));
  // 两个页面都要拿到 back()
  assert.match(src, /const \{ api, route, navigate, toast, hideAmounts, can, back \} = useApp\(\);/, '收付款单页缺 back');
  assert.match(src, /export function DailyFinanceEditorPage\(\) \{\s*const \{ api, route, navigate, toast, can, back \} = useApp\(\);/, '日常收支页缺 back');
  // 不再无条件跳需要 finance.view 的列表页
  assert.match(src, /if \(can\('finance\.view'\)\) navigate\('\/finance\/orders', \{ kind \}, \{ replace: true \}\);/, '收付款单应按权限跳转');
  assert.match(src, /if \(can\('finance\.view'\)\) navigate\('\/finance\/daily', undefined, \{ replace: true \}\);/, '日常收支应按权限跳转');
  assert.equal(count(src, /else back\('\/'\);/g), 2, '两处无权限时都应回首页');
  assert.doesNotMatch(src, /toast\(`\$\{label\}单已保存`\);\s*navigate\('\/finance\/orders'/, '旧的无条件跳转已替换');
});

// ================================================================ 13. 往来单位

test('v2.1.95 #13 SupplierEditorPage 加 alive 标志并在 id 变更时重置 loaded', () => {
  const src = codeOnly(read('../app/src/pages/Parties.tsx'));
  const start = src.indexOf('export function SupplierEditorPage()');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('async function save()', start));
  assert.match(body, /let alive = true;/, '缺 alive 标志');
  assert.match(body, /if \(!alive\) return;/g, '异步回写前必须判 alive');
  assert.match(body, /if \(alive\) setLoaded\(true\);/, '只有仍挂载时才结束 loading');
  assert.match(body, /return \(\) => \{ alive = false; \};/, '卸载时必须置 false');
  assert.match(body, /setLoaded\(false\);/, 'id 变更要重新进 loading');
  // 旧写法：卸载后异步回来仍然 setState，且 loaded 不重置，旧档案表单一直挂着
  assert.doesNotMatch(body, /finally \{\s*setLoaded\(true\);/, '旧的无条件 setLoaded(true) 已替换');
});

test('v2.1.95 #13 CustomerDetailPage 加 loadSeq 序号守卫', () => {
  const src = codeOnly(read('../app/src/pages/Parties.tsx'));
  const start = src.indexOf('export function CustomerDetailPage()');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('export function CustomerEditorPage()', start));
  assert.match(body, /const loadSeq = useRef\(0\);/, '缺序号');
  assert.match(body, /const seq = \+\+loadSeq\.current;/, '必须自增');
  assert.equal(count(body, /if \(seq !== loadSeq\.current\) return;/g) >= 3, true, '详情、单据与错误分支都要比对');
  // v2.2.02：销售单失败兜底改成「先判代次 → 清列表 → 记 ordersError」（不再把错误折成空数组）
  assert.match(body, /catch\(\(err\) => \{\s*\n\s*if \(seq !== loadSeq\.current\) return;\s*\n\s*setOrders\(\[\]\);\s*\n\s*setOrdersError\(err\);/, '销售单失败兜底也要判代次');
});

// ================================================================ 14. 单据分享预览

test('v2.1.95 #14 DocumentActions 用 contextGen 代次拦住旧单据的预览写回', () => {
  const src = codeOnly(read('../app/src/components/DocumentActions.tsx'));
  assert.match(src, /const contextGen = useRef\(0\);/, '缺代次 ref');
  assert.match(src, /useEffect\(\(\) => \{ contextGen\.current \+= 1; setPreviews\(\{\}\); jobs\.current = \{\}; \}, \[context\]\);/, 'context 变化要递增代次并清预览');
  const start = src.indexOf('const generate = useCallback(');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('useEffect(() => {\n    if (!open || !template', start));
  assert.match(body, /const gen = contextGen\.current;/, '生成开始时必须记下代次');
  // v2.2.02：写回前除了单据代次，还要比对当前渲染的模板（换模板后在途的生成结果也不能写回）
  // v2.2.03：模板不一致时走 clearStaleLoading() 同步清理 jobs 与 loading 预览，代次不一致仍直接丢弃
  assert.match(body, /if \(activeTemplateIdRef\.current !== target\.id\) \{\s*clearStaleLoading\(\);\s*return;\s*\}/, '写回前必须比对模板');
  assert.match(body, /if \(gen !== contextGen\.current\) return;/, '写回前必须比对代次');
  // 所有写 previews 的地方都走 write() / clearStaleLoading()，不能再裸调 setPreviews
  assert.equal(count(body, /setPreviews\(/g), 2, '只允许 write() 与 clearStaleLoading() 内各一处 setPreviews');
  assert.match(body, /if \(gen === contextGen\.current\) delete jobs\.current\[key\];/, '失败清理也不能误删新一代的任务');
});

// ================================================================ 15. 分类弹窗

test('v2.1.95 #15 CategorySheet 先判 products.view 再请求商品列表', () => {
  const src = codeOnly(read('../app/src/pages/ProductEditor.tsx'));
  const start = src.indexOf('function CategorySheet(');
  assert.ok(start >= 0);
  const body = src.slice(start, src.indexOf('function UnitSheet(', start));
  assert.match(body, /const \{ api, can \} = useApp\(\);/, '要拿到 can');
  assert.match(body, /const canViewProducts = can\('products\.view'\);/, '要判查看权限');
  assert.match(body, /if \(!canViewProducts\) return undefined;/, '无权限不请求（旧代码一打开弹窗就是 403）');
  assert.match(body, /\}, \[api, canViewProducts\]\);/, '依赖里带权限');
});
