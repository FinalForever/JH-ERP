import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import test from 'node:test';
import { MASKED_MONEY_TEXT, printCellText, sumKnownAmounts } from '../src/lib/print-geometry';
import { paginatePrintTemplate } from '../src/lib/print-template';
import { buildNativePrintLayout, type NativeOp, type NativeTextOp } from '../src/lib/print-native-layout';
import { nativeSampleTemplate } from '../src/lib/print-native-sample';

/**
 * v2.1.93 单测（中危第一批 16 项：后端 6 + Web 6 + Electron 4）
 *
 *  1. `PATCH /api/customers/[id]`：持锁重读后拦截已软删除客户；带 name 的请求一律先取重名咨询锁。
 *  2. `PATCH /api/products/[id]`：事务内行锁同步读 `is_active`，已删除商品除「恢复」外不许改。
 *  3. 商品导入：形态/软删除闸门改为持锁后重读（消除锁前快照 TOCTOU）。
 *  4. `PATCH /api/sales/[id]`：开票/打印标记在事务内 `FOR UPDATE` 重读后只写状态字段。
 *  5. 备份/导入接口不再直回原始 `err.message`。
 *  6. `tenant-backup.ts`：全局单例锁 + `pg_try_advisory_lock`，定时备份取锁后重查 isBackupDue。
 *  7. 进货单打印：脱敏的 `unitPrice` / `amount` 印 `***`，本页小计/合计不再印假 ¥0.00。
 *  8. 手机底部导航与资金悬浮菜单按权限显隐。
 *  9. 资金单据「修改备注」按钮按 `sensitive.customerAddress` 显隐。
 * 10. 采购退货：无 `suppliers.view` 不再无条件拉 `/api/suppliers`；换供应商请求防竞态。
 * 11. 工作台：销售/毛利卡片按 `sales.view || analytics.view`，客户电话按 `sensitive.customerPhone`。
 * 12. Web 多处异步写操作补 `catch` 与防重入锁。
 * 13. 桌面端：锁定态拦截业务/打印/导出/剪贴板/分块 ZIP；`desktop-idle-auth-context` 只认当前账套页面。
 * 14. 桌面端：默认 session 权限请求默认拒绝。
 * 15. 桌面端：解锁密码校验拒绝跟随重定向。
 * 16. 桌面端：锁定态 / PIN 失败计数迁入 safeStorage 加密配置。
 */

const require = createRequire(import.meta.url);
const idleLock = require('../desktop/idle-lock.js');

const read = (relativePath: string) => readFileSync(relativePath, 'utf8');
/** 去掉注释，避免注释里引用的旧代码被断言当成实现 */
const codeOnly = (source: string) =>
  source
    .replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\{\/\*[\s\S]*?\*\/\}/g, '')
    .replace(/^\s*\/\/.*$/gm, '');

