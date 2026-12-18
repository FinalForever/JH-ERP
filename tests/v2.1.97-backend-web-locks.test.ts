import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import { TENANT_BACKUP_EXCLUDED_TABLES } from '../src/lib/tenant-backup';
import { MAX_DECIMAL_12_2, exceedsDecimalLimit } from '../src/lib/order-amount-limits';

/**
 * v2.1.97 回归单测：19 项全仓审查清单里的后端 / 核心库 / Web 前端部分
 * （第 1–12、14–16 项；第 13、17–19 项见 mobile/tests/v2.1.97-mobile-native-locks.test.mjs）
 *
 *  1. `device_sessions` 不进账套备份，恢复时把未撤销的会话全部置为撤销。
 *  2. 销售开单持锁后的商品名先解密再用（不再把 `enc:v1:` 密文拼进错误提示）。
 *  3. Excel 商品导入的数量按绝对值拦上限，库存调整流水写库前拦差值。
 *  4. 进货开单/查看/改单共用单据详情序号 + AbortController。
 *  5. 客户收款弹窗补 collectSeq / collectAbortRef，关闭与卸载都作废在途请求。
 *  6. 收付款单的附件上传与详情备注补同步 useRef 闩。
 *  7. IP 归属地库的删除（appConfirm 之前）/ 下载 / 上传补 busyRef。
 *  8. 账号与安全的二次验证、双重验证、改密码、全量备份 5 处补同步 useRef 闩。
 *  9. 商品档案多规格分支写 InventoryLog 前拦差值上限。
 * 10. 盘点写入前拦 diffQty / actualQty 与多规格父库存汇总。
 * 11. 销售导入拦行级成本/毛利、单据级合计、出入库数量与多规格父库存汇总。
 * 12. 开单与改单在 applyRoundingRule 之后再拦一次应收金额。
 * 14. 登录页 4 个提交与设备恢复按钮补同步闩。
 * 15. 超管控制台的平台开关与账套备注补同步闩（备注的锁在 appPrompt 之前）。
 * 16. 通知中心、平台设置、商品字段配置 3 处保存补同步锁。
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

// ================================================================ 1. 设备会话不进备份

test('v2.1.97 #1 device_sessions 在备份排除名单里，恢复时只把未撤销会话置为撤销', () => {
  assert.ok(TENANT_BACKUP_EXCLUDED_TABLES.has('device_sessions'), 'device_sessions 必须排除在账套备份之外');
  const code = codeOnly(read('src/lib/tenant-backup.ts'));
  // 存在性判断要用未过滤的全量表列表：device_sessions 本身就在排除名单里，
  // 只看过滤后的 current 永远拿不到它。
  assert.match(code, /const allTables = await listTables\(tx, targetSchema\);/, '缺未过滤的全量表列表');
  assert.match(code, /const current = allTables\.filter\(\(t\) => !TENANT_BACKUP_EXCLUDED_TABLES\.has\(t\)\);/, 'current 应基于 allTables 过滤');
  const step4 = sliceBetween(code, "if (allTables.includes('device_sessions')) {", '},\n      { timeout: TX_TIMEOUT_MS');
  assert.match(step4, /if \(allTables\.includes\('device_sessions'\)\) \{/, '步骤 4 应按全量表列表判断 device_sessions');
  assert.match(step4, /UPDATE \$\{qi\(targetSchema\)\}\."device_sessions" SET "revoked_at" = NOW\(\) WHERE "revoked_at" IS NULL/, '恢复后必须撤销所有未撤销的设备会话');
  assert.match(step4, /const deviceCols = await listColumns\(tx, targetSchema, 'device_sessions'\);/, '字段存在性要先查');
  // 备份侧仍从过滤后的表列表取数据（不能把会话写进备份文件）
  assert.match(code, /const tables = \(await listTables\(tx, schema\)\)\.filter\(\(t\) => !TENANT_BACKUP_EXCLUDED_TABLES\.has\(t\)\);/, '备份导出仍只写排除后的表');
});

// ================================================================ 2. 锁定商品名先解密

test('v2.1.97 #2 销售开单持锁读到的商品名先解密再用（错误提示里不留密文）', () => {
  const code = codeOnly(read('src/app/api/sales/route.ts'));
  assert.match(code, /const lockedProd = decryptResultDeep\(lockedProds\)\[0\];/, '缺 decryptResultDeep(lockedProds)');
  assert.match(code, /商品“\$\{lockedProd\.name\}”已停用/, '错误提示要用解密后的名字');
  assert.doesNotMatch(code, /lockedProds\[0\]\.name/, '不能再直接用 $queryRaw 的 name（密文）');
  assert.doesNotMatch(code, /lockedProds\[0\]\.is_active/, '状态判断也要用解密后的对象');
  // customer 那条同款写法仍在（说明引入的解密工具与既有写法一致）
  assert.match(code, /const customer = decryptResultDeep\(lockedCustomers\)\[0\];/);
});

// ================================================================ 3. 商品导入的上限

test('v2.1.97 #3 商品导入的 num() 按绝对值判定，库存调整流水写库前拦差值', () => {
  const code = codeOnly(read('src/app/api/products/import/route.ts'));
  const num = sliceBetween(code, 'const num = (row: ExcelJS.Row', 'const parseRate = (raw: string)');
  // 旧写法 `n > max` 只拦正向：库存列 min = -Infinity，-1e20 能过校验
  assert.match(num, /if \(exceedsDecimalLimit\(n, max\)\) \{ rowErrors\.push\(/, 'num() 必须按绝对值拦');
  assert.doesNotMatch(num, /if \(n > max\) \{/, '旧的单向判定要换掉');
  assert.match(num, /绝对值上限/, '提示要说清是按绝对值');
  // 单规格覆盖更新的库存调整流水
  const singleLog = sliceBetween(code, 'const diffQty = Math.round((afterQty - beforeQty) * 100) / 100;', 'stockLogs.push({');
  assert.match(singleLog, /if \(exceedsDecimalLimit\(diffQty, MAX_DECIMAL_12_2\)\) \{/, '单规格差值未拦上限');
  // 多规格覆盖更新的库存调整流水
  const multiLog = sliceBetween(code, 'const diffQty = Math.round((afterQty - beforeQty) * 100) / 100;\n', 'multiStockLogs.push({');
  assert.match(multiLog, /if \(exceedsDecimalLimit\(diffQty, MAX_DECIMAL_12_2\)\) \{/, '多规格差值未拦上限');
  // 两条流水都改用已校验过的 diffQty 变量
  assert.match(code, /stockLogs\.push\(\{ productId: item\.id, changeQty: diffQty,/);
  assert.match(code, /multiStockLogs\.push\(\{ productId: existingProdId, variantId: old\.id, changeQty: diffQty,/);
});

// ================================================================ 4. 进货单详情竞态

test('v2.1.97 #4 进货开单/查看/改单共用 orderDetailSeq 与 orderDetailAbortRef', () => {
  const code = codeOnly(read('src/components/modules/PurchasesView.tsx'));
  assert.match(code, /const orderDetailSeq = useRef\(0\);/, '缺 orderDetailSeq');
  assert.match(code, /const orderDetailAbortRef = useRef<AbortController \| null>\(null\);/, '缺 orderDetailAbortRef');

  for (const [name, next] of [
    ['async function openCreateOrder()', 'async function openViewOrder('],
    ['async function openViewOrder(', 'async function openEditOrder('],
    ['async function openEditOrder(', 'async function handleVoidOrder('],
  ] as const) {
    const body = sliceBetween(code, name, next);
    const lock = body.indexOf('const seq = ++orderDetailSeq.current;');
    assert.ok(lock >= 0, `${name} 缺序号自增`);
    assert.match(body, /orderDetailAbortRef\.current\?\.abort\(\);/, `${name} 缺中止上一次请求`);
    assert.match(body, /const controller = new AbortController\(\);/, `${name} 缺新的 AbortController`);
  }

  // 查看与改单的 fetch 必须带上 signal
  const view = sliceBetween(code, 'async function openViewOrder(', 'async function openEditOrder(');
  assert.match(view, /fetch\(`\/api\/purchases\/\$\{order\.id\}`, \{ signal: controller\.signal \}\)/, '查看缺 signal');
  const edit = sliceBetween(code, 'async function openEditOrder(', 'async function handleVoidOrder(');
  assert.match(edit, /fetch\(`\/api\/purchases\/\$\{order\.id\}`, \{ signal: controller\.signal \}\)/, '改单缺 signal');
  // 每个 await 之后都要比对序号
  assert.match(view, /const d = await res\.json\(\)\.catch\(\(\) => \(\{\}\)\);\s*if \(seq !== orderDetailSeq\.current\) return;/, '查看缺 await 后的序号比对');
  assert.match(edit, /await loadEditorBaseData\(controller\.signal, seq, target\.supplierId, target\.accountId, target\.supplierName(?:, true)?\);\s*if \(seq !== orderDetailSeq\.current\) return;/, '改单缺基础数据加载后的序号比对');
  const create = sliceBetween(code, 'async function openCreateOrder()', 'async function openViewOrder(');
  assert.match(create, /await loadEditorBaseData\(controller\.signal, seq\);\s*if \(seq !== orderDetailSeq\.current\) return;/, '开单缺基础数据加载后的序号比对');
});

// ================================================================ 5. 收款弹窗竞态

test('v2.1.97 #5 客户收款弹窗补 collectSeq / collectAbortRef，关闭与卸载都作废在途请求', () => {
  const code = codeOnly(read('src/components/modules/CustomersView.tsx'));
  assert.match(code, /const collectSeq = useRef\(0\);/, '缺 collectSeq');
  assert.match(code, /const collectAbortRef = useRef<AbortController \| null>\(null\);/, '缺 collectAbortRef');
  const open = sliceBetween(code, 'async function openCollect(', 'function closeCollect(');
  assert.match(open, /const seq = \+\+collectSeq\.current;/, 'openCollect 缺序号自增');
  assert.match(open, /collectAbortRef\.current = controller;/, 'openCollect 缺保存 controller');
  assert.match(open, /signal: controller\.signal/, '两个请求都要带 signal');
  assert.match(open, /if \(seq !== collectSeq\.current\) return;/, '写回前必须比对序号');
  const close = sliceBetween(code, 'function closeCollect()', 'async function openCustomerView(');
  assert.match(close, /collectSeq\.current \+= 1;/, 'closeCollect 必须作废在途请求');
  assert.match(close, /collectAbortRef\.current\?\.abort\(\);/, 'closeCollect 必须 abort');
  assert.match(close, /setCollectTarget\(null\);/, 'closeCollect 关闭弹窗');
  // 卸载时作废
  // v2.1.98：同一 cleanup 也清理客户详情（viewSeq / viewAbortRef），collectSeq 的两行顺序不变
  assert.match(code, /useEffect\(\(\) => \(\) => \{\s*collectSeq\.current \+= 1;\s*collectAbortRef\.current\?\.abort\(\);/, '缺卸载清理');
  // 三处关闭入口都走 closeCollect，不再直接 setCollectTarget(null)
  assert.equal((code.match(/setCollectTarget\(null\)/g) || []).length, 1, '只剩 closeCollect 里那一次 setCollectTarget(null)');
  assert.match(code, /onClick=\{closeCollect\}/, '取消与右上角关闭要走 closeCollect');
});

// ================================================================ 6. 收付款附件与备注

test('v2.1.97 #6 收付款单的附件上传与详情备注补同步闩', () => {
  const code = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(code, /const uploadBusyRef = useRef\(false\);/, '缺 uploadBusyRef');
  assert.match(code, /const detailRemarkBusyRef = useRef\(false\);/, '缺 detailRemarkBusyRef');
  const upload = sliceBetween(code, 'async function uploadFiles(', 'function applyFinanceOrderToForm(');
  assert.match(upload, /if \(uploadBusyRef\.current\) return;\s*uploadBusyRef\.current = true;/, '上传入口缺同步闩');
  assert.match(upload, /finally \{\s*uploadBusyRef\.current = false;/, '上传缺 finally 复位');
  const remark = sliceBetween(code, 'async function saveDetailRemark()', 'function handleExportExcel(');
  assert.match(remark, /if \(detailRemarkBusyRef\.current\) return;\s*detailRemarkBusyRef\.current = true;/, '备注入口缺同步闩');
  assert.doesNotMatch(remark, /if \(!detailOrder \|\| !canMutate \|\| savingDetailRemark\) return;/, '旧的 state 判定要换掉');
  assert.match(remark, /finally \{\s*detailRemarkBusyRef\.current = false;/, '备注缺 finally 复位');
});

// ================================================================ 7. IP 归属地库

test('v2.1.97 #7 IP 归属地库的删除 / 下载 / 上传补 busyRef（删除的锁在 appConfirm 之前）', () => {
  const code = codeOnly(read('src/components/modules/IpDatabaseManager.tsx'));
  assert.match(code, /const busyRef = useRef\(false\);/, '缺 busyRef');
  const call = sliceBetween(code, 'async function call(', 'async function upload(');
  assert.match(call, /if \(busyRef\.current\) return;\s*busyRef\.current = true;/, 'call 入口缺同步闩');
  assert.match(call, /finally \{\s*if \(!alreadyLocked\) busyRef\.current = false;/, 'call 的 finally 要按 alreadyLocked 复位');
  assert.match(call, /alreadyLocked = false/, 'call 需要 alreadyLocked 参数，避免删除按钮重复上锁');
  const upload = sliceBetween(code, 'async function upload(file: File)', 'const savedOrder =');
  assert.match(upload, /if \(busyRef\.current\) return;\s*busyRef\.current = true;/, 'upload 入口缺同步闩');
  assert.match(upload, /finally \{\s*busyRef\.current = false;/, 'upload 缺 finally 复位');
  // 删除按钮：锁在 appConfirm 之前拿，finally 释放
  const del = sliceBetween(code, 'onClick={async () => {', 'className="self-start sm:self-auto inline-flex');
  const afterLock = del.indexOf('busyRef.current = true;');
  const confirmAt = del.indexOf('await appConfirm(');
  assert.ok(afterLock >= 0, '删除按钮缺同步闩');
  assert.ok(confirmAt > afterLock, '锁必须在 appConfirm 之前拿');
  assert.match(del, /await call\(`del:\$\{kind\}`, \{ method: 'DELETE' \}, `\$\{IP_DB_API\}\?kind=\$\{kind\}`, `已删除 \$\{IP_KIND_NAMES\[kind\]\}，立即生效`, true\)/, '删除要传 alreadyLocked=true');
  assert.match(del, /finally \{\s*busyRef\.current = false;/, '删除缺 finally 释放');
});

// ================================================================ 8. 账号与安全 5 处

test('v2.1.97 #8 二次验证 / 双重验证 / 改密码 / 全量备份 5 处补同步闩', () => {
  const code = codeOnly(read('src/components/modules/SettingsView.tsx'));
  const cases = [
    { fn: 'async function handleReauthSubmit(', end: 'async function handleSystemInitReauthSubmit(', ref: 'reauthBusyRef', exit: 'return;' },
    { fn: 'async function handleSystemInitReauthSubmit(', end: 'function handleSystemInitAccessExpired(', ref: 'initReauthBusyRef', exit: 'return;' },
    { fn: "async function handleToggle2fa(action: 'enable' | 'disable') {", end: 'async function handlePasswordChange(', ref: 'totpBusyRef', exit: 'return;' },
    { fn: 'async function handlePasswordChange(', end: 'async function downloadSystemBackup(', ref: 'passwordBusyRef', exit: 'return;' },
    { fn: 'async function downloadSystemBackup()', end: 'async function importSystemBackup(', ref: 'systemBackupBusyRef', exit: 'return false;' },
  ];
  for (const { fn, end, ref, exit } of cases) {
    assert.match(code, new RegExp(`const ${ref} = useRef\\(false\\);`), `${ref} 未声明`);
    const body = sliceBetween(code, fn, end);
    const guard = body.indexOf(`if (${ref}.current) ${exit}`);
    assert.ok(guard >= 0 && guard < 600, `${ref} 缺入口判定`);
    assert.match(body, new RegExp(`${ref}\\.current = true;`), `${ref} 未上锁`);
    assert.match(body, new RegExp(`finally \\{[\\s\\S]{0,120}${ref}\\.current = false;`), `${ref} 未在 finally 复位`);
  }
  // 改密码：校验分支也要把锁放回去，否则一次「两次密码不一致」就永久锁死表单
  const pwd = sliceBetween(code, 'async function handlePasswordChange(', 'async function downloadSystemBackup(');
  const mismatch = pwd.indexOf('两次输入的新密码不一致');
  assert.match(pwd.slice(mismatch - 200, mismatch), /passwordBusyRef\.current = false;/, '校验失败必须释放锁');
});

// ================================================================ 9. 商品档案多规格流水

test('v2.1.97 #9 商品档案多规格分支写 InventoryLog 前拦差值上限', () => {
  const code = codeOnly(read('src/app/api/products/[id]/route.ts'));
  const branch = sliceBetween(code, 'if (stockWasExplicitlyChanged && Math.abs(afterQty - beforeQty) > 0.0001) {', 'keepIds.push(v.id);');
  assert.match(branch, /const diffQty = Math\.round\(\(afterQty - beforeQty\) \* 100\) \/ 100;/, '缺 diffQty');
  assert.match(branch, /if \(exceedsDecimalLimit\(diffQty, MAX_DECIMAL_12_2\)\) \{/, '多规格差值未拦上限');
  assert.match(branch, /changeQty: diffQty/, '流水要用已校验的差值');
  // 新建规格的期初库存同列（changeQty）也要拦：判定必须在 create 之前
  const created = code.indexOf('const createdV = await tx.productVariant.create({');
  const stockGuard = code.lastIndexOf('exceedsDecimalLimit(Number(vData.stockQty), MAX_DECIMAL_12_2)', created);
  assert.ok(stockGuard > 0 && stockGuard < created, '新建规格期初库存未在写库前拦上限');
  assert.match(code.slice(stockGuard, created), /请分批录入/);
});

// ================================================================ 10. 盘点上限

test('v2.1.97 #10 盘点写入前拦 diffQty / actualQty 与多规格父库存汇总', () => {
  const code = codeOnly(read('src/app/api/inventory/route.ts'));
  assert.match(code, /import \{ MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, exceedsDecimalLimit \} from '@\/lib\/order-amount-limits';/);
  const body = sliceBetween(code, 'const actualQty = round2(row.actualQty);', 'createdItems.push({');
  const diffGuard = body.indexOf('if (exceedsDecimalLimit(diffQty, MAX_DECIMAL_12_2)) {');
  const stockWrite = body.indexOf('await tx.productVariant.update(');
  assert.ok(diffGuard >= 0 && diffGuard < stockWrite, 'diffQty 必须在写库前拦');
  assert.match(body, /if \(exceedsDecimalLimit\(actualQty, MAX_DECIMAL_12_2\)\) \{/, '实盘数量未拦上限');
  const parent = body.indexOf('const parentStockQty = round2(');
  assert.ok(parent >= 0, '缺 parentStockQty 变量');
  assert.match(body.slice(parent), /if \(exceedsDecimalLimit\(parentStockQty, MAX_DECIMAL_12_2\)\) \{/, '父库存汇总未拦上限');
  assert.match(body.slice(parent), /stockQty: parentStockQty/, '父档案要用已校验的汇总值');
});

// ================================================================ 11. 销售导入的上限

test('v2.1.97 #11 销售导入拦行级成本/毛利、单据合计、出入库数量与父库存汇总', () => {
  const code = codeOnly(read('src/app/api/sales/import/route.ts'));
  // v2.1.98：再补 assertQtyWithinLimit 拦单据总数量
  assert.match(code, /import \{ MAX_DECIMAL_12_2, MAX_DECIMAL_12_2_TEXT, assertDocumentAmountWithinLimit, assertQtyWithinLimit, exceedsDecimalLimit \} from '@\/lib\/order-amount-limits';/);
  // 行级
  const line = sliceBetween(code, 'const costAmount = round2(baseQty * prodInfo.cost);', 'resolvedItems.push({');
  assert.match(line, /if \(exceedsDecimalLimit\(costAmount, MAX_DECIMAL_12_2\) \|\| exceedsDecimalLimit\(grossProfit, MAX_DECIMAL_12_2\)\) \{/, '行级成本/毛利未拦');
  // 单据合计
  assert.match(code, /assertDocumentAmountWithinLimit\(totalCost, '成本金额合计'\);/, '成本合计未拦');
  assert.match(code, /assertDocumentAmountWithinLimit\(grossProfit, '毛利合计'\);/, '毛利合计未拦');
  // 出入库数量
  const stock = sliceBetween(code, 'const changeQty = round2(round2(item.qty * item.unitRate) * stockSign);', 'if (item.variantId) {');
  assert.match(stock, /if \(exceedsDecimalLimit\(changeQty, MAX_DECIMAL_12_2\)\) \{/, 'changeQty 未拦上限');
  // 多规格父库存汇总
  const parent = sliceBetween(code, 'const parentQty = round2(variants.reduce(', 'await tx.product.update({ where: { id: item.productId }, data: { stockQty: parentQty } });');
  assert.match(parent, /if \(exceedsDecimalLimit\(parentQty, MAX_DECIMAL_12_2\)\) \{/, 'parentQty 未拦上限');
  // 旧本地常量改为复用统一常量
  assert.match(code, /const SALES_IMPORT_MAX_DECIMAL = MAX_DECIMAL_12_2;/, '本地上限常量要复用统一常量');
});

// ================================================================ 12. 取整后的应收

test('v2.1.97 #12 开单与改单在 applyRoundingRule 之后再拦一次应收金额', () => {
  const create = codeOnly(read('src/app/api/sales/route.ts'));
  const createBody = sliceBetween(create, "const receivableAmount = d.orderType === 'SALE' ? applyRoundingRule(", 'const settlement = calculateSalesSettlement({');
  assert.match(createBody, /assertDocumentAmountWithinLimit\(receivableAmount, '应收金额'\);/, '开单缺取整后的应收上限');

  const edit = codeOnly(read('src/app/api/sales/[id]/route.ts'));
  const editBody = sliceBetween(edit, "const receivableAmount =\n        oldOrder.orderType === 'SALE' ? applyRoundingRule(", 'const settlement = calculateSalesSettlement({');
  assert.match(editBody, /assertDocumentAmountWithinLimit\(receivableAmount, '应收金额'\);/, '改单缺取整后的应收上限');
});

// ================================================================ 14. 登录页

test('v2.1.97 #14 登录 / 注册 / 超管初始化与设备恢复补同步闩', () => {
  const code = codeOnly(read('src/app/login/page.tsx'));
  assert.match(code, /const submitBusyRef = useRef\(false\);/, '缺 submitBusyRef');
  assert.match(code, /const recoveryBusyRef = useRef\(false\);/, '缺 recoveryBusyRef');
  for (const [fn, end] of [
    ['async function handleLogin(', 'async function handleDeviceRecovery('],
    ['async function handleSuperAdminSetup(', 'async function handleSuperAdminLogin('],
    ['async function handleSuperAdminLogin(', 'async function handleRegister('],
    ['async function handleRegister(', 'return (\n'],
  ] as const) {
    const body = sliceBetween(code, fn, end);
    assert.match(body, /if \(submitBusyRef\.current\) return;\s*submitBusyRef\.current = true;/, `${fn} 缺同步闩`);
    assert.match(body, /finally \{\s*submitBusyRef\.current = false;/, `${fn} 缺 finally 复位`);
  }
  const recovery = sliceBetween(code, 'async function handleDeviceRecovery(', 'async function handleSuperAdminSetup(');
  assert.match(recovery, /if \(recoveryBusyRef\.current\) return;\s*recoveryBusyRef\.current = true;/, '设备恢复缺同步闩');
  assert.match(recovery, /if \(!selected\) \{\s*recoveryBusyRef\.current = false;\s*return;\s*\}/, '找不到会话时必须释放锁');
  assert.match(recovery, /finally \{\s*recoveryBusyRef\.current = false;/, '设备恢复缺 finally 复位');
});

// ================================================================ 15. 超管控制台

test('v2.1.97 #15 平台开关与账套备注复用 superAdminBusyRef（备注的锁在 appPrompt 之前）', () => {
  const code = codeOnly(read('src/components/SuperAdminWorkspace.tsx'));
  assert.match(code, /const superAdminBusyRef = useRef\(false\);/, '缺 superAdminBusyRef');
  const sw = sliceBetween(code, 'async function savePlatformSwitch()', 'async function handleCreateTenant(');
  assert.match(sw, /if \(superAdminBusyRef\.current\) return;\s*superAdminBusyRef\.current = true;/, '平台开关缺同步闩');
  assert.match(sw, /finally \{\s*superAdminBusyRef\.current = false;/, '平台开关缺 finally 复位');
  const remark = sliceBetween(code, 'async function editTenantRemark(', 'function deleteTenant(');
  const lock = remark.indexOf('superAdminBusyRef.current = true;');
  const prompt = remark.indexOf('await appPrompt(');
  assert.ok(lock >= 0, '备注缺同步闩');
  assert.ok(prompt > lock, '锁必须在 appPrompt 之前拿');
  assert.match(remark, /finally \{\s*superAdminBusyRef\.current = false;/, '备注缺 finally 复位');
});

// ================================================================ 16. 三处配置保存

test('v2.1.97 #16 通知中心 / 平台设置 / 商品字段配置的保存补同步锁', () => {
  const notify = codeOnly(read('src/components/notifications/NotificationCenterPanel.tsx'));
  assert.match(notify, /const saveBusyRef = useRef\(false\);/, '通知中心缺 saveBusyRef');
  assert.match(notify, /const testBusyRef = useRef\(false\);/, '通知中心缺 testBusyRef');
  const save = sliceBetween(notify, 'async function save()', 'async function test(');
  assert.match(save, /if \(saveBusyRef\.current\) return;\s*saveBusyRef\.current = true;/, '通知保存缺同步闩');
  assert.match(save, /finally \{ saveBusyRef\.current = false; setBusy\(false\); \}/, '通知保存缺 finally 复位');
  const sendTest = sliceBetween(notify, 'async function test(channel: Channel)', 'if (!config && !error)');
  assert.match(sendTest, /if \(testBusyRef\.current\) return;\s*testBusyRef\.current = true;/, '发送测试缺同步闩');
  assert.match(sendTest, /finally \{ testBusyRef\.current = false; setTesting\(''\); \}/, '发送测试缺 finally 复位');

  const platform = codeOnly(read('src/components/superadmin/PlatformBackupSettings.tsx'));
  assert.match(platform, /const savingBusyRef = useRef\(false\);/, '平台设置缺 savingBusyRef');
  const platformSave = sliceBetween(platform, 'async function save(event: FormEvent<HTMLFormElement>)', 'if (loading) {');
  assert.match(platformSave, /if \(savingBusyRef\.current\) return;\s*savingBusyRef\.current = true;/, '平台设置缺同步闩');
  assert.match(platformSave, /finally \{\s*savingBusyRef\.current = false;/, '平台设置缺 finally 复位');

  const editor = codeOnly(read('src/components/modules/ProductEditor.tsx'));
  assert.match(editor, /const savingCfgRef = useRef\(false\);/, '商品字段配置缺 savingCfgRef');
  const cfg = sliceBetween(editor, 'async function saveFieldConfig()', 'function handleConfirmAddAttr(');
  assert.match(cfg, /if \(savingCfgRef\.current\) return;\s*savingCfgRef\.current = true;/, '字段配置缺同步闩');
  assert.match(cfg, /finally \{\s*savingCfgRef\.current = false;/, '字段配置缺 finally 复位');
});

// ================================================================ 上限判定的行为

test('v2.1.97 exceedsDecimalLimit 同时拦正向与负向溢出（含 NaN / Infinity）', () => {
  assert.equal(MAX_DECIMAL_12_2, 9_999_999_999.99);
  assert.equal(exceedsDecimalLimit(9_999_999_999.99, MAX_DECIMAL_12_2), false, '上限本身放行');
  assert.equal(exceedsDecimalLimit(-9_999_999_999.99, MAX_DECIMAL_12_2), false, '下限本身放行');
  assert.equal(exceedsDecimalLimit(1e10, MAX_DECIMAL_12_2), true, '正向溢出');
  assert.equal(exceedsDecimalLimit(-1e10, MAX_DECIMAL_12_2), true, '负向溢出必须同样拦（导入库存列 min=-Infinity 的老漏洞）');
  assert.equal(exceedsDecimalLimit(Number.NaN, MAX_DECIMAL_12_2), true);
  assert.equal(exceedsDecimalLimit(Number.POSITIVE_INFINITY, MAX_DECIMAL_12_2), true);
  // 差值溢出的典型场景：+9.9e9 调到 -9.9e9，前后都合规、差值是 1.98e10
  const diff = 9_999_999_999.99 - -9_999_999_999.99;
  assert.equal(exceedsDecimalLimit(diff, MAX_DECIMAL_12_2), true);
});
