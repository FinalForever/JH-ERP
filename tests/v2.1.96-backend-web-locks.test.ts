import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import { isValidCidrList, parseCidrList } from '../src/lib/access-guard';

/**
 * v2.1.96 回归单测：21 项全仓审查清单里的后端 / 核心库 / Web 前端部分
 * （第 1–5、7、8、11、12、13、18、19 项）
 *
 *  1. `parseCidrList` 校验前缀分段数与纯十进制格式（尾随 `/`、`0x0`、`1e1` 不再被静默当成 /0）。
 *  2. 销售开单持锁后复查商品 `is_active` 与规格 `is_disabled`。
 *  3. 商品档案的汇总库存与调账差值按 Decimal(12,2) 拦上限。
 *  4. Excel 商品导入的 `num()` / `parseRate()` 与多规格汇总库存按列上限拦。
 *  5. 备份删除用 `deleteMany` + `count`，轮换只统计真正删掉的，轮换失败不拖垮整轮。
 *  7. 超管二次验证弹窗补同步 `busyRef`。
 *  8. 收付款单据详情/编辑、待核销弹窗、往来单位列表补序号 + AbortController。
 * 11. 账套备份面板的保存策略/立即备份补同步 `busyTenantRef`。
 * 12. 客户建/改/删/停用与欠款重算补同步 `useRef` 锁。
 * 13. 员工账号停用/重设密码补同步 `actionBusyRef`。
 * 18. 邀请码新建/行操作补 `createBusyRef` / `rowBusyRef`。
 * 19. 商品删除、快速建客户、打印模板、超管控制台写操作、设备会话补同步锁。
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
  const to = source.indexOf(end, from + start.length);
  assert.ok(to > from, `源码里找不到终点：${end}`);
  return source.slice(from, to);
}

// ================================================================ 1. CIDR 前缀解析

test('v2.1.96 #1 尾随斜杠 / 十六进制 / 科学计数法前缀不再被静默解析成 /0', () => {
  // 旧写法 `Number('') === 0`、`Number('0x0') === 0`、`Number('1e1') === 10`，
  // 于是「只放行这一台」被放大成「放行整个网段」。
  for (const bad of ['10.0.0.0/', '10.0.0.0/0x0', '10.0.0.0/0X0', '10.0.0.0/1e1', '10.0.0.0/+8', '10.0.0.0/ 8', '::1/']) {
    assert.equal(parseCidrList(bad).length, 0, `${bad} 必须解析不出 CIDR`);
    assert.equal(isValidCidrList(bad), false, `${bad} 保存时必须被拒`);
  }
});

test('v2.1.96 #1 合法的 CIDR 与单机地址照旧解析，显式 /0 仍然可用', () => {
  assert.equal(parseCidrList('10.0.0.0/24').length, 1);
  assert.equal(parseCidrList('10.0.0.5').length, 1, '不带前缀按单机 /32');
  assert.equal(parseCidrList('::1/128').length, 1);
  assert.equal(parseCidrList('0.0.0.0/0').length, 1, '显式写 /0 是管理员的选择，不能被误杀');
  assert.equal(parseCidrList('10.0.0.0/33').length, 0, '越界前缀');
  assert.equal(isValidCidrList('10.0.0.0/24, 192.168.1.0/24'), true);
  assert.equal(isValidCidrList('10.0.0.0/24 192.168.1.0/24'), true);
  assert.equal(isValidCidrList(''), true, '空串 = 不放行任何明文来源，仍然合法');
  assert.equal(parseCidrList('').length, 0);
  assert.equal(isValidCidrList('10.0.0.0/8/8'), false, '分段数超过 2');
});

test('v2.1.96 #1 源码里保留分段数与十进制格式两道判断', () => {
  const code = codeOnly(read('src/lib/access-guard.ts'));
  const body = sliceBetween(code, 'export function parseCidrList(', 'export function isValidCidrList(');
  assert.match(body, /const parts = item\.split\('\/'\);/, '缺分段数判断');
  assert.match(body, /if \(parts\.length > 2\) continue;/, '两段以上直接跳过');
  assert.match(body, /if \(bitsRaw !== undefined && !\/\^\\d\{1,3\}\$\/\.test\(bitsRaw\)\) continue;/, '前缀必须是 1–3 位十进制');
  // 旧的 `const [addr, bitsRaw] = item.split('/')` 不再直接把任意写法交给 Number
  assert.doesNotMatch(body, /Number\(bitsRaw\)[\s\S]{0,40}Number\.isInteger\(bits\)[\s\S]{0,40};\n\s*const mask[\s\S]{0,10}\bwhen\b/);
});

// ================================================================ 2. 销售开单持锁复查

test('v2.1.96 #2 销售开单持锁后复查商品 is_active 与规格 is_disabled', () => {
  const code = codeOnly(read('src/app/api/sales/route.ts'));
  // 锁定行查询要把 is_active 一起读回来
  assert.match(code, /SELECT id, name, stock_qty::float8 AS stock_qty, has_multi_spec, is_active FROM products WHERE id = \$\{pid\}/, '锁定查询缺 is_active');
  assert.match(code, /has_multi_spec: boolean; is_active: boolean \}>/, '结果类型缺 is_active');
  // 非退货单：持锁后商品已停用要拒绝（v2.1.97 起用解密后的 lockedProd，判定字段不变）
  const prodCheck = code.indexOf('lockedProd.is_active !== true');
  assert.ok(prodCheck > 0, '缺持锁后的商品停用复查');
  assert.match(code.slice(prodCheck - 200, prodCheck + 40), /orderType !== 'RETURN'/, '退货单不该被停用拦截');
  // 规格同样复查
  assert.match(code, /if \(d\.orderType !== 'RETURN' && variants\[0\]\.is_disabled === true\) \{/, '缺持锁后的规格停用复查');
  // 事务外那段校验仍在（先给用户一个早失败提示）
  assert.match(code, /if \(d\.orderType !== 'RETURN' && !prod\.isActive\) throw new Error/, '事务外的早期校验不该被删');
});

// ================================================================ 3. 商品档案库存上限

test('v2.1.96 #3 商品档案的汇总库存与调账差值按 Decimal(12,2) 拦上限', () => {
  const code = codeOnly(read('src/app/api/products/[id]/route.ts'));
  assert.match(code, /import \{ MAX_DECIMAL_12_2, MAX_DECIMAL_12_4, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit \} from '@\/lib\/order-amount-limits';/);
  // 预估（事务外）
  const estimate = sliceBetween(code, 'const sumStock = Math.round(', 'updateData.stockQty = sumStock;');
  assert.match(estimate, /if \(exceedsDecimalLimit\(sumStock, MAX_DECIMAL_12_2\)\) \{/, '预估汇总库存未拦上限');
  assert.match(estimate, /status: 400/, '必须先回 400 而不是等 PostgreSQL 22003');
  // 持锁重算（事务内）
  const locked = sliceBetween(code, 'const totalVariantStock = parentVariants.reduce(', 'updateData.stockQty = Math.round(totalVariantStock');
  assert.match(locked, /if \(exceedsDecimalLimit\(totalVariantStock, MAX_DECIMAL_12_2\)\) \{/, '持锁重算未拦上限');
  // 调账差值写 InventoryLog 之前
  const logWrite = sliceBetween(code, 'const diff = Math.round((body.stockQty - oldStock) * 100) / 100;', 'await tx.inventoryLog.create({');
  assert.match(logWrite, /exceedsDecimalLimit\(Math\.abs\(diff\), MAX_DECIMAL_12_2\)/, 'changeQty 差值未拦上限');
});

// ================================================================ 4. 商品导入列上限

test('v2.1.96 #4 导入的 num() 带列上限、parseRate() 限 Decimal(12,4)', () => {
  const code = codeOnly(read('src/app/api/products/import/route.ts'));
  assert.match(code, /import \{[^}]*MAX_DECIMAL_12_2[^}]*\} from '@\/lib\/order-amount-limits';/);
  const num = sliceBetween(code, 'const num = (row: ExcelJS.Row', 'const parseRate = (raw: string)');
  assert.match(num, /max = MAX_DECIMAL_12_2/, 'num() 缺 max 参数');
  assert.match(num, /if \(exceedsDecimalLimit\(n, max\)\) \{ rowErrors\.push\(/, '超限必须记进 rowErrors');
  assert.match(num, /绝对值上限/, '提示要说明按绝对值判定（v2.1.97 起同时拦负向溢出）');
  const rate = sliceBetween(code, 'const parseRate = (raw: string)', 'function parseUnitInfo(');
  assert.match(rate, /if \(exceedsDecimalLimit\(n, MAX_DECIMAL_12_4\)\) return -1;/, '换算率未限 Decimal(12,4)');
  // 换算率提示要把上限讲出来
  assert.match(code, /应为大于 0 且不超过 \$\{MAX_DECIMAL_12_4_TEXT\} 的数字/);
});

test('v2.1.96 #4 多规格汇总库存在入库前按组校验，并在事务内再拦一道', () => {
  const code = codeOnly(read('src/app/api/products/import/route.ts'));
  const groupCheck = sliceBetween(code, 'for (const rows of multiSpecGroups.values()) {', 'if (rowErrors.length) {');
  assert.match(groupCheck, /const groupStock = sumMoney\(rows\.map\(\(row\) => row\.stockQty\)\)/, '缺按组汇总');
  assert.match(groupCheck, /if \(exceedsDecimalLimit\(groupStock, MAX_DECIMAL_12_2\)\) \{/, '缺上限判断');
  assert.match(groupCheck, /rowErrors\.push\(`第 \$\{rows\[0\]\.rowNo\} 行/, '违规行要带行号记进 rowErrors');
  // 创建路径
  const create = sliceBetween(code, 'const totalStock = Math.round(', 'const specSummary =');
  assert.match(create, /if \(exceedsDecimalLimit\(totalStock, MAX_DECIMAL_12_2\)\) \{/, 'totalStock 未拦上限');
  // 覆盖更新路径（库里现有规格 + 本次改后值）
  const update = sliceBetween(code, 'const remainingStock = Math.round(', 'await tx.product.update({');
  assert.match(update, /if \(exceedsDecimalLimit\(remainingStock, MAX_DECIMAL_12_2\)\) \{/, 'remainingStock 未拦上限');
});

// ================================================================ 5. 备份删除与轮换

test('v2.1.96 #5 deleteTenantBackup 用 deleteMany + count，轮换只统计真的删掉的', () => {
  const code = codeOnly(read('src/lib/tenant-backup.ts'));
  const del = sliceBetween(code, 'export async function deleteTenantBackup(', 'export async function rotateAutoBackups(');
  assert.match(del, /const removed = await publicPrisma\.tenantBackup\.deleteMany\(\{ where: \{ id \} \}\);/, '锁内必须用 deleteMany');
  assert.match(del, /if \(removed\.count === 0\) return null;/, 'count 为 0 要返回 null');
  assert.doesNotMatch(del, /tenantBackup\.delete\(\{ where: \{ id \} \}\)/, '旧的 delete 会抛 P2025');
  const rotate = sliceBetween(code, 'export async function rotateAutoBackups(', 'export async function readBackupContent(');
  assert.match(rotate, /let removed = 0;/, '缺计数器');
  assert.match(rotate, /if \(await deleteTenantBackup\(b\.id\)\) removed \+= 1;/, '必须只统计非 null');
  assert.match(rotate, /return removed;/);
  assert.doesNotMatch(rotate, /return extra\.length;/, '旧写法把没删掉的也算进去');
});

test('v2.1.96 #5 runDueTenantBackups 的轮换单独 try/catch，一个账套失败不影响后面的', () => {
  const code = codeOnly(read('src/lib/tenant-backup.ts'));
  const body = sliceBetween(code, 'export async function runDueTenantBackups(', 'const SCHEDULER_KEY');
  const rotateAt = body.indexOf('await rotateAutoBackups(');
  assert.ok(rotateAt > 0, '找不到轮换调用');
  const around = body.slice(Math.max(0, rotateAt - 400), rotateAt + 300);
  assert.match(around, /try \{\s*\n\s*const rotated = await rotateAutoBackups\(/, '轮换必须包在 try 里');
  assert.match(around, /catch \(err\) \{\s*\n\s*console\.error\(`\[ERP\]\[TENANT-BACKUP] 账套 \$\{tenant\.accountCode\} 定时备份轮换失败/, '失败要单独记日志');
  // ran 的计数在 try/catch 之后仍然加一
  assert.match(body.slice(rotateAt), /ran \+= 1;/, '备份成功就该计入 ran');
});

// ================================================================ 7. 超管二次验证弹窗

test('v2.1.96 #7 SuperAdminReauthDialog 入口同步上锁，finally 复位', () => {
  const code = codeOnly(read('src/components/superadmin/SuperAdminReauthDialog.tsx'));
  assert.match(code, /const busyRef = useRef\(false\);/, '缺同步闩');
  const body = sliceBetween(code, 'async function submit(e: React.FormEvent)', 'return (');
  assert.match(body, /if \(busyRef\.current\) return;/, '入口要判 ref');
  // 校验通过之后、发请求之前才上锁
  const lockAt = body.indexOf('busyRef.current = true;');
  const busyAt = body.indexOf('setBusy(true);');
  assert.ok(lockAt > 0 && busyAt > lockAt, '要先同步上锁再置 busy');
  assert.match(body, /finally \{\s*busyRef\.current = false;\s*setBusy\(false\);/s, 'finally 必须复位');
});

// ================================================================ 8. 收付款单据管理器

test('v2.1.96 #8 详情/编辑共用序号 + AbortController，仅最新请求能写回', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(code, /const detailSeq = useRef\(0\);/, '缺详情序号');
  assert.match(code, /const detailAbortRef = useRef<AbortController \| null>\(null\);/, '缺详情 AbortController');
  const editSig = 'async function openEditForm(id: string, preloaded?: FinanceOrderDetail)';
  for (const fn of ['async function openDetail(id: string)', editSig]) {
    const body = sliceBetween(code, fn, fn.startsWith('async function openDetail') ? editSig : 'async function openUnpaidPicker()');
    assert.match(body, /const seq = \+\+detailSeq\.current;/, `${fn} 缺序号自增`);
    assert.match(body, /detailAbortRef\.current\?\.abort\(\);/, `${fn} 没中止上一个请求`);
    assert.match(body, /fetch\(`\/api\/finance\/orders\/\$\{id\}`, \{ signal: controller\.signal \}\)/, `${fn} 的 fetch 没带 signal`);
    assert.match(body, /if \(seq !== detailSeq\.current\) return;/, `${fn} 没校验序号`);
  }
  // openDetail 写回前必须校验（setDetailOrder 之前）
  const detail = sliceBetween(code, 'async function openDetail(id: string)', editSig);
  const writeAt = detail.indexOf('setDetailOrder(d.order);');
  assert.ok(writeAt > 0);
  assert.ok(detail.lastIndexOf('if (seq !== detailSeq.current) return;', writeAt) > 0, 'setDetailOrder 之前必须比对序号');
  // openEditForm 在 setEditingId 之前也要再比一次
  const edit = sliceBetween(code, editSig, 'async function openUnpaidPicker()');
  const setIdAt = edit.indexOf('setEditingId(ord.id);');
  assert.ok(edit.lastIndexOf('if (seq !== detailSeq.current) return;', setIdAt) > 0, 'setEditingId 之前必须比对序号');
});

test('v2.1.96 #8 待核销弹窗与往来单位列表各自补序号 + AbortController', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(code, /const unpaidSeq = useRef\(0\);/, '缺待核销序号');
  assert.match(code, /const unpaidAbortRef = useRef<AbortController \| null>\(null\);/);
  const unpaid = sliceBetween(code, 'async function fetchUnpaidDocs(', 'function syncPayAmountFromAllocs(');
  assert.match(unpaid, /const seq = \+\+unpaidSeq\.current;/, 'fetchUnpaidDocs 缺序号');
  assert.match(unpaid, /\{ signal: controller\.signal \}/, 'fetchUnpaidDocs 缺 signal');
  assert.match(unpaid, /if \(seq !== unpaidSeq\.current\) return;/, 'fetchUnpaidDocs 没校验序号');
  assert.match(unpaid, /finally \{\s*if \(seq === unpaidSeq\.current\) setPickerLoading\(false\);/s, 'loading 只能由最新请求关掉');

  assert.match(code, /const partiesSeq = useRef\(0\);/, '缺往来单位序号');
  assert.match(code, /const partiesAbortRef = useRef<AbortController \| null>\(null\);/);
  const parties = sliceBetween(code, 'const loadParties = useCallback(', 'useEffect(() => {\n    if (mode === \'form\')');
  assert.match(parties, /const seq = \+\+partiesSeq\.current;/, 'loadParties 缺序号');
  assert.match(parties, /\{ signal: controller\.signal \}/, 'loadParties 缺 signal');
  assert.match(parties, /if \(seq !== partiesSeq\.current\) return;/, 'loadParties 没校验序号');
});

// ================================================================ 11. 账套备份面板

test('v2.1.96 #11 TenantBackupPanel 的保存策略 / 立即备份补同步闩，且锁在 appConfirm 之前', () => {
  const code = codeOnly(read('src/components/superadmin/TenantBackupPanel.tsx'));
  assert.match(code, /const busyTenantRef = useRef\(false\);/, '缺同步闩');
  const savePolicy = sliceBetween(code, 'async function savePolicy(', 'async function runNow(');
  assert.match(savePolicy, /if \(busyTenantRef\.current\) return;/, '入口要判 ref');
  const lockAt = savePolicy.indexOf('busyTenantRef.current = true;');
  const confirmAt = savePolicy.indexOf('await appConfirm(');
  assert.ok(lockAt > 0 && confirmAt > lockAt, '锁必须在 appConfirm 之前');
  assert.match(savePolicy, /finally \{\s*busyTenantRef\.current = false;/s, 'finally 必须复位');
  assert.doesNotMatch(savePolicy, /if \(busyTenant\) return;/, '旧的 state 判定已替换');
  const runNow = sliceBetween(code, 'async function runNow(', 'async function submitRestore(');
  assert.match(runNow, /if \(busyTenantRef\.current\) return;/);
  assert.match(runNow, /busyTenantRef\.current = true;/);
  assert.match(runNow, /finally \{\s*busyTenantRef\.current = false;/s);
});

// ================================================================ 12. 客户管理

test('v2.1.96 #12 CustomersView 的建/改/删/停用与欠款重算补同步 ref 锁', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  for (const ref of ['createCustomerBusyRef', 'editCustomerBusyRef', 'deleteCustomerBusyRef', 'toggleCustomerBusyRef', 'recalcDebtBusyRef']) {
    assert.match(code, new RegExp(`const ${ref} = useRef\\(false\\);`), `${ref} 未声明`);
    assert.match(code, new RegExp(`${ref}\\.current = true;`), `${ref} 未上锁`);
    assert.match(code, new RegExp(`finally \\{\\s*${ref}\\.current = false;`), `${ref} 未在 finally 复位`);
  }
  // 删除/停用：锁必须在 appConfirm 之前
  for (const [fn, end, ref] of [
    ['async function handleDeleteCustomer(', 'async function handleToggleCustomerEnabled(', 'deleteCustomerBusyRef'],
    ['async function handleToggleCustomerEnabled(', 'function openEditCustomer(', 'toggleCustomerBusyRef'],
  ] as const) {
    const body = sliceBetween(code, fn, end);
    const lockAt = body.indexOf(`${ref}.current = true;`);
    const confirmAt = body.indexOf('await appConfirm(');
    assert.ok(lockAt > 0, `${fn} 缺上锁`);
    assert.ok(confirmAt > lockAt, `${fn} 的锁必须在 appConfirm 之前`);
  }
  // 旧 state 判定已被替换
  assert.doesNotMatch(code, /if \(!editCustomer \|\| editSubmitting\) return;/);
  assert.doesNotMatch(code, /if \(createSubmitting\) return;/);
  assert.doesNotMatch(code, /if \(recalcSubmitting\) return;/);
});

// ================================================================ 13. 员工账号安全

test('v2.1.96 #13 员工停用 / 重设密码共用一个同步闩，停用的锁在确认框之前', () => {
  const code = codeOnly(read('src/components/modules/EmployeeAccountSecurityManager.tsx'));
  assert.match(code, /const actionBusyRef = useRef\(false\);/, '缺同步闩');
  const toggle = sliceBetween(code, 'async function toggleActive(', 'async function resetPassword(');
  const lockAt = toggle.indexOf('actionBusyRef.current = true;');
  const confirmAt = toggle.indexOf('await appConfirm(');
  assert.ok(lockAt > 0 && confirmAt > lockAt, 'toggleActive 的锁必须在 appConfirm 之前');
  assert.match(toggle, /finally \{\s*actionBusyRef\.current = false;/s);
  const reset = sliceBetween(code, 'async function resetPassword(', 'return (');
  assert.match(reset, /if \(!target \|\| actionBusyRef\.current\) return;/, '校验前判 ref');
  const resetLock = reset.indexOf('actionBusyRef.current = true;');
  const lengthCheck = reset.indexOf('if (newPassword !== confirmPassword)');
  assert.ok(resetLock > lengthCheck, '校验通过之后才上锁');
  assert.match(reset, /finally \{\s*actionBusyRef\.current = false;/s);
});

// ================================================================ 18. 邀请码

test('v2.1.96 #18 InviteCodePanel 新建与行操作各用同步闩，删除的锁在确认框之前', () => {
  const code = codeOnly(read('src/components/superadmin/InviteCodePanel.tsx'));
  assert.match(code, /const createBusyRef = useRef\(false\);/, '缺新建闩');
  assert.match(code, /const rowBusyRef = useRef\(false\);/, '缺行操作闩');
  const create = sliceBetween(code, 'async function create(e: React.FormEvent)', 'async function patch(');
  assert.match(create, /if \(createBusyRef\.current\) return;/);
  assert.match(create, /finally \{\s*createBusyRef\.current = false;/s);
  assert.doesNotMatch(create, /if \(creating\) return;/);
  const patch = sliceBetween(code, 'async function patch(', 'async function remove(');
  assert.match(patch, /if \(rowBusyRef\.current\) return;/);
  assert.match(patch, /finally \{\s*rowBusyRef\.current = false;/s);
  const remove = sliceBetween(code, 'async function remove(', 'async function copy(');
  const lockAt = remove.indexOf('rowBusyRef.current = true;');
  const confirmAt = remove.indexOf('await appConfirm(');
  assert.ok(lockAt > 0 && confirmAt > lockAt, 'remove 的锁必须在 appConfirm 之前');
});

// ================================================================ 19. 其余 Web 写操作

test('v2.1.96 #19 商品删除补同步闩且锁在确认框之前', () => {
  const code = codeOnly(read('src/components/modules/ProductsView.tsx'));
  assert.match(code, /const deletingRef = useRef\(false\);/, '缺同步闩');
  const body = sliceBetween(code, 'async function handleDeleteProduct(', 'return (');
  const lockAt = body.indexOf('deletingRef.current = true;');
  const confirmAt = body.indexOf('await appConfirm(');
  assert.ok(lockAt > 0 && confirmAt > lockAt, '锁必须在 appConfirm 之前');
  assert.match(body, /finally \{\s*deletingRef\.current = false;/s);
});

test('v2.1.96 #19 销售单编辑器快速建客户补同步闩', () => {
  const code = codeOnly(read('src/components/modules/SalesOrderEditor.tsx'));
  assert.match(code, /const quickCustomerBusyRef = useRef\(false\);/, '缺同步闩');
  const body = sliceBetween(code, 'async function handleQuickCreateCustomer(', 'async function loadDrafts(');
  assert.match(body, /if \(!newCustName\.trim\(\) \|\| quickCustomerBusyRef\.current\) return;/);
  assert.match(body, /finally \{\s*quickCustomerBusyRef\.current = false;/s);
});

test('v2.1.96 #19 打印模板设为默认 / 删除补同步闩，删除的锁在确认框之前', () => {
  const code = codeOnly(read('src/components/print/PrintTemplatesManager.tsx'));
  assert.match(code, /const templateBusyRef = useRef\(false\);/, '缺同步闩');
  const setDefault = sliceBetween(code, 'async function setDefault(', 'async function deleteTpl(');
  assert.match(setDefault, /if \(templateBusyRef\.current\) return;/);
  const del = sliceBetween(code, 'async function deleteTpl(', 'function handleExportOne(');
  const lockAt = del.indexOf('templateBusyRef.current = true;');
  const confirmAt = del.indexOf('await appConfirm(');
  assert.ok(lockAt > 0 && confirmAt > lockAt, 'deleteTpl 的锁必须在 appConfirm 之前');
  assert.match(del, /finally \{\s*templateBusyRef\.current = false;/s);
});

test('v2.1.96 #19 超管控制台四处写操作补同步闩，主账号快捷操作的锁在确认框之前', () => {
  const code = codeOnly(read('src/components/SuperAdminWorkspace.tsx'));
  assert.match(code, /const superAdminBusyRef = useRef\(false\);/, '缺同步闩');
  // v2.2.38：重置密码/解绑 2FA/启停用户改走 SuperAdminReauthDialog 二次验证，请求本身统一在 submitTenantReauth 里发
  // （旧版本直接在 handleForceResetPassword / handleUserQuickAction 里 fetch）。
  const reset = sliceBetween(code, 'async function submitTenantReauth(', 'async function handleUserQuickAction(');
  assert.match(reset, /if \(superAdminBusyRef\.current\) return/);
  assert.match(reset, /finally \{\s*superAdminBusyRef\.current = false;/s);
  const resetForm = sliceBetween(code, 'async function handleForceResetPassword(', 'async function submitTenantReauth(');
  assert.match(resetForm, /setTenantReauth\(\{/, '重置密码必须先弹超管二次验证');
  const quick = sliceBetween(code, 'async function handleUserQuickAction(', 'async function handleUpdateSelfPassword(');
  assert.match(quick, /setTenantReauth\(\{ kind: action, tenant: targetTenant, user: u \}\)/, '解绑 2FA/启停用户先弹超管二次验证');
  assert.match(quick, /unlock_login/, '解除登录锁定仍可直接执行');
  const selfPwd = sliceBetween(code, 'async function handleUpdateSelfPassword(', 'async function handleToggleSelf2fa(');
  assert.match(selfPwd, /if \(superAdminBusyRef\.current\) return;/);
  assert.match(selfPwd, /finally \{\s*setTotpCode\(''\);\s*superAdminBusyRef\.current = false;/s);
  const twofa = sliceBetween(code, 'async function handleToggleSelf2fa(', 'return (');
  assert.match(twofa, /if \(superAdminBusyRef\.current\) return;/);
  assert.match(twofa, /finally \{\s*superAdminBusyRef\.current = false;/s);
});

test('v2.1.96 #19 设备会话管理的限额保存与踢下线补同步闩，确认按钮绑 disabled', () => {
  const code = codeOnly(read('src/components/modules/DeviceSessionsManager.tsx'));
  assert.match(code, /const busyRef = useRef\(false\);/, '缺同步闩');
  const save = sliceBetween(code, 'async function saveLimits(', 'async function revoke(');
  assert.match(save, /if \(busyRef\.current\) return;/, 'saveLimits 缺入口判定');
  const valuesAt = save.indexOf('const values = {');
  const lockAt = save.indexOf('busyRef.current = true;');
  assert.ok(lockAt > valuesAt, '限额校验通过之后才上锁');
  assert.match(save, /finally \{\s*busyRef\.current = false;/s);
  const revoke = sliceBetween(code, 'async function revoke(', 'return (');
  assert.match(revoke, /if \(busyRef\.current\) return;/, 'revoke 缺入口判定');
  assert.match(revoke, /finally \{\s*busyRef\.current = false;/s);
  // 确认踢下线按钮同步绑定 disabled
  const raw = read('src/components/modules/DeviceSessionsManager.tsx');
  assert.match(raw, /<button type="button" disabled=\{removing !== ''\} onClick=\{\(\) => void revoke\(confirmSession\)\}/, '确认按钮要绑 disabled');
});
