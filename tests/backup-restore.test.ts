import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AUDIT_ACTION_LABELS, getAuditActionLabel } from '../src/lib/audit-action-labels';
import { AUDIT_CATEGORY_ACTIONS } from '../src/lib/audit-categories';
import {
  BACKUP_DATA_COLLECTIONS,
  backupMatchesCurrentTenant,
  isTotpValidIfEnabled,
  validateFullBackupPayload,
} from '../src/lib/backup-restore';

const root = process.cwd();

function validBackup() {
  const data: Record<string, unknown> = Object.fromEntries(BACKUP_DATA_COLLECTIONS.map((key) => [key, []]));
  data.systemSettings = [{ id: 1, orgAccount: 'tenant-a', orgEmail: 'admin@example.test' }];
  data.salesOrders = [{ id: 'sale-1', orderNo: 'S-1', items: [{ id: 'sale-item-1' }] }];
  data.purchaseOrders = [{ id: 'purchase-1', orderNo: 'P-1', items: [] }];
  data.stocktakeOrders = [{ id: 'stocktake-1', orderNo: 'T-1', items: [] }];
  return {
    meta: { app: '嘉恒进销存', exportedAt: '2026-11-28T10:00:00.000Z', exportedBy: 'admin' },
    data,
  };
}

test('全量备份校验接受当前 JSON 导出结构并检查全部集合与单据明细', () => {
  const result = validateFullBackupPayload(validBackup());
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(result.payload.data.salesOrders[0].items instanceof Array, true);
    assert.deepEqual(Object.keys(result.payload.data).sort(), [...BACKUP_DATA_COLLECTIONS].sort());
  }
});

test('全量备份校验拒绝错误应用来源、缺失表、多个设置及损坏明细', () => {
  const wrongApp = validBackup();
  wrongApp.meta.app = 'other app';
  assert.equal(validateFullBackupPayload(wrongApp).ok, false);

  const missingCollection = validBackup();
  delete missingCollection.data.products;
  assert.equal(validateFullBackupPayload(missingCollection).ok, false);

  const multipleSettings = validBackup();
  (multipleSettings.data.systemSettings as unknown[]).push({ id: 1, orgAccount: 'tenant-a' });
  assert.equal(validateFullBackupPayload(multipleSettings).ok, false);

  const brokenItems = validBackup();
  brokenItems.data.salesOrders = [{ id: 'sale-1', orderNo: 'S-1', items: null }];
  assert.equal(validateFullBackupPayload(brokenItems).ok, false);
});

test('备份必须匹配当前账套标识，避免误将其他账套数据导入', () => {
  const result = validateFullBackupPayload(validBackup());
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(backupMatchesCurrentTenant(result.payload, { orgAccount: 'tenant-a' }), true);
  assert.equal(backupMatchesCurrentTenant(result.payload, { orgAccount: 'tenant-b' }), false);
  assert.equal(backupMatchesCurrentTenant(result.payload, null), true);
});

test('恢复身份校验在管理员未启用 2FA 时不要求口令，启用时必须验证有效 TOTP', () => {
  const verify = (code: string, secret: string) => code === '123456' && secret === 'totp-secret';
  assert.equal(isTotpValidIfEnabled(false, null, '', verify), true);
  assert.equal(isTotpValidIfEnabled(true, null, '123456', verify), false);
  assert.equal(isTotpValidIfEnabled(true, 'totp-secret', '', verify), false);
  assert.equal(isTotpValidIfEnabled(true, 'totp-secret', '000000', verify), false);
  assert.equal(isTotpValidIfEnabled(true, 'totp-secret', '123456', verify), true);
});

