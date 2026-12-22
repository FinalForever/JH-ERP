// v2.2.38 回归单测：全仓 184 项审查清单里本批修复的 P1/P2/P3 项
//
// P1 安全与权限边界：
//  - 平台超管高危操作（重置密码/解绑 2FA/启停子账号/停用启用账套）补 verifySuperAdminReauth 与前端二次验证弹窗；
//  - 修改/查看退货单、报价单叠加 sales.return.create / sales.quote.create；
//  - 商品导入带库存列时要求 inventory.stocktake；
//  - 开单/改单业务员必须来自账套内启用中的真实账号；
//  - 修改角色不能绕过「管理员不能管理其他管理员」；
//  - SMTP 换主机不沿用旧密码（清空主机同步清密码）。
// P2/P3：
//  - 导入/导出 7 天口径文案；退货/报价列表入口；角色权限矩阵 baseRole 对齐；用户角色下拉占位；
//  - 对账单周期取实际查询区间；盘点扫到停用规格不自动换规格；进货单编辑保留空付款账户；
//  - 冲突「再次查看最新」更新版本时间；多单位关闭时保留既有辅单位；数字框失焦非法值还原；
//  - 加密搜索游标行被删后退回按 id 续扫；加密批量写回保留 SQL 筛选条件；bench 破坏性重置保护。
import assert from 'node:assert/strict';
import * as fs from 'node:fs';
import test from 'node:test';
import { parseNotificationConfigPatch, type StoredNotificationConfig } from '../src/lib/notifications';

const read = (relativePath: string) => fs.readFileSync(new URL(relativePath, import.meta.url), 'utf8');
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

function notificationConfig(overrides: Partial<StoredNotificationConfig> = {}): StoredNotificationConfig {
  return {
    notificationTelegramEnabled: false,
    notificationTelegramToken: null,
    notificationTelegramChatId: null,
    notificationWebhookEnabled: false,
    notificationWebhookUrl: null,
    notificationEmailEnabled: false,
    notificationSmtpHost: 'smtp.old.example',
    notificationSmtpPort: 587,
    notificationSmtpSecure: true,
    notificationSmtpUsername: 'old@example.com',
    notificationSmtpPassword: 'old-secret-password',
    notificationEmailFrom: 'old@example.com',
    notificationEmailTo: 'to@example.com',
    notificationEvents: null,
    ...overrides,
  };
}

