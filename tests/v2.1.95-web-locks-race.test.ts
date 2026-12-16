import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import { formatBusinessDateTime, parseBusinessDateTimeLocal } from '../src/lib/business-date';

// v2.1.95：把测试进程的时区钉在 UTC——「按浏览器本地时区解释 datetime-local」这个 bug 只在
// 非东八区机器上现形。本机（Asia/Taipei）运行时旧写法与新写法结果相同，钉 UTC 才能用运行时断言锁住它。
// 下面用到的 formatBusinessDate / formatBusinessDateTime 都是纯 UTC 偏移计算，与时区无关。
process.env.TZ = 'UTC';

/**
 * v2.1.95 回归单测：31 项全仓审查清单剩余 15 项里的 Web 部分（第 1–8、12 项）
 *
 *  1. `importSystemBackup` 补同步防重入闩（整库覆盖写不能被双击提交两次）。
 *  2. 四处资金写入（客户收款核销、新增资金账户、内部转账、其他收支）补同步 `useRef(false)` 锁。
 *  3. 销售单导入 / 批量开票 / 批量作废 / 单笔开票 / 单笔作废补锁，且锁在 `appConfirm` 之前拿。
 *  4. 收付款作废、进货作废、盘点提交同样在 `appConfirm` 之前上锁。
 *  5. 邀请码自定义截止时间按东八区拼偏移量解析并校验合法性（`parseBusinessDateTimeLocal`）。
 *  6. 超管查看主账号用户列表加 AbortController + 递增序号。
 *  7. 10 处 Web 列表/弹窗异步查询加 AbortController + 递增序号守卫。
 *  8. 二次密码验证补 `catch`（网络中断时必须有失败提示）。
 * 12. 打印模板保存、商品保存、员工/角色写操作补同步防重入锁。
 */

const read = (relativePath: string) => fs.readFileSync(relativePath, 'utf8');
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

