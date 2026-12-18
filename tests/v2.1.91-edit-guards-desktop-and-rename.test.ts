import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { editPartyBalanceBlockReason } from '../src/lib/party-document-guards';

/**
 * v2.1.91 单测（第 10–15 项）：改单的软删除闸门、新增商品闸门、桌面打印沙箱、客户改名锁后重读、精确改名比较
 *
 *  1. 销售/进货改单在往来方**未切换**时不拦历史单据，但改单会「回滚原欠款/应付 → 按新明细重新挂账」，
 *     客户/供应商已软删除时这就是绕过作废闸门把余额写回已删除档案的入口。闸门按净变动判定（|Δ| > 0.005）。
 *  2. 改单**新增**的已软删除商品要在 `lockProducts` 之后拒绝（历史商品行保持兼容）。
 *  3. 桌面端离屏打印/导出 PDF：严格 CSP + 独立 partition 的请求拦截 + 加固后的 HTML 闸门。
 *  4. `PATCH /api/customers/[id]` 的改名判定改为「事务内锁后重读」，快照过期时返回 409 而不是静默漏回写。
 *  5. `PATCH /api/suppliers` / `PUT /api/settings` 的改名同步改精确比较（只改大小写/空白也要回写历史单据）。
 */

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
const require = createRequire(import.meta.url);

// ================================================================ 1. 改单往来方闸门

test('v2.1.91 改单往来方闸门：只在往来方已删除且余额净变动时拒绝', () => {
  const message = /往来方已删除，请先恢复档案后再修改单据金额或转正挂账/;
  assert.match(editPartyBalanceBlockReason('customer', { isActive: false }, 120)!, message);
  assert.match(editPartyBalanceBlockReason('supplier', { isActive: false }, -120)!, message);
  assert.equal(editPartyBalanceBlockReason('customer', { isActive: true }, 120), null, '启用中的往来方不拦');
  assert.equal(editPartyBalanceBlockReason('customer', { isActive: false }, 0), null, '余额不变（全现结）照常改');
  assert.equal(editPartyBalanceBlockReason('customer', { isActive: false }, 0.005), null, '分位以内视为不变');
  assert.notEqual(editPartyBalanceBlockReason('customer', { isActive: false }, 0.006), null);
  assert.equal(editPartyBalanceBlockReason('customer', null, 120), null, '往来方不存在时交给别的校验');
});