test('v2.2.38 超管高危操作：后端验证二次验证，前端弹 SuperAdminReauthDialog 并回传 password/totpCode', () => {
  const usersRoute = codeOnly(read('../src/app/api/tenants/[id]/users/route.ts'));
  assert.match(usersRoute, /import \{ verifySuperAdminReauth \} from '@\/lib\/superadmin-reauth'/);
  assert.match(usersRoute, /reset_password: '重置用户密码'/);
  assert.match(usersRoute, /reset_2fa: '解绑用户 2FA'/);
  assert.match(usersRoute, /toggle_active: '启用\/停用用户账号'/);
  assert.match(usersRoute, /password: body\.password,\s*totpCode: body\.totpCode,/);

  const tenantsRoute = codeOnly(read('../src/app/api/tenants/route.ts'));
  const isActiveBranch = sliceBetween(tenantsRoute, "if (body.id && typeof body.isActive === 'boolean')", 'return noStoreJson({ tenant: updated })');
  assert.match(isActiveBranch, /verifySuperAdminReauth\(/);
  assert.match(isActiveBranch, /actionLabel: body\.isActive \? '启用账套' : '停用账套'/);

  const saw = codeOnly(read('../src/components/SuperAdminWorkspace.tsx'));
  assert.match(saw, /setTenantReauth\(\{ kind: 'toggle_tenant', tenant: t \}\)/);
  assert.match(saw, /setTenantReauth\(\{\s*kind: 'reset_password'/);
  assert.match(saw, /setTenantReauth\(\{ kind: action, tenant: targetTenant, user: u \}\)/);
  const submit = sliceBetween(saw, 'async function submitTenantReauth(', 'async function handleUserQuickAction(');
  assert.match(submit, /password,\s*totpCode,/);
  assert.match(saw, /\{tenantReauth && \(\s*<SuperAdminReauthDialog/);
});

test('v2.2.38 退货单/报价单改单与详情叠加对应开单权限', () => {
  const code = codeOnly(read('../src/app/api/sales/[id]/route.ts'));
  assert.ok(code.indexOf("requirePermission(auth.user, 'sales.return.create')") > 0);
  assert.ok(code.indexOf("requirePermission(auth.user, 'sales.quote.create')") > 0);
  assert.match(code, /existingOrderMeta\.orderType === 'RETURN'[\s\S]{0,120}sales\.return\.create/);
  assert.match(code, /existingOrderMeta\.orderType === 'QUOTE'[\s\S]{0,120}sales\.quote\.create/);
  assert.match(code, /canViewThisOrder[\s\S]{0,120}sales\.return\.create/);
  // 保留原有 sales.edit 入口
  assert.match(code, /const permissionError = requirePermission\(auth\.user, 'sales\.edit'\);/);
});

test('v2.2.38 开单/改单业务员必须指向启用中的真实账号，姓名取库值', () => {
  const route = codeOnly(read('../src/app/api/sales/route.ts'));
  assert.match(route, /prisma\.user\.findFirst\(\{ where: \{ id: d\.salespersonId, isActive: true \}, select: \{ id: true, name: true \} \}\)/);
  assert.match(route, /if \(!sp\) return NextResponse\.json\(\{ error: '所选业务员不存在或已停用' \}, \{ status: 400 \}\)/);
  assert.match(route, /salespersonId: resolvedSalespersonId,\s*salespersonName: resolvedSalespersonName,/);

  const detail = codeOnly(read('../src/app/api/sales/[id]/route.ts'));
  assert.match(detail, /let resolvedSalesperson: \{ id: string; name: string \} \| null = null;/);
  assert.match(detail, /prisma\.user\.findFirst\(\{ where: \{ id: d\.salespersonId, isActive: true \}, select: \{ id: true, name: true \} \}\)/);
  assert.match(detail, /salespersonId: resolvedSalesperson\?\.id \|\| oldOrder\.salespersonId,/);
  assert.match(detail, /salespersonName: resolvedSalesperson\?\.name \|\| oldOrder\.salespersonName,/);
});

test('v2.2.38 商品导入带库存列时必须具备 inventory.stocktake', () => {
  const code = codeOnly(read('../src/app/api/products/import/route.ts'));
  assert.match(code, /let touchesStock = false;/);
  assert.match(code, /if \(hasValue\(row, 'stockQty'\)\) touchesStock = true;/);
  assert.match(code, /if \(touchesStock && !hasPermission\(auth\.user, 'inventory\.stocktake'\)\)/);
  assert.match(code, /return NextResponse\.json\(\{ error: '导入表格包含库存列[^']*' \}, \{ status: 403 \}\)/);
});

test('v2.2.38 修改角色不能管理其他管理员绑定的角色', () => {
  const code = codeOnly(read('../src/app/api/roles/route.ts'));
  const patch = sliceBetween(code, 'export async function PATCH(', 'export async function DELETE(');
  assert.match(patch, /customRoleId: target\.id, role: 'ADMIN', isActive: true, id: \{ not: auth\.user\.userId \}/);
  assert.match(patch, /ROLE_BOUND_OTHER_ADMIN/);
  assert.match(patch, /status: 403 \}/);
});

test('v2.2.38 SMTP：清空主机同步清密码；换主机不沿用旧密码', () => {
  // 1) 正常换主机且不带新密码 → 拒绝
  const changed = parseNotificationConfigPatch(notificationConfig(), { smtpHost: 'smtp.evil.example' });
  assert.equal(changed.ok, false);
  if (!changed.ok) assert.match(changed.error, /更换 SMTP 主机时请重新输入密码/);
  // 2) 清空主机 → 允许，且密码同步清空
  const cleared = parseNotificationConfigPatch(notificationConfig(), { smtpHost: '', emailEnabled: false });
  assert.equal(cleared.ok, true);
  if (cleared.ok) {
    assert.equal(cleared.data.notificationSmtpHost ?? null, null);
    assert.equal(cleared.data.notificationSmtpPassword ?? null, null, '清空主机必须同步清空密码');
  }
  // 3) 先清主机、再换主机：库里已无旧密码，不再需要重新输入密码即可启用新主机
  const afterClear = notificationConfig({ notificationSmtpHost: null, notificationSmtpPassword: null });
  const next = parseNotificationConfigPatch(afterClear, { smtpHost: 'smtp.new.example', emailEnabled: false });
  assert.equal(next.ok, true);
  // 4) 同主机沿用旧密码仍允许（保留 v2.2.37 行为）
  const same = parseNotificationConfigPatch(notificationConfig(), { smtpHost: 'smtp.old.example', smtpPort: 465 });
  assert.equal(same.ok, true);
});

test('v2.2.38 前端交互与校验项', () => {
  // 导出记录 7 天文案 / 接口提示
  assert.match(read('../src/app/api/export/excel/route.ts'), /该导出文件不存在或已超过 7 天被自动清理/);
  assert.match(read('../src/components/modules/SalesOrderListView.tsx'), /仅保存 7 天内导出的数据/);

  // 退货/报价列表入口按各自开单权限可见，列表/详情接口同步放开
  const ws = codeOnly(read('../src/components/ErpWorkspace.tsx'));
  assert.match(ws, /const canAccessSalesReturnList = canViewSales \|\| hasUserPermission\(currentUser, 'sales\.return\.create'\) \|\| canImportSales;/);
  assert.match(ws, /const canAccessSalesQuoteList = canViewSales \|\| hasUserPermission\(currentUser, 'sales\.quote\.create'\) \|\| canImportSales;/);
  const salesRoute = codeOnly(read('../src/app/api/sales/route.ts'));
  assert.match(salesRoute, /listOrderType === 'RETURN'[\s\S]{0,80}requirePermission\(auth\.user, 'sales\.return\.create'\)/);

  // RolePermissionsManager：管理员专属项按 baseRole 判定；用户角色下拉有占位并校验
  const rpm = codeOnly(read('../src/components/modules/RolePermissionsManager.tsx'));
  assert.match(rpm, /const allowAdminOnly = prev\.baseRole === 'ADMIN';/);
  assert.match(rpm, /const isAdminBase = editingRole\.baseRole === 'ADMIN';/);
  assert.match(rpm, /const lockedAdminOnly = Boolean\(act\.adminOnly\) && !isAdminBase;/);
  assert.match(rpm, /<option value="">请选择角色<\/option>/);
  assert.match(rpm, /if \(!userModal\.customRoleId\) \{\s*appAlert\('请先选择分配角色'\);/);

  // 对账单周期取实际查询区间
  const customers = codeOnly(read('../src/components/modules/CustomersView.tsx'));
  assert.match(customers, /setStmtRange\(\{ start: s, end: e \}\)/);
  assert.match(customers, /\{stmtRange\.start \|\| stmtStart\} 至 \{stmtRange\.end \|\| stmtEnd\}/);

  // 盘点扫到停用规格不自动换规格
  const inventory = codeOnly(read('../src/components/modules/InventoryView.tsx'));
  assert.match(inventory, /if \(matchedVariant\?\.isDisabled\) \{/);
  assert.match(inventory, /所扫条码对应的商品规格已停用/);

  // 对账下拉补齐明细往来方
  const recon = codeOnly(read('../src/components/modules/ReconciliationView.tsx'));
  assert.match(recon, /const p = detail\?\.party;/);
  assert.match(recon, /prev\.some\(\(x\) => x\.id === p\.id\) \? prev : \[\{ id: p\.id, name: p\.name \}, \.\.\.prev\]/);

  // 关闭多单位设置时仍保留既有辅单位
  const editor = codeOnly(read('../src/components/modules/ProductEditor.tsx'));
  assert.match(editor, /const unitList = multiUnitAllowed \? validAux : auxUnits\.filter\(\(a\) => a\.unit\.trim\(\) && toNum\(a\.rate\) > 0\);/);

  // 商品删除最后一页自动回退一页
  const products = codeOnly(read('../src/components/modules/ProductsView.tsx'));
  assert.match(products, /if \(items\.length <= 1 && page > 1\) setPage\(page - 1\);/);

  // 进货单：编辑空付款账户不自动选首账户；下拉提供不指定选项
  const purchases = codeOnly(read('../src/components/modules/PurchasesView.tsx'));
  assert.match(purchases, /if \(preserveAccountSelection\) \{\s*setAccountId\(selectAccountId \|\| ''\);/);
  assert.match(purchases, /<option value="">不指定付款账户<\/option>/);
  assert.match(purchases, /if \(conflictState\?\.latestUpdatedAt\) setEditingBaseUpdatedAt\(conflictState\.latestUpdatedAt\);/);

  // 三端冲突"再次查看最新"同步更新版本时间（直接扫源码：codeOnly 的块注释正则会被字符串里的 /* 误伤）
  assert.match(read('../src/components/modules/FinanceOrderManager.tsx'), /if \(conflictState\?\.latestUpdatedAt\) setEditingBaseUpdatedAt\(conflictState\.latestUpdatedAt\);\s*setComparePhase\('viewing_latest'\);/);
  assert.match(read('../src/components/modules/PurchasesView.tsx'), /if \(conflictState\?\.latestUpdatedAt\) setEditingBaseUpdatedAt\(conflictState\.latestUpdatedAt\);\s*setComparePhase\('viewing_latest'\);/);
  assert.match(read('../src/components/modules/SalesOrderEditor.tsx'), /if \(conflictState\?\.latestUpdatedAt\) setBaseUpdatedAt\(conflictState\.latestUpdatedAt\);\s*setComparePhase\('viewing_latest'\);/);

  // 收付款打印单补预收抵扣
  assert.match(codeOnly(read('../src/components/modules/FinanceOrderPrintModal.tsx')), /预收抵扣：/);

  // 数字框失焦非法值还原
  const numeric = codeOnly(read('../src/components/NumericInputSafety.tsx'));
  assert.match(numeric, /const originalValues = new WeakMap<HTMLInputElement, string>\(\);/);
  assert.match(numeric, /if \(raw !== '' && !NUMERIC_PATTERN\.test\(raw\)\)/);
  assert.match(numeric, /target\.dispatchEvent\(new Event\('input', \{ bubbles: true \}\)\);/);
});

test('v2.2.38 后端健壮性：加密搜索游标回退、加密批量写回保留 SQL 筛选、bench 破坏性重置保护', () => {
  const search = codeOnly(read('../src/lib/encrypted-search.ts'));
  assert.match(search, /if \(orderBy && lastId !== undefined && batch\.length === 0 && \(cursorErrored \|\| tailIds\.length > 1\)\) \{/);
  assert.match(search, /cursor: \{ id: fallbackId \}/);

  const prisma = codeOnly(read('../src/lib/prisma.ts'));
  assert.match(prisma, /where: \{ AND: \[sqlWhere, \{ id: \{ in: chunk \} \}\] \}/);

  const bench = read('../scripts/bench/order-index-bench.mts');
  assert.match(bench, /BENCH_ALLOW_DESTRUCTIVE/);
  assert.match(bench, /拒绝在非测试库/);
});