/** 取 `start` 起到 `end` 之前的那段源码（用于「锁必须在 appConfirm 之前」这类顺序断言） */
function sliceBetween(source: string, start: string, end?: string): string {
  const from = source.indexOf(start);
  assert.ok(from >= 0, `源码里找不到起点：${start}`);
  if (!end) return source.slice(from);
  const to = source.indexOf(end, from);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

// ================================================================ 1 + 8. 设置页

test('v2.1.95 #1 备份恢复补同步防重入闩', () => {
  const code = codeOnly(read('src/components/modules/SettingsView.tsx'));
  assert.match(code, /const restoreWorkingRef = useRef\(false\);/, '缺同步闩');
  const body = sliceBetween(code, 'async function importSystemBackup()', 'async function executeSystemInit(');
  // 旧代码只有 `restoreWorking` state：setState 要等下一次渲染，同一 tick 的第二次提交拦不住
  assert.match(body, /if \(restoreWorkingRef\.current\) return;/, '入口要判 ref');
  assert.match(body, /restoreWorkingRef\.current = true;/, '入口要同步上锁');
  assert.match(body, /finally \{\s*restoreWorkingRef\.current = false;/, 'finally 必须复位');
});

test('v2.1.95 #8 二次密码验证补 catch（网络中断有提示）', () => {
  const code = codeOnly(read('src/components/modules/SettingsView.tsx'));
  const body = sliceBetween(code, 'async function handleReauthSubmit(', 'async function handleSystemInitReauthSubmit(');
  assert.match(body, /catch \{\s*setReauthError\('无法连接服务器，身份验证失败'\);/, 'fetch 抛错必须落到 reauthError');
  assert.match(body, /finally \{\s*(?:reauthBusyRef\.current = false;\s*)?setReauthSubmitting\(false\);/);
});

// ================================================================ 2. 四处资金写入

test('v2.1.95 #2 客户收款核销补同步防重入闩', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(code, /const collectBusyRef = useRef\(false\);/);
  const body = sliceBetween(code, 'async function submitCollect(', 'async function loadStatement(');
  assert.match(body, /if \(!collectTarget \|\| collectBusyRef\.current\) return;/);
  assert.match(body, /collectBusyRef\.current = true;/);
  assert.match(body, /finally \{\s*collectBusyRef\.current = false;/, 'finally 必须复位');
  assert.doesNotMatch(body, /if \(!collectTarget \|\| collectSubmitting\) return;/, '旧 state 判定已替换');
});

test('v2.1.95 #2 新增账户 / 内部转账 / 其他收支三处资金写入补同步闩', () => {
  const code = codeOnly(read('src/components/modules/FinanceView.tsx'));
  for (const ref of ['createAccountBusyRef', 'createTransferBusyRef', 'createOtherFlowBusyRef']) {
    assert.match(code, new RegExp(`const ${ref} = useRef\\(false\\);`), `${ref} 未声明`);
    assert.match(code, new RegExp(`if \\([^)]*${ref}\\.current\\) return;`), `${ref} 未做入口判定`);
    assert.match(code, new RegExp(`${ref}\\.current = true;`), `${ref} 未上锁`);
    assert.match(code, new RegExp(`finally \\{\\s*${ref}\\.current = false;`), `${ref} 未在 finally 复位`);
  }
  // 旧写法：state 判定拦不住同一 tick 的第二次提交
  assert.doesNotMatch(code, /if \(creatingAccount\) return;/);
  assert.doesNotMatch(code, /if \(creatingTransfer\) return;/);
  assert.doesNotMatch(code, /if \(!otherModal \|\| creatingOtherFlow\) return;/);
});

// ================================================================ 3. 销售单

test('v2.1.95 #3 销售单导入与单笔/批量状态变更补锁，批量作废在确认前上锁', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderListView.tsx'));
  for (const ref of ['importBusyRef', 'batchBusyRef', 'rowBusyRef']) {
    assert.match(code, new RegExp(`const ${ref} = useRef\\(false\\);`), `${ref} 未声明`);
  }

  const importBody = sliceBetween(code, 'async function handleImportSales(', 'async function toggleInvoice(');
  assert.match(importBody, /if \(!importFile \|\| importBusyRef\.current\) return;/, '导入要判 ref');
  assert.match(importBody, /finally \{\s*importBusyRef\.current = false;/, '导入 finally 复位');

  const batchVoid = sliceBetween(code, 'async function runBatchVoid()', 'function openExportModal(');
  const lockIndex = batchVoid.indexOf('batchBusyRef.current = true;');
  const confirmIndex = batchVoid.indexOf('await appConfirm(');
  assert.ok(lockIndex >= 0 && confirmIndex > lockIndex, '批量作废必须在 appConfirm 之前上锁');
  assert.match(batchVoid, /finally \{\s*batchBusyRef\.current = false;/);

  const toggle = sliceBetween(code, 'async function toggleInvoice(', 'async function handleVoid(');
  assert.match(toggle, /if \(rowBusyRef\.current\) return;/, '单笔开票要判 ref');
  assert.match(toggle, /finally \{\s*rowBusyRef\.current = false;/);

  const voidBody = sliceBetween(code, 'async function handleVoid(', 'return (\n    <div className="flex flex-col h-full bg-white">');
  const voidLock = voidBody.indexOf('rowBusyRef.current = true;');
  const voidConfirm = voidBody.indexOf('await appConfirm(');
  assert.ok(voidLock >= 0 && voidConfirm > voidLock, '单笔作废必须在 appConfirm 之前上锁');
  assert.match(voidBody, /finally \{\s*rowBusyRef\.current = false;/);
});

// ================================================================ 4. 确认框之前的锁

test('v2.1.95 #4 收付款作废 / 进货作废 / 盘点提交都在 appConfirm 之前同步上锁', () => {
  const cases: Array<{ file: string; fn: string; end: string; ref: string }> = [
    { file: 'src/components/modules/FinanceOrderManager.tsx', fn: 'async function handleVoid(', end: 'async function saveDetailRemark(', ref: 'voidingRef' },
    { file: 'src/components/modules/PurchasesView.tsx', fn: 'async function handleVoidOrder(', end: 'function searchProductsForRow(', ref: 'voidingOrderRef' },
    { file: 'src/components/modules/InventoryView.tsx', fn: 'async function submitStocktake(', end: 'return (\n    <div className="flex flex-col h-full bg-white">', ref: 'submitStocktakeRef' },
  ];
  for (const item of cases) {
    const code = codeOnly(read(item.file));
    assert.match(code, new RegExp(`const ${item.ref} = useRef\\(false\\);`), `${item.file} 未声明 ${item.ref}`);
    const body = sliceBetween(code, item.fn, item.end);
    const lock = body.indexOf(`${item.ref}.current = true;`);
    const confirm = body.indexOf('await appConfirm(');
    assert.ok(lock >= 0, `${item.file} 未上锁`);
    assert.ok(confirm > lock, `${item.file} 的锁必须早于 appConfirm`);
    assert.match(body, new RegExp(`finally \\{\\s*${item.ref}\\.current = false;`), `${item.file} 未在 finally 复位`);
  }
});

// ================================================================ 5. 邀请码截止时间

test('v2.1.95 #5 邀请码自定义截止时间按东八区解析（真跑 parseBusinessDateTimeLocal）', () => {
  // datetime-local 给的是无时区墙上时间；东八区 18:00 必须落成 10:00Z，与浏览器/服务器时区无关
  const local = parseBusinessDateTimeLocal('2026-12-20T18:00');
  assert.ok(local, '合法值必须解析成功');
  assert.equal(local.toISOString(), '2026-12-20T10:00:00.000Z');
  assert.equal(formatBusinessDateTime(local), '2026-12-20 18:00');

  // 带秒的写法同样按 +08∶00 解释
  assert.equal(parseBusinessDateTimeLocal('2026-12-31T23:59:30')?.toISOString(), '2026-12-31T15:59:30.000Z');
  // 跨年、月初边界
  assert.equal(parseBusinessDateTimeLocal('2027-01-01T00:30')?.toISOString(), '2026-12-31T16:30:00.000Z');
  assert.equal(formatBusinessDateTime(parseBusinessDateTimeLocal('2027-01-01T00:30')!), '2027-01-01 00:30');

  // 非法输入一律 null，不能把 Invalid Date 的 toISOString() 抛给用户
  for (const bad of ['', '   ', '2026-12-20', '2026-12-20T18', 'not-a-date', '2026-13-01T10:00', '2026-02-30T10:00', '2026-12-20T25:00', '2026-12-20 18:00']) {
    assert.equal(parseBusinessDateTimeLocal(bad), null, `非法值必须返回 null：${bad}`);
  }
  // 形态断言：不依赖运行时区，直接钉住「显式拼 +08:00」的写法
  const helper = fs.readFileSync('src/lib/business-date.ts', 'utf8');
  assert.match(helper, /\+08:00`\)/, '构造 Date 时必须拼 +08:00 偏移量');
  assert.doesNotMatch(helper, /new Date\(text\)/, '不得直接把 datetime-local 的值交给 Date 按本地时区解释');
});

test('v2.1.95 #5 邀请码面板改用东八区解析并拦住非法值', () => {
  const code = codeOnly(read('src/components/superadmin/InviteCodePanel.tsx'));
  assert.match(code, /import \{ formatBusinessDateTime, parseBusinessDateTimeLocal \} from '@\/lib\/business-date';/);
  assert.match(code, /const parsedEnd = parseBusinessDateTimeLocal\(form\.customEnd\);/);
  assert.match(code, /appAlert\('截止时间格式不正确，请重新选择'\);/);
  assert.match(code, /expiresAt = parsedEnd\.toISOString\(\);/);
  // 旧写法按浏览器本地时区解释，海外/UTC 机器上差八小时
  assert.doesNotMatch(code, /expiresAt = new Date\(form\.customEnd\)\.toISOString\(\);/);
});

// ================================================================ 6. 超管用户列表

test('v2.1.95 #6 openTenantUsers 加 AbortController + 递增序号', () => {
  const code = codeOnly(read('src/components/SuperAdminWorkspace.tsx'));
  assert.match(code, /const tenantUsersSeq = useRef\(0\);/);
  assert.match(code, /const tenantUsersAbortRef = useRef<AbortController \| null>\(null\);/);
  const body = sliceBetween(code, 'async function openTenantUsers(', 'async function handleForceResetPassword(');
  assert.match(body, /const seq = \+\+tenantUsersSeq\.current;/, '必须递增序号');
  assert.match(body, /tenantUsersAbortRef\.current\?\.abort\(\);/, '必须掐掉上一次请求');
  assert.match(body, /signal: controller\.signal/);
  assert.match(body, /if \(seq !== tenantUsersSeq\.current\) return;/, '过期响应不得写回');
  assert.match(body, /if \(seq === tenantUsersSeq\.current\) setLoadingUsers\(false\);/, '只有最新请求能结束 loading');
});

// ================================================================ 7. 列表/弹窗竞态

test('v2.1.95 #7 10 处列表与弹窗异步查询加 AbortController + 递增序号守卫', () => {
  const sites: Array<{ file: string; anchors: string[] }> = [
    { file: 'src/components/modules/CustomersView.tsx', anchors: ['listSeq', 'viewSeq', 'stmtSeq'] },
    { file: 'src/components/modules/SalesOrderListView.tsx', anchors: ['listSeq'] },
    { file: 'src/components/modules/FinanceOrderManager.tsx', anchors: ['listSeq'] },
    { file: 'src/components/modules/FinanceView.tsx', anchors: ['transferSeq'] },
    { file: 'src/components/modules/PurchasesView.tsx', anchors: ['orderListSeq', 'supplierListSeq', 'editorSupplierSeq'] },
    { file: 'src/components/modules/ProductsView.tsx', anchors: ['productListSeq'] },
    { file: 'src/components/QuickPriceModal.tsx', anchors: ['searchSeq'] },
    { file: 'src/components/modules/AuditLogsView.tsx', anchors: ['loadSeq'] },
  ];
  for (const site of sites) {
    const code = codeOnly(read(site.file));
    for (const anchor of site.anchors) {
      assert.match(code, new RegExp(`const ${anchor} = useRef\\(0\\);`), `${site.file} 缺 ${anchor}`);
      assert.match(code, new RegExp(`\\+\\+${anchor}\\.current`), `${site.file} 的 ${anchor} 未自增`);
      assert.match(code, new RegExp(`seq !== ${anchor}\\.current`), `${site.file} 未比对 ${anchor}`);
    }
  }
  // 带 loading 的列表页：只有最新一次请求能关掉 loading（否则旧请求的 finally 会提前结束新请求的加载态）
  for (const file of ['src/components/modules/CustomersView.tsx', 'src/components/modules/SalesOrderListView.tsx', 'src/components/modules/FinanceOrderManager.tsx', 'src/components/modules/ProductsView.tsx', 'src/components/modules/AuditLogsView.tsx']) {
    const code = codeOnly(read(file));
    assert.match(code, /if \(seq === \w+Seq\.current\) setLoading\(false\);/, `${file} 的 loading 复位未受序号约束`);
    assert.match(code, /new AbortController\(\)/, `${file} 缺 AbortController`);
    assert.match(code, /signal: controller\.signal/, `${file} 的请求未带 signal`);
  }
  // 快速查价：连续回车/扫码枪连发的过期结果不能盖掉当前关键词的结果
  const quick = codeOnly(read('src/components/QuickPriceModal.tsx'));
  assert.match(quick, /searchAbortRef\.current\?\.abort\(\);/);
  assert.match(quick, /if \(seq === searchSeq\.current\) setLoading\(false\);/);
});

// ================================================================ 12. 低危写操作锁

test('v2.1.95 #12 打印模板保存与商品保存补同步防重入闩', () => {
  const printCode = codeOnly(read('src/components/print/PrintTemplateEditor.tsx'));
  assert.match(printCode, /const savingRef = useRef\(false\);/);
  const saveBody = sliceBetween(printCode, 'async function handleSave(saveAsNew = false)', 'const snapStepMm');
  assert.match(saveBody, /if \(savingRef\.current\) return;/);
  assert.match(saveBody, /savingRef\.current = true;/);
  assert.match(saveBody, /finally \{\s*savingRef\.current = false;/, 'finally 必须复位');

  const productCode = codeOnly(read('src/components/modules/ProductEditor.tsx'));
  assert.match(productCode, /const savingRef = useRef\(false\);/);
  const productSave = sliceBetween(productCode, 'async function handleSave(e: React.FormEvent)', 'async function handleCancel(');
  assert.match(productSave, /if \(savingRef\.current\) return;/);
  assert.match(productSave, /finally \{\s*savingRef\.current = false;/);
  assert.doesNotMatch(productSave, /if \(saving\) return;/, '旧 state 判定已替换');
});

test('v2.1.95 #12 员工与角色写操作补同步闩，停用/删除在确认前上锁', () => {
  const code = codeOnly(read('src/components/modules/RolePermissionsManager.tsx'));
  assert.match(code, /const savingRef = useRef\(false\);/, '缺同步闩');
  // 三个带 saving 状态的保存（员工、重设密码、角色）
  assert.equal((code.match(/if \(savingRef\.current\) return;/g) || []).length >= 5, true, '各写操作都要判 ref');
  assert.doesNotMatch(code, /if \(saving\) return;/, '旧 state 判定已全部替换');
  // 确认框之前的锁：停用 / 删除用户 / 删除角色
  const confirmGated: Array<[string, string]> = [
    ['async function toggleUserActive(', 'function openPasswordReset('],
    ['async function deleteUser(', 'function setPermsBatch('],
    // 角色编辑段落（完整权限矩阵）为锚点
    ['async function handleDeleteRole(', 'const isBuiltInAdmin = editingRole.isSystem'],
  ];
  for (const [fn, next] of confirmGated) {
    const body = sliceBetween(code, fn, next);
    const lock = body.indexOf('savingRef.current = true;');
    const confirm = body.indexOf('await appConfirm(');
    assert.ok(lock >= 0 && confirm > lock, `${fn} 必须在 appConfirm 之前上锁`);
    assert.match(body, /finally \{\s*savingRef\.current = false;/, `${fn} 未在 finally 复位`);
  }
});