test('v2.1.91 销售改单：客户未切换且余额净变动时拒绝（草稿转正/金额变化）', () => {
  const source = read('src/app/api/sales/[id]/route.ts');
  // 销售路由里 PATCH 在 PUT 之前，这里取 PUT 到文件末尾
  const put = source.slice(source.indexOf('export async function PUT'));
  const guard = put.indexOf('const partyBlockReason = editPartyBalanceBlockReason(');
  const settlementLine = put.indexOf('const { receivedAmount, unpaidAmount, paymentStatus } = settlement;');
  const applyDebt = put.indexOf('data: { debtBalance: { increment: newDebtDelta } },');
  assert.ok(guard > 0, '改单必须有往来方余额闸门');
  assert.ok(settlementLine > 0 && guard > settlementLine, '闸门在结算（unpaidAmount）算出来之后');
  // 回滚旧欠款发生在结算之前，靠事务回滚兜住；闸门只需在新欠款落库之前
  assert.ok(applyDebt > guard, '闸门在新单挂账之前');
  assert.match(put, /if \(newCustomerId === oldOrder\.customerId\) \{/);
  // v2.2.35 新增 ledgerApplied 守卫：未入账单不回滚欠款；断言同步
  assert.match(put, /const postsOldLedger = oldOrder\.status === OrderStatus\.COMPLETED && oldOrder\.orderType !== 'QUOTE' && oldLedgerApplied;/);
  assert.match(put, /const rollbackDebtDelta = oldUnpaidForGuard === 0 \? 0 : \(oldOrder\.orderType === 'RETURN' \? oldUnpaidForGuard : -oldUnpaidForGuard\);/);
  assert.match(put, /const postsNewLedgerForGuard = newStatus === OrderStatus\.COMPLETED && oldOrder\.orderType !== 'QUOTE' && targetLedgerApplied;/);
  assert.match(put, /editPartyBalanceBlockReason\('customer', \{ isActive: newCust\.isActive \}, round2\(rollbackDebtDelta \+ applyDebtDelta\)\)/);
});

test('v2.1.91 进货改单：供应商未切换且应付净变动时拒绝', () => {
  const source = read('src/app/api/purchases/[id]/route.ts');
  const put = source.slice(source.indexOf('export async function PUT'), source.indexOf('export async function PATCH'));
  const guard = put.indexOf("const partyBlockReason = editPartyBalanceBlockReason('supplier'");
  const unpaidLine = put.indexOf('const unpaidAmount = round2(Math.max(0, payableAmount - paidAmount));');
  const increment = put.indexOf('data: { payableBalance: { increment: unpaidAmount } },');
  assert.ok(guard > unpaidLine, '闸门在 unpaidAmount 算出来之后');
  // 回滚旧应付发生在 unpaidAmount 之前，抛错时整个事务回滚；闸门只需在新应付落库之前
  assert.ok(increment > guard, '闸门在新单挂应付之前');
  assert.match(put, /if \(newSup\.id === existing\.supplierId\) \{/);
  assert.match(put, /editPartyBalanceBlockReason\('supplier', \{ isActive: newSup\.isActive \}, round2\(-oldUnpaid \+ unpaidAmount\)\)/);
});

// ================================================================ 2. 改单新增商品闸门

test('v2.1.91 销售改单：新增的已软删除商品拒绝，历史商品行保持兼容', () => {
  const source = read('src/app/api/sales/[id]/route.ts');
  const put = source.slice(source.indexOf('export async function PUT'));
  assert.match(put, /has_multi_spec, is_active, primary_unit/);
  assert.match(put, /isActive: rows\[0\]\.is_active,/);
  const lockProducts = put.indexOf('await lockProducts(tx, allProdIds);');
  const readActive = put.indexOf('isActive: rows[0].is_active,');
  const guard = put.indexOf('if (state && state.isActive === false) {');
  const rollback = put.indexOf('// 第一步：若原单已生效');
  assert.ok(lockProducts > 0 && readActive > lockProducts, '商品状态在 lockProducts 之后读');
  assert.ok(guard > readActive && rollback > guard, '闸门在读状态之后、回滚库存之前');
  assert.match(put, /const originalProductIds = new Set\(oldOrder\.items\.map\(\(item\) => item\.productId\)\);/);
  assert.match(put, /if \(originalProductIds\.has\(pid\)\) continue;/);
  assert.match(put, /商品「\$\{state\.name\}」已停用或删除，请先恢复档案后再加入单据/);
});

test('v2.1.91 进货改单：新增的已软删除商品同样拒绝', () => {
  const source = read('src/app/api/purchases/[id]/route.ts');
  const put = source.slice(source.indexOf('export async function PUT'), source.indexOf('export async function PATCH'));
  assert.match(put, /SELECT id, name, has_multi_spec, is_active FROM products WHERE id = \$\{pid\}/);
  const lockProducts = put.indexOf('await lockProducts(tx, allProdIds);');
  const guard = put.indexOf('if (state && state.isActive === false) {');
  const rollback = put.indexOf('// 2. 精确回滚原单库存');
  assert.ok(lockProducts > 0 && guard > lockProducts, '闸门在 lockProducts 之后');
  assert.ok(rollback > guard, '闸门在回滚库存之前');
  assert.match(put, /const originalProductIds = new Set\(existing\.items\.map\(\(item\) => item\.productId\)\);/);
  assert.match(put, /productActive\.set\(pid, \{ isActive: rows\[0\]\.is_active, name: decryptField\(rows\[0\]\.name\) \?\? pid \}\);/);
  assert.match(put, /已停用或删除，请先恢复档案后再加入单据/);
});

// ================================================================ 3. 桌面打印/PDF 沙箱

test('v2.1.91 桌面打印沙箱：HTML 闸门拒收 link/meta/svg/template/内联样式', () => {
  const { hardenPrintHtml } = require('../desktop/print-sandbox.js') as { hardenPrintHtml: (html: string) => string };
  const okHtml = '<div id="erp-print-area"><table><tr><td class="jh-pdf-1">销售单</td></tr></table><img src="data:image/png;base64,AAAA"></div>';
  assert.equal(hardenPrintHtml(okHtml), okHtml, '正常打印 HTML 放行');

  for (const bad of [
    '<link rel="stylesheet" href="https://evil.example/x.css">',
    '<meta http-equiv="refresh" content="0;url=https://evil.example">',
    '<svg><script>alert(1)</script></svg>',
    '<template><img src="https://evil.example/x.png"></template>',
    '<math><mtext><script>alert(1)</script></mtext></math>',
    '<div style="background:url(https://evil.example/x)">x</div>',
    '<iframe src="https://evil.example"></iframe>',
    '<img src=x onerror="alert(1)">',
    '<a href="javascript:alert(1)">x</a>',
    '<a href="vbscript:msgbox(1)">x</a>',
    '<iframe src="data:text/html,<script>alert(1)</script>"></iframe>',
    '<frameset><frame src="https://evil.example"></frameset>',
  ]) {
    assert.throws(() => hardenPrintHtml(bad), /拒绝包含可执行内容或 inline styles 的打印数据/, bad);
  }
  assert.equal(hardenPrintHtml(''), '', '空串由调用方先判（打印入口有 `if (!html) return`）');
  assert.throws(() => hardenPrintHtml(null as unknown as string), /HTML 内容无效或过大/);
});

test('v2.1.91 桌面打印沙箱：webRequest 只放行本次临时打印 HTML', () => {
  const { isAllowedPrintSandboxRequest, printSandboxTempDir } = require('../desktop/print-sandbox.js') as {
    isAllowedPrintSandboxRequest: (url: string) => boolean;
    printSandboxTempDir: () => string;
  };
  const tempDir = printSandboxTempDir();
  const uuid = '11111111-2222-3333-4444-555555555555';
  const { pathToFileURL } = require('node:url');
  const allowed = pathToFileURL(path.join(tempDir, `jh-erp-print-${uuid}.html`)).href;
  assert.equal(isAllowedPrintSandboxRequest(allowed), true, '本次临时打印文件放行（含百分号编码路径）');

  for (const denied of [
    pathToFileURL(path.join(tempDir, 'jh-erp-print-../../etc/passwd.html')).href,
    pathToFileURL(path.join(tempDir, 'other.html')).href,
    pathToFileURL(path.join(tempDir, 'jh-erp-print-not-a-uuid.html')).href,
    'file:///etc/passwd',
    'https://evil.example/x.css',
    'http://127.0.0.1:3000/api/settings',
    'data:image/png;base64,AAAA',
    'about:blank',
    '',
    'not a url',
  ]) {
    assert.equal(isAllowedPrintSandboxRequest(denied), false, denied);
  }
  assert.equal(isAllowedPrintSandboxRequest(pathToFileURL(path.join(os.tmpdir(), '..', `jh-erp-print-${uuid}.html`)).href), false, '只认临时目录这一层');
});

test('v2.1.91 桌面 main.js：两处离屏窗口都注入 CSP、用独立 partition 并拦截请求', () => {
  const main = read('desktop/main.js');
  const cspMeta = '<meta http-equiv="Content-Security-Policy" content="${PRINT_SANDBOX_CSP}" />';
  assert.equal((main.match(new RegExp(cspMeta.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'g')) || []).length, 2, 'print-html 与 export-pdf 两处都注入 CSP');
  assert.equal((main.match(/partition: PRINT_SANDBOX_PARTITION/g) || []).length, 2, '两个离屏窗口都用独立 partition');
  assert.match(main, /session\.fromPartition\(PRINT_SANDBOX_PARTITION\)/);
  assert.match(main, /webRequest\.onBeforeRequest\(\(details, callback\) => \{\s*callback\(\{ cancel: !isAllowedPrintSandboxRequest\(details\.url\) \}\);\s*\}\)/);
  assert.match(main, /setPermissionRequestHandler\(\(_webContents, _permission, callback\) => callback\(false\)\)/);
  assert.match(main, /sandboxSession\.on\('will-download', \(event\) => event\.preventDefault\(\)\)/);
  assert.match(main, /ensurePrintSandboxSession\(\);\s*const printWin = new BrowserWindow\(/);
  assert.match(main, /ensurePrintSandboxSession\(\);\s*const pdfWin = new BrowserWindow\(/);
  // HTML 闸门改用共享模块（不再在 main.js 里维护第二份正则）
  assert.equal((main.match(/hardenPrintHtml\(html\);/g) || []).length, 2);
  assert.doesNotMatch(main, /function safeHtml/);
  const sandbox = read('desktop/print-sandbox.js');
  assert.match(sandbox, /const PRINT_SANDBOX_CSP = "default-src 'none'; img-src data:; style-src 'unsafe-inline'; font-src file: data:";/);
});

test('v2.1.91 桌面 main.js：Windows 下 will-navigate 的 setup 页面判定复用 isSetupFileUrl', () => {
  const main = read('desktop/main.js');
  const navBlock = main.slice(main.indexOf("mainWindow.webContents.on('will-navigate'"), main.indexOf("mainWindow.webContents.on('will-redirect'"));
  assert.match(navBlock, /allowed = isSetupFileUrl\(u, setupFilePath\) \|\| \(!!trustedOrigin && u\.origin === trustedOrigin\);/);
  // 注释里提到了旧写法，只看代码行
  const navCode = navBlock.split('\n').filter((line) => !line.trim().startsWith('//')).join('\n');
  assert.doesNotMatch(navCode, /path\.resolve\(decodeURIComponent\(u\.pathname\)\)/, '不再手写一份 file URL 判定（Windows 盘符/大小写/编码都不一致）');
});

// ================================================================ 4. 客户改名：事务内锁后重读

test('v2.1.91 客户 PATCH：快照只决定「要不要先锁历史销售单」，最终判定基于锁住的行', () => {
  const source = read('src/app/api/customers/[id]/route.ts');
  const patch = source.slice(source.indexOf('export async function PATCH'), source.indexOf('export async function DELETE'));

  assert.match(patch, /const snapshotNameChanged = nextName\.length > 0 && nextName !== existing\.name;/);
  const advisory = patch.indexOf("const lockName = 'jh-erp:customer-name-unique';");
  const preLock = patch.indexOf('const preLock = await tx.customer.findUnique({ where: { id }, select: { name: true } });');
  const mayRename = patch.indexOf('const mayRename = snapshotNameChanged || (nextName.length > 0 && nextName !== preLock.name);');
  const lockOrders = patch.indexOf('await lockSalesOrdersOfCustomer(tx, id);');
  const lockRow = patch.indexOf('await lockCustomers(tx, [id]);');
  const lockedRead = patch.indexOf('const locked = await tx.customer.findUnique({ where: { id } });');
  const nameChanged = patch.indexOf('const nameChanged = nextName.length > 0 && nextName !== locked.name;');
  const retry = patch.indexOf("if (nameChanged && !mayRename) throw new Error('CUSTOMER_NAME_CHANGED_RETRY');");
  const updateMany = patch.indexOf('data: { customerName: nextName },');

  assert.ok(advisory > 0 && preLock > advisory, '咨询锁在最前，然后才预读');
  assert.ok(mayRename > preLock, '改名意图在预读之后判定');
  assert.ok(lockOrders > mayRename, '先锁历史销售单（主单据）');
  assert.ok(lockRow > lockOrders, '再锁 customers 行');
  assert.ok(lockedRead > lockRow && nameChanged > lockedRead, '最终 nameChanged 基于锁住的行');
  assert.ok(retry > nameChanged && updateMany > retry, '判定/重试在回写历史单据之前');
  assert.match(patch, /if \(!preLock\) throw new Error\('CUSTOMER_NOT_FOUND'\);/);
  assert.match(patch, /if \(!locked\) throw new Error\('CUSTOMER_NOT_FOUND'\);/);
  // 路由出口：404 与 409 都有明确映射
  assert.match(source, /err\.message === 'CUSTOMER_NOT_FOUND'[\s\S]{0,120}\{ status: 404 \}/);
  assert.match(source, /err\.message === 'CUSTOMER_NAME_CHANGED_RETRY'[\s\S]{0,120}\{ status: 409 \}/);
  // 软删除闸门仍在锁后重读的那一行上判定（v2.1.25/2.1.85 的连续性不动）
  assert.match(patch, /await lockCustomers\(tx, \[id\]\);\s*const locked = await tx\.customer\.findUnique\(\{ where: \{ id \} \}\);\s*if \(!locked\)[\s\S]{0,200}customerSoftDeleteBlockReason\(locked\)/);
});

// ================================================================ 5. 精确改名比较

test('v2.1.91 供应商改名：查重归一化，改名同步用精确比较', () => {
  const source = read('src/app/api/suppliers/route.ts');
  assert.match(source, /const mayRename = snapshot\.name !== d\.name;/);
  assert.match(source, /const nameChanged = existingSup\.name !== d\.name;/);
  assert.match(source, /if \(hasNameConflict\(d\.name, otherNames\.map\(\(item\) => item\.name\)\)\) throw new Error\('SUPPLIER_NAME_DUPLICATE'\);/);
  assert.doesNotMatch(source, /const mayRename = normalizeUniqueName/);
  assert.doesNotMatch(source, /const nameChanged = normalizeUniqueName/);
});

test('v2.1.91 默认客户改名：只改大小写/空白也要回写历史销售单', () => {
  const source = read('src/app/api/settings/route.ts');
  assert.match(source, /\.filter\(\(item\) => item\.row && item\.nextName && item\.row\.name !== item\.nextName\);/);
  assert.match(source, /if \(previousName && previousName !== retailName\) \{/);
  assert.match(source, /if \(previousName && previousName !== wholesaleName\) \{/);
  assert.doesNotMatch(source, /normalizeUniqueName\(item\.row\.name\) !== normalizeUniqueName\(item\.nextName!\)/);
  assert.doesNotMatch(source, /normalizeUniqueName\(previousName\) !== normalizeUniqueName\(retailName\)/);
  // 重名查重仍是归一化口径
  assert.match(source, /hasNameConflict|normalizeUniqueName\(name\) === normalizeUniqueName\(retailName\)/);
});
