// v2.2.06 回归：本批 6 项里的 Web / 服务端部分（第 1、4、5、6 项）
//
// 1. `src/components/modules/SalesOrderListView.tsx`：
//    - `toggleInvoice` 入口先挡「无 sales.invoice 权限 / 已作废 / 报价单」，不再靠服务端 400/403 兜底；
//    - 行内开票单元格只在「有权限 + 未作废 + 非报价单」时渲染可点按钮，报价单显示静态 `—`，
//      无权限 / 已作废显示静态文本且不再 `stopPropagation`（旧写法整格无条件拦冒泡，点这一格既改不了状态、也进不去详情）。
// 4. `src/lib/registration-invite.ts`：`inviteLockKey(ip)` 对 `''` / `unknown` / `untrusted-peer` 返回 `null`，
//    `checkInviteLockout` / `recordInviteFailure` 遇 `null` 跳过持久化锁定（保留 `enforceAuthRateLimit` 的分钟级限流）。
// 5. `src/components/modules/PurchasesView.tsx`：列表底部「商品明细」抽屉的单价与金额列按 `sensitive.purchasePrice` 脱敏成 `***`。
// 6. `src/components/modules/PurchasesView.tsx`：`loadEditorSuppliers` 增加 `editorSupplierAbortRef`（新请求 / 退出编辑页时 abort、
//    忽略 `AbortError`），`invalidateOrderDetail` 与 `loadEditorBaseData` 递增 `editorSupplierSeq.current`。
import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

import { checkInviteLockout, recordInviteFailure } from '../src/lib/registration-invite';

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

// ================================================================ 1. 销售单列表：开票切换的权限 / 状态 / 单据类型闸门

test('v2.2.06 #1 toggleInvoice 入口先挡无权限 / 已作废 / 报价单', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));
  const toggle = sliceBetween(code, 'async function toggleInvoice(', 'async function handleVoid(');

  assert.match(
    toggle,
    /if \(!canInvoiceSales \|\| order\.status === 'VOIDED' \|\| order\.orderType === 'QUOTE'\) return;/,
    '入口要一次性挡住无权限、已作废与报价单',
  );
  // 闸门必须在发请求之前（PATCH 只允许出现在它后面）
  const guard = toggle.indexOf("order.orderType === 'QUOTE') return;");
  const patch = toggle.indexOf("method: 'PATCH'");
  assert.ok(guard >= 0 && patch > guard, '闸门要在 PATCH 之前');
  // v2.1.95 的同步防重入闩保留
  assert.match(toggle, /if \(rowBusyRef\.current\) return;/, '单笔开票仍要判 ref');
  assert.match(toggle, /finally \{\s*rowBusyRef\.current = false;/, 'finally 复位');
});