// ================================================================ 1. 客户 PATCH
test('v2.1.93 #1 客户 PATCH：持锁后拦截已软删除客户，带 name 的请求一律先取重名咨询锁', () => {
  const route = codeOnly(read('src/app/api/customers/[id]/route.ts'));
  // 只要请求带非空 name 就取咨询锁（不再依赖事务外 existing.name 的快照判断）
  assert.match(route, /if \(typeof data\.name === 'string'\) \{\s*const lockName = 'jh-erp:customer-name-unique';/);
  assert.match(route, /pg_advisory_xact_lock\(hashtext\(\$\{lockName\}\)\)/);
  assert.doesNotMatch(route, /normalizeUniqueName\(data\.name\) !== normalizeUniqueName\(existing\.name\)/);
  // 锁后重读的拦截
  assert.match(route, /if \(locked\.isActive !== true && softDeleteChange !== 'restore'\) \{\s*throw new Error\('CUSTOMER_INACTIVE'\);/);
  assert.match(route, /CUSTOMER_INACTIVE'\) \{\s*return NextResponse\.json\(\{ error: '该客户已被删除，请先在客户档案中恢复后再修改' \}, \{ status: 400 \}\)/);
});

// ================================================================ 2. 商品 PATCH
test('v2.1.93 #2 商品 PATCH：行锁同读 is_active，已删除商品只允许「恢复」', () => {
  const route = codeOnly(read('src/app/api/products/[id]/route.ts'));
  assert.match(route, /SELECT stock_qty::float8 AS "stockQty", is_active AS "isActive" FROM products WHERE id = \$\{id\} FOR UPDATE/);
  // v2.1.93（第三批）：放行条件改成「已过 products.delete 校验的恢复意图」，裸 body.isActive 不再算数
  assert.match(route, /if \(lockedProduct && lockedProduct\.isActive !== true && !isRestoreIntent\) \{\s*throw new Error\('PRODUCT_INACTIVE'\);/);
  assert.match(route, /PRODUCT_INACTIVE'\) \{\s*return NextResponse\.json\(\{ error: '该商品已被删除，请先在商品档案中恢复后再修改' \}, \{ status: 400 \}\)/);
});

// ================================================================ 3. 商品导入
test('v2.1.93 #3 商品导入：形态与软删除闸门持锁后重读，不再用锁前快照', () => {
  const route = codeOnly(read('src/app/api/products/import/route.ts'));
  const gateAt = route.indexOf('if (duplicateMode === \'update\')');
  const lockAt = route.indexOf('const lockedProductIds = await lockProducts(tx');
  assert.ok(lockAt > 0 && gateAt > lockAt, '闸门必须位于 lockProducts 之后');
  const gate = route.slice(gateAt, gateAt + 1200);
  assert.match(gate, /const freshRows = await tx\.product\.findMany\(\{\s*where: \{ id: \{ in: lockedProductIds \} \},\s*select: \{ id: true, name: true, isActive: true, hasMultiSpec: true \},/);
  assert.doesNotMatch(gate, /currentProducts\.map\(\(product\) => \[product\.id, product\]\)/);
});

// ================================================================ 4. 销售单开票/打印标记
test('v2.1.93 #4 销售单开票/打印标记：事务内 FOR UPDATE 重读、只写状态并保留锁定行 updated_at', () => {
  const route = codeOnly(read('src/app/api/sales/[id]/route.ts'));
  const start = route.indexOf("if (body.invoiceStatus === 'INVOICED' || body.invoiceStatus === 'UNINVOICED') {");
  const section = route.slice(start);
  const lockAt = section.indexOf('FOR UPDATE');
  const voidedAt = section.indexOf("if (locked.status === 'VOIDED')");
  assert.ok(lockAt > 0 && voidedAt > lockAt, '必须先锁行再判作废');
  assert.match(section, /updatedAt: locked\.updatedAt/);
  // 事务外不再读 existing 并把旧 updatedAt 回写
  assert.doesNotMatch(section.slice(0, lockAt), /prisma\.salesOrder\.findUnique/);
  assert.match(section, /return tx\.salesOrder\.update\(\{ where: \{ id \}, data: updateData \}\);/);
});

// ================================================================ 5. safeErrorMessage
test('v2.1.93 #5 备份/导入接口不再把原始 err.message 直接回给前端', () => {
  const backups = codeOnly(read('src/app/api/superadmin/backups/route.ts'));
  assert.match(backups, /备份失败：\$\{safeErrorMessage\(err, '服务端内部错误，请查看服务端日志'\)\}/);
  assert.match(backups, /恢复失败，账套数据未改动：\$\{safeErrorMessage\(err, '服务端内部错误，请查看服务端日志'\)\}/);
  assert.doesNotMatch(backups, /err instanceof Error \? err\.message/);

  const productImport = codeOnly(read('src/app/api/products/import/route.ts'));
  assert.match(productImport, /导入失败：\$\{safeErrorMessage\(err, 'Excel 解析或导入失败'\)\}/);
  const salesImport = codeOnly(read('src/app/api/sales/import/route.ts'));
  assert.match(salesImport, /导入失败：\$\{safeErrorMessage\(err, '销售单 Excel 解析失败'\)\}/);
});

// ================================================================ 6. 账套备份锁
test('v2.1.93 #6 账套备份：进程内锁挂 globalThis + 数据库咨询锁，定时任务取锁后重查是否到期', () => {
  const source = codeOnly(read('src/lib/tenant-backup.ts'));
  assert.match(source, /__jhErpTenantBackupLocks/);
  assert.match(source, /globalThis as unknown as \{\s*__jhErpTenantBackupLocks\?/);
  assert.match(source, /pg_try_advisory_lock\(hashtext\(\$1\)\)/);
  assert.match(source, /pg_advisory_unlock\(hashtext\(\$1\)\)/);
  assert.match(source, /const BACKUP_ADVISORY_LOCK_PREFIX = 'jh-erp:tenant-backup:'/);
  assert.match(source, /export async function tryWithTenantBackupLock/);

  const schedulerAt = source.indexOf('export async function runDueTenantBackups');
  const scheduler = source.slice(schedulerAt);
  assert.match(scheduler, /await tryWithTenantBackupLock\(tenant\.schemaName/);
  const recheckAt = scheduler.indexOf('if (!fresh || !isBackupDue(fresh, now)) return null;');
  const createAt = scheduler.indexOf('createTenantBackupUnlocked(');
  assert.ok(recheckAt > 0 && createAt > recheckAt, '取锁后必须先重查 isBackupDue 再真正备份');
  // 轮换放在锁外，避免 deleteTenantBackup 的锁与本次持锁嵌套
  assert.ok(scheduler.indexOf('await rotateAutoBackups') > createAt);
});

// ================================================================ 7. 打印金额脱敏
test('v2.1.93 #7 打印金额：缺失/脱敏的单价与金额印 ***，本页小计与合计不再是假 0', () => {
  assert.equal(printCellText({ unitPrice: undefined } as never, 'unitPrice'), MASKED_MONEY_TEXT);
  assert.equal(printCellText({ unitPrice: null } as never, 'unitPrice'), MASKED_MONEY_TEXT);
  assert.equal(printCellText({ amount: undefined } as never, 'amount'), MASKED_MONEY_TEXT);
  assert.equal(printCellText({ unitPrice: 0 } as never, 'unitPrice'), '0.00');
  assert.equal(printCellText({ amount: 0 } as never, 'amount'), '0.00');

  assert.equal(Number.isNaN(sumKnownAmounts([1, undefined])), true);
  assert.equal(Number.isNaN(sumKnownAmounts([1, null])), true);
  assert.equal(sumKnownAmounts([1.005, 2]), 3.01);
  assert.equal(sumKnownAmounts([]), 0);

  const template = nativeSampleTemplate();
  const maskedItems = [
    { ...((template && {}) as object), lineNo: 1, productName: 'A', spec: '', skuCode: '', barcode: '', brand: '', category: '', supplierName: '', weight: '', origin: '', taxCode: '', unit: '件', unitPrice: undefined, discountPercent: 100, amount: undefined, remark: '', qty: 2 },
  ];
  const sheets = paginatePrintTemplate(template, maskedItems as never);
  assert.equal(Number.isNaN(sheets[0].pageSubtotal), true, '一页里有看不见的金额时，本页小计必须未知');

  const layout = buildNativePrintLayout(template, { ...(template && {}), items: maskedItems } as never);
  const texts = layout.pages[0].ops.filter((op): op is NativeTextOp => op.k === 'text');
  assert.equal(texts.some((op) => op.text.includes('¥NaN')), false);
  assert.ok(texts.some((op) => op.text === MASKED_MONEY_TEXT), '小计/合计应印 ***');
  const subtotalRow = texts.filter((op) => op.text === MASKED_MONEY_TEXT);
  assert.ok(subtotalRow.length >= 1);

  const renderer = codeOnly(read('src/components/print/PrintRenderer.tsx'));
  assert.match(renderer, /const totalOrderAmount = sumKnownAmounts\(context\.items\.map\(\(item\) => item\.amount\)\);/);
});

// ================================================================ 8. 导航权限
test('v2.1.93 #8 手机底部导航走 hasModuleAccess；资金悬浮菜单逐项按权限显隐', () => {
  const workspace = codeOnly(read('src/components/ErpWorkspace.tsx'));
  assert.match(workspace, /\]\.filter\(\(item\) => hasModuleAccess\(item\.key, currentUser\.role, currentUser\.permissions\)\);/);
  assert.match(workspace, /const canCollectFinance = hasUserPermission\(currentUser, 'finance\.collect'\);/);
  assert.match(workspace, /const canPayFinance = hasUserPermission\(currentUser, 'finance\.pay'\);/);
  // v2.2.12：对账入口同时要求 finance.view 与对应敏感欠款权限
  assert.match(workspace, /const canCustomerRecon = canViewFinance && hasUserPermission\(currentUser, 'sensitive\.customerDebt'\);/);
  assert.match(workspace, /const canSupplierRecon = canViewFinance && hasUserPermission\(currentUser, 'sensitive\.supplierDebt'\);/);
  for (const key of ['canCollectFinance', 'canPayFinance', 'canCustomerRecon', 'canSupplierRecon']) {
    assert.match(workspace, new RegExp(`\\{${key} && \\(`), `${key} 必须门控对应菜单项`);
  }
});

// ================================================================ 9. 资金备注按钮
test('v2.1.93 #9 资金单据「修改备注」按钮要求 sensitive.customerAddress', () => {
  const manager = codeOnly(read('src/components/modules/FinanceOrderManager.tsx'));
  assert.match(manager, /!isVoided && canMutate && hasUserPermission\(currentUser, 'sensitive\.customerAddress'\) && \(/);
  // #8：无建单权限时不落在空白表单
  assert.match(manager, /useState<'list' \| 'detail' \| 'form'>\(initialView === 'create' && canMutate \? 'form' : 'list'\)/);
});

// ================================================================ 10. 采购退货供应商
test('v2.1.93 #10 采购退货：无 suppliers.view 不拉 /api/suppliers，换供应商请求防竞态', () => {
  const view = codeOnly(read('src/components/modules/PurchaseReturnManager.tsx'));
  assert.match(view, /const canViewSuppliers = hasUserPermission\(currentUser, 'suppliers\.view'\);/);
  // v2.2.01：来源数据请求接入 AbortController，供应商 fetch 带 { signal }
  assert.match(view, /canViewSuppliers \? fetch\('\/api\/suppliers\?page=1&pageSize=100', \{ signal: controller\.signal \}\) : Promise\.resolve\(null\)/);
  assert.match(view, /supplierOptions=1/);
  assert.match(view, /new AbortController\(\)/);
  assert.match(view, /const sequence = \+\+supplierSequenceRef\.current;/);
  assert.match(view, /if \(sequence !== supplierSequenceRef\.current\) return;/);

  const api = codeOnly(read('src/app/api/purchases/returns/route.ts'));
  assert.match(api, /if \(params\.get\('supplierOptions'\) !== '1'\) return NextResponse\.json\(\{ sourceOrders: \[\], accounts: \[\] \}\);/);
  assert.match(api, /const supplierOptions = await prisma\.supplier\.findMany\(\{/);
  assert.match(api, /return NextResponse\.json\(\{ sourceOrders: \[\], accounts, supplierOptions \}\);/);
});

// ================================================================ 11. 工作台
test('v2.1.93 #11 工作台：销售/毛利卡片按 sales.view||analytics.view，客户电话按 sensitive.customerPhone', () => {
  const dashboard = codeOnly(read('src/components/modules/DashboardView.tsx'));
  assert.match(dashboard, /const canSeeSalesData = hasUserPermission\(currentUser, 'sales\.view'\) \|\| hasUserPermission\(currentUser, 'analytics\.view'\);/);
  assert.match(dashboard, /const canSeeCustomerPhone = hasUserPermission\(currentUser, 'sensitive\.customerPhone'\);/);
  assert.match(dashboard, /\{canSeeSalesData && \(/);
  assert.match(dashboard, /\{canSeeProfit && canSeeSalesData \?/);
  assert.match(dashboard, /canSeeCustomerPhone \? \(c\.phone \|\| '未留电话'\) : '—'/);
});

// ================================================================ 12. Web 异步写操作
test('v2.1.93 #12 Web 异步写操作补齐 catch 与防重入守卫', () => {
  const settings = codeOnly(read('src/components/modules/SettingsView.tsx'));
  assert.match(settings, /const savingRef = useRef\(false\);/);
  assert.match(settings, /if \(!canEditAnySettings \|\| savingRef\.current\) return;/);
  assert.match(settings, /const initWorkingRef = useRef\(false\);/);
  assert.match(settings, /if \(initWorkingRef\.current\) return;/);
  assert.match(settings, /setInitError\('无法连接服务器，系统初始化未执行或结果未知；请刷新页面确认后再重试'\);/);

  const templates = codeOnly(read('src/components/print/PrintTemplatesManager.tsx'));
  assert.match(templates, /if \(list\.length === 0 \|\| importingRef\.current\) return;/);
  assert.match(templates, /appAlert\('导入打印模板失败，请检查服务器连接'\);/);

  const backupPanel = codeOnly(read('src/components/superadmin/TenantBackupPanel.tsx'));
  assert.match(backupPanel, /appAlert\('读取备份列表失败，请检查服务器连接'\);/);
  assert.match(backupPanel, /appAlert\('保存备份策略失败，请检查服务器连接'\);/);
  assert.match(backupPanel, /appAlert\('手动备份请求未能完成，请刷新列表确认是否已经生成备份'\);/);

  const invites = codeOnly(read('src/components/superadmin/InviteCodePanel.tsx'));
  // v2.1.96：state 判定换成同步 ref（`if (creating) return` 拦不住同一 tick 的第二次提交）
  assert.match(invites, /if \(createBusyRef\.current\) return;/);
  assert.match(invites, /appAlert\('新建邀请码失败，请检查服务器连接'\);/);

  const roles = codeOnly(read('src/components/modules/RolePermissionsManager.tsx'));
  assert.match(roles, /appAlert\('重设密码失败，请检查服务器连接'\);/);

  const editor = codeOnly(read('src/components/modules/ProductEditor.tsx'));
  // v2.1.95：state 判定换成同步 ref（`if (saving) return` 拦不住同一 tick 的第二次提交）
  assert.match(editor, /if \(savingRef\.current\) return;/);

  const list = codeOnly(read('src/components/modules/SalesOrderListView.tsx'));
  assert.match(list, /if \(!importFile \|\| importBusyRef\.current\) return;/);
});

// ================================================================ 13. 桌面锁定态 IPC
test('v2.1.93 #13 桌面端：锁定态拦截业务/打印/导出/剪贴板/分块 ZIP；认证上下文只认当前账套页面', () => {
  const main = codeOnly(read('desktop/main.js'));
  assert.match(main, /function assertClientUnlocked\(\) \{\s*if \(isIdleLocked\) throw new Error\('客户端已锁定，请先解锁后再继续操作'\);/);
  const unlockedGuards = [...main.matchAll(/assertClientUnlocked\(\);/g)].length;
  assert.ok(unlockedGuards >= 12, `锁定态守卫覆盖不足：${unlockedGuards}`);
  for (const handler of ['print-html', 'print-native', 'export-pdf', 'copy-image-png', 'save-image-png', 'copy-image-png-bytes', 'save-image-png-bytes', 'save-image-zip-bytes', 'begin-image-zip-transfer', 'append-image-zip-transfer-chunk', 'finish-image-zip-transfer', 'abort-image-zip-transfer']) {
    const at = main.indexOf(`ipcMain.handle('${handler}'`);
    assert.ok(at > 0, `缺少 IPC ${handler}`);
    const body = main.slice(at, at + 400);
    assert.match(body, /assertTrusted\(event\);\s*assertClientUnlocked\(\);/, `${handler} 未拦截锁定态`);
  }
  const authContextAt = main.indexOf("ipcMain.handle('desktop-idle-auth-context'");
  const authContext = main.slice(authContextAt, authContextAt + 400);
  assert.match(authContext, /trustedServerDetails\(event\);/);
  assert.match(authContext, /if \(isIdleLocked\) throw new Error\('客户端已锁定，请先解锁'\);/);
});

// ================================================================ 14. 默认 session 权限
test('v2.1.93 #14 桌面端：默认 session 权限请求默认拒绝（只放行白名单）', () => {
  const main = codeOnly(read('desktop/main.js'));
  assert.match(main, /function ensureDefaultSessionPermissions\(\)/);
  assert.match(main, /defaultSession\.setPermissionRequestHandler\(\(_webContents, permission, callback\) => \{\s*callback\(DEFAULT_SESSION_ALLOWED_PERMISSIONS\.has\(String\(permission\)\)\);/);
  assert.match(main, /defaultSession\.setPermissionCheckHandler\(\(_webContents, permission\) => DEFAULT_SESSION_ALLOWED_PERMISSIONS\.has\(String\(permission\)\)\);/);
  assert.match(main, /app\.whenReady\(\)\.then\(\(\) => \{\s*readIdleLockConfig\(\);\s*ensureDefaultSessionPermissions\(\);/);
  assert.match(main, /const DEFAULT_SESSION_ALLOWED_PERMISSIONS = new Set\(\['clipboard-sanitized-write', 'fullscreen'\]\);/);
});

// ================================================================ 15. 解锁请求拒绝重定向
test('v2.1.93 #15 桌面端：解锁密码校验禁止跟随 307/308 重定向', () => {
  const main = codeOnly(read('desktop/main.js'));
  const fn = main.slice(main.indexOf('async function verifyDesktopAccountPassword'), main.indexOf('function startIdleLockTimer'));
  assert.match(fn, /redirect: 'error'/);
});

// ================================================================ 16. 锁定态进加密配置
test('v2.1.93 #16 桌面端：锁定态与 PIN 失败计数进 safeStorage 加密配置，不再明文落盘', () => {
  const main = codeOnly(read('desktop/main.js'));
  assert.doesNotMatch(main, /store\.set\('idleLockLocked'/);
  assert.doesNotMatch(main, /store\.set\('idleLockPinFailures'/);
  assert.doesNotMatch(main, /store\.set\('idleLockPinLockUntil'/);
  assert.match(main, /persistIdleLockConfig\(\{ \.\.\.readIdleLockConfig\(\), locked: isIdleLocked \}\)/);
  assert.match(main, /const failures = Number\(config\.pinFailures \|\| 0\) \+ 1;/);
  assert.match(main, /persistIdleLockConfig\(\{ \.\.\.config, pinFailures: failures \}\)/);
  assert.match(main, /\(idleLockConfig\.locked === true \|\| idleLockStorageCorrupt\)/);
  assert.match(main, /idleLockConfig = normalizeIdleLockConfig\(\{ enabled: enabledFlag, locked: enabledFlag \}\);/);

  const config = idleLock.normalizeIdleLockConfig({ enabled: true, locked: true, pinFailures: 3, pinLockUntil: Date.now() + 5_000 });
  assert.equal(config.locked, true);
  assert.equal(config.pinFailures, 3);
  assert.ok(config.pinLockUntil > Date.now());
  assert.equal(idleLock.normalizeIdleLockConfig({ locked: 'yes' }).locked, false);
  assert.equal(idleLock.normalizeIdleLockConfig({ pinFailures: -1 }).pinFailures, 0);
  assert.equal(idleLock.normalizeIdleLockConfig({ pinFailures: 1.5 }).pinFailures, 0);
  assert.equal(idleLock.normalizeIdleLockConfig({ pinLockUntil: Date.now() + 10 * 24 * 3600_000 }).pinLockUntil, 0);
  assert.equal(idleLock.normalizeIdleLockConfig({}).locked, false);
});