test('当前与历史常见审计事件码均有中文展示名，未知码不会裸显英文', () => {
  const expected = [
    'ORDER_CREATE', 'ORDER_DRAFT', 'ORDER_UPDATE', 'ORDER_VOID', 'SALES_IMPORT',
    'PURCHASE_CREATE', 'PURCHASE_EDIT', 'PRODUCT_CREATE', 'CUSTOMER_CREATE',
    'CUSTOMER_DEBT_RECALC', 'STOCKTAKE', 'ACCOUNT_TRANSFER', 'ACCOUNT_CREATE',
    'RECEIPT_CREATE', 'PAYMENT_CREATE', 'DATA_BACKUP', 'DATA_RESTORE', 'DATA_EXPORT',
    'SYSTEM_RESET', 'SECURITY_REAUTH', 'SUPERADMIN_LOGIN', 'TENANT_REGISTER',
  ];
  for (const action of expected) {
    assert.match(AUDIT_ACTION_LABELS[action] || '', /[\u4e00-\u9fff]/, `${action} needs a Chinese label`);
    assert.notEqual(getAuditActionLabel(action), action);
  }
  assert.equal(getAuditActionLabel('UNRECOGNIZED_EVENT'), '其他系统操作');
});

test('审计分类覆盖真实写入事件，底层仍按原始事件码记录和筛选', () => {
  assert.ok(AUDIT_CATEGORY_ACTIONS.sales.includes('ORDER_CREATE'));
  assert.ok(AUDIT_CATEGORY_ACTIONS.sales.includes('ORDER_UPDATE'));
  assert.ok(AUDIT_CATEGORY_ACTIONS.purchases.includes('PURCHASE_EDIT'));
  assert.ok(AUDIT_CATEGORY_ACTIONS.inventory.includes('STOCKTAKE'));
  assert.ok(AUDIT_CATEGORY_ACTIONS.settings.includes('DATA_RESTORE'));

  const auditSource = readFileSync(join(root, 'src/lib/audit.ts'), 'utf8');
  const logsView = readFileSync(join(root, 'src/components/modules/AuditLogsView.tsx'), 'utf8');
  assert.match(auditSource, /action:\s*input\.action/);
  assert.match(logsView, /getAuditActionLabel\(l\.action\)/);
});

test('恢复 API 在写入前校验系统初始化页面授权，并用事务删除后重建且同事务记审计', () => {
  const route = readFileSync(join(root, 'src/app/api/settings/backup/import/route.ts'), 'utf8');
  assert.match(route, /requireSystemInitAccess\(\)/);
  assert.doesNotMatch(route, /bcrypt\.compare|verifyPassword\(|form\.get\('(password|totpCode)'\)/);
  assert.match(route, /validateFullBackupPayload\(parsed\)/);
  assert.match(route, /backupMatchesCurrentTenant\(payload, currentSetting\)/);
  assert.match(route, /await prisma\.\$transaction\(async \(tx\)/);
  assert.ok(route.indexOf('await tx.paymentAllocation.deleteMany()') < route.indexOf('await createManyBatched(tx.printTemplate'));
  assert.ok(route.indexOf('await tx.product.deleteMany()') < route.indexOf('await createManyBatched(tx.product'));
  assert.match(route, /action: 'DATA_RESTORE'/);
  assert.match(route, /\}, tx\)/);
  assert.match(route, /timeout: 300_000/);
});

test('系统初始化页面提供入口验证、JSON 恢复选择、风险勾选和二次确认，不会自动提交', () => {
  const view = readFileSync(join(root, 'src/components/modules/SettingsView.tsx'), 'utf8');
  assert.match(view, /type="file"[\s\S]*accept="\.json,application\/json"/);
  assert.match(view, /fetch\('\/api\/settings\/system-init\/access'/);
  assert.match(view, /handleSystemInitReauthSubmit/);
  assert.match(view, /totpCode: initReauthTotp\.trim\(\)/);
  assert.match(view, /setShowRestoreConfirmModal\(true\)/);
  assert.match(view, /我已确认导入会覆盖当前账套/);
  assert.match(view, /确认覆盖恢复/);
  assert.match(view, /payload\.append\('backupFile', restoreFile\)/);
  assert.doesNotMatch(view, /payload\.append\('(password|totpCode)'/);
  assert.match(view, /员工账号、角色权限、登录密码、2FA 与审计历史不会被备份覆盖/);
});