test('v2.2.06 #1 开票单元格只在有权限且未作废、非报价单时可点', () => {
  const code = codeOnly(read('../src/components/modules/SalesOrderListView.tsx'));

  // 可点分支：三条件同时在（旧写法只有按钮，而且对作废单与报价单照样渲染）
  assert.match(
    code,
    /canInvoiceSales && !isVoided && o\.orderType !== 'QUOTE' \? \(/,
    '可点按钮要同时满足权限、未作废、非报价单',
  );

  // 整格 stopPropagation 只剩可点的那一个分支：静态分支不能被整格拦冒泡
  assert.equal(
    count(code, /onClick=\{\(e\) => \{ e\.stopPropagation\(\); toggleInvoice\(o\); \}\}/g),
    1,
    'stopPropagation 只应出现在可点分支（静态分支要放行到行点击，能进详情）',
  );

  // 报价单显示静态「—」
  const cell = sliceBetween(
    code,
    "{canInvoiceSales && !isVoided && o.orderType !== 'QUOTE' ? (",
    '<td className="py-2 px-2 max-w-[160px] truncate text-slate-500">',
  );
  assert.match(cell, /o\.orderType === 'QUOTE' \? \(\s*<span className="text-slate-400">—<\/span>/, '报价单显示静态 —');
  assert.doesNotMatch(cell, /<button[^>]*toggleInvoice/, '静态分支里不能还有可点按钮');
  // 无权限 / 已作废仍是原有文案，只是不可点
  assert.match(cell, /o\.invoiceStatus === 'INVOICED' \? '已开票' : '未开票'/, '静态分支保留开票状态文案');
});

// ================================================================ 4. 注册邀请码：无可信客户端 IP 时不落 IP 级锁定

test('v2.2.06 #4 inviteLockKey 对无可信来源的占位 IP 返回 null', () => {
  const code = codeOnly(read('../src/lib/registration-invite.ts'));

  assert.match(code, /function inviteLockKey\(ip: string\): string \| null \{/, '键要允许返回 null');
  const fn = sliceBetween(code, 'function inviteLockKey(ip: string): string | null {', '\n}');
  assert.match(fn, /const peer = \(ip \|\| ''\)\.trim\(\);/, '先去空白再判空');
  assert.match(fn, /if \(!peer \|\| peer === 'unknown' \|\| peer === 'untrusted-peer'\) return null;/, '三种占位值都返回 null');
  assert.match(fn, /return `invite-ip:\$\{peer\}`;/, '正常 IP 仍按 invite-ip: 前缀计数');
});

test('v2.2.06 #4 checkInviteLockout / recordInviteFailure 遇 null 跳过持久化', () => {
  const code = codeOnly(read('../src/lib/registration-invite.ts'));

  const check = sliceBetween(code, 'export async function checkInviteLockout(', 'export async function recordInviteFailure(');
  assert.match(check, /const key = inviteLockKey\(ip\);/, '先取键');
  assert.match(check, /if \(!key\) return \{ locked: false, remainingMin: 0 \};/, '无键直接判未锁（不查库）');
  const lookups = count(check, /publicPrisma\.loginAttempt\.findUnique\(/g);
  assert.equal(lookups, 1, '只有拿到键才查一次库');
  assert.ok(check.indexOf('if (!key)') < check.indexOf('publicPrisma.loginAttempt.findUnique('), '短路要早于查库');

  const record = sliceBetween(code, 'export async function recordInviteFailure(', 'export function maskInviteCode(');
  assert.match(record, /const key = inviteLockKey\(ip\);/, '先取键');
  assert.match(record, /if \(!key\) return;/, '无键直接返回（不写计数）');
  assert.ok(
    record.indexOf('if (!key) return;') < record.indexOf('await recordLoginAttemptFailure('),
    '短路要早于写计数',
  );
});

test('v2.2.06 #4 无可信 IP 时不再连库（真实行为：直接返回未锁定）', async () => {
  // 本机没有数据库：一旦仍然落库就会 reject（连不上库），所以「resolve」本身就证明短路生效
  for (const ip of ['', 'unknown', 'untrusted-peer', '   ']) {
    const lock = await checkInviteLockout(ip);
    assert.deepEqual(lock, { locked: false, remainingMin: 0 }, `${JSON.stringify(ip)} 不该锁人`);
  }
  await recordInviteFailure('');
  await recordInviteFailure('untrusted-peer');
});

// ================================================================ 5. 进货单列表：商品明细抽屉的单价 / 金额脱敏

test('v2.2.06 #5 商品明细抽屉单价与金额按 sensitive.purchasePrice 脱敏', () => {
  const code = codeOnly(read('../src/components/modules/PurchasesView.tsx'));
  const drawer = sliceBetween(
    code,
    '<th className="py-1.5 px-2 text-right">进货价</th>',
    '</table>',
  );

  assert.match(
    drawer,
    /\{canSeePurchasePrice && it\.unitPrice != null \? `¥\$\{fmtMoney\(it\.unitPrice\)\}` : '\*\*\*'\}/,
    '单价列要按权限显示 ***',
  );
  assert.match(
    drawer,
    /\{canSeePurchasePrice && it\.amount != null \? `¥\$\{fmtMoney\(it\.amount\)\}` : '\*\*\*'\}/,
    '金额列要按权限显示 ***',
  );
  // 脱敏列不能再有无条件的明文渲染
  assert.doesNotMatch(drawer, /<td[^>]*>¥\{fmtMoney\(it\.unitPrice\)\}<\/td>/, '不能再有明文单价列');
  assert.doesNotMatch(drawer, /<td[^>]*>¥\{fmtMoney\(it\.amount\)\}<\/td>/, '不能再有明文金额列');
});

// ================================================================ 6. 进货开单页：供应商搜索的中止与序号

test('v2.2.06 #6 loadEditorSuppliers 带 AbortController，忽略 AbortError 并在 finally 置空', () => {
  const code = codeOnly(read('../src/components/modules/PurchasesView.tsx'));

  assert.match(
    code,
    /const editorSupplierAbortRef = useRef<AbortController \| null>\(null\);/,
    '要声明开单页供应商请求的中止句柄',
  );

  const fn = sliceBetween(code, 'async function loadEditorSuppliers(', 'async function openCreateOrder(');
  const abortPrevious = fn.indexOf('editorSupplierAbortRef.current?.abort();');
  const newController = fn.indexOf('const controller = new AbortController();');
  const seqBump = fn.indexOf('const seq = ++editorSupplierSeq.current;');
  const fetchCall = fn.indexOf('await fetch(');
  assert.ok(abortPrevious >= 0 && abortPrevious < newController, '发起新请求前先 abort 上一路');
  assert.ok(newController < seqBump && seqBump < fetchCall, '控制器与序号在 fetch 之前就位');
  assert.match(fn, /editorSupplierAbortRef\.current = controller;/, '句柄要指向本次控制器');
  assert.match(fn, /fetch\(`\/api\/suppliers\?\$\{params\}`, \{ signal: controller\.signal \}\)/, 'fetch 要接 signal');
  assert.match(fn, /if \(err instanceof Error && err\.name === 'AbortError'\) return;/, 'AbortError 静默退出');
  assert.match(
    fn,
    /finally \{\s*if \(editorSupplierAbortRef\.current === controller\) editorSupplierAbortRef\.current = null;\s*\}/,
    'finally 只清自己那一路的句柄',
  );
});

test('v2.2.06 #6 invalidateOrderDetail 与 loadEditorBaseData 递增 supplier 序号并 abort', () => {
  const code = codeOnly(read('../src/components/modules/PurchasesView.tsx'));

  const invalidate = sliceBetween(code, 'const invalidateOrderDetail = useCallback(() => {', '}, []);');
  assert.match(invalidate, /editorSupplierSeq\.current \+= 1;/, '退出编辑页要作废供应商搜索序号');
  assert.match(invalidate, /editorSupplierAbortRef\.current\?\.abort\(\);/, '并 abort 在途请求');
  assert.match(invalidate, /editorSupplierAbortRef\.current = null;/, '句柄置空');
  // 既有行为不能回退
  assert.match(invalidate, /orderDetailSeq\.current \+= 1;/);
  assert.match(invalidate, /orderDetailAbortRef\.current\?\.abort\(\);/);

  const base = sliceBetween(code, 'async function loadEditorBaseData(', 'async function loadEditorSuppliers(');
  assert.match(base, /editorSupplierSeq\.current \+= 1;/, '全量供应商列表加载前作废搜索结果序号');
  assert.ok(
    base.indexOf('editorSupplierSeq.current += 1;') < base.indexOf('await Promise.all('),
    '作废要在发起请求之前',
  );
});
