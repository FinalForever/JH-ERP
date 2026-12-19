import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { AUDIT_ACTION_LABELS, getAuditActionLabel } from '../src/lib/audit-action-labels';
import { AUDIT_CATEGORY_ACTIONS } from '../src/lib/audit-categories';
import {
  BACKUP_DATA_COLLECTIONS,
  backupMatchesCurrentTenant,
  getRestorableBackupSettingsPatch,
  isTotpValidIfEnabled,
  projectSystemSettingsForBackup,
  validateFullBackupPayload,
} from '../src/lib/backup-restore';
import { DEFAULT_SALES_PRICE_HINT_FIELDS } from '../src/lib/sales-price-hint';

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

test('价格提示 nullable null 经备份投影归一化后可通过完整备份校验', () => {
  const backup = validBackup();
  const sourceSettings = { id: 1, orgAccount: 'tenant-a', salesPriceHintFields: null };
  const projectedSettings = projectSystemSettingsForBackup(sourceSettings);
  assert.deepEqual(projectedSettings.salesPriceHintFields, DEFAULT_SALES_PRICE_HINT_FIELDS);
  backup.data.systemSettings = [projectedSettings];

  const result = validateFullBackupPayload(backup);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.deepEqual(result.payload.data.systemSettings[0].salesPriceHintFields, DEFAULT_SALES_PRICE_HINT_FIELDS);
  }
});

test('旧版备份缺少 purchaseReturns 时按空集合兼容，新备份校验退货子记录', () => {
  const legacy = validBackup();
  delete legacy.data.purchaseReturns;
  const result = validateFullBackupPayload(legacy);
  assert.equal(result.ok, true);
  if (result.ok) assert.deepEqual(result.payload.data.purchaseReturns, []);

  const invalid = validBackup();
  invalid.data.purchaseReturns = [{ id: 'return-1', items: [{ id: 'return-item-1' }], allocations: [{ id: 12 }] }];
  assert.equal(validateFullBackupPayload(invalid).ok, false);
});

test('全量备份只保留白名单系统设置，剔除通知配置、凭据、设备上限和未知字段', () => {
  const settings = {
    id: 1, orgAccount: 'tenant-a', orgEmail: 'admin@example.test', shopName: 'Synthetic shop',
    allowNegativeStock: true, notificationTelegramToken: 'synthetic-token',
    notificationSmtpPassword: 'synthetic-password', notificationWebhookUrl: 'http://127.0.0.1/hook',
    maxPcDevices: 99, maxMobileDevices: 99, passwordHash: 'must-not-be-restored',
  };
  const projected = projectSystemSettingsForBackup(settings);
  assert.equal(projected.shopName, 'Synthetic shop');
  assert.equal(projected.allowNegativeStock, true);
  for (const protectedField of ['notificationTelegramToken', 'notificationSmtpPassword', 'notificationWebhookUrl', 'maxPcDevices', 'maxMobileDevices', 'passwordHash']) {
    assert.equal(Object.hasOwn(projected, protectedField), false, protectedField);
  }
  assert.deepEqual(getRestorableBackupSettingsPatch(settings), { shopName: 'Synthetic shop', allowNegativeStock: true });

  const tampered = validBackup();
  tampered.data.systemSettings = [settings];
  const result = validateFullBackupPayload(tampered);
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal(Object.hasOwn(result.payload.data.systemSettings[0], 'notificationSmtpPassword'), false);
    assert.equal(Object.hasOwn(result.payload.data.systemSettings[0], 'maxPcDevices'), false);
  }
});

test('全量备份中的通用设置值必须通过设置字段验证', () => {
  const invalid = validBackup();
  invalid.data.systemSettings = [{ id: 1, orgAccount: 'tenant-a', allowNegativeStock: 'true' }];
  const result = validateFullBackupPayload(invalid);
  assert.equal(result.ok, false);
  if (!result.ok) assert.match(result.error, /设置项 allowNegativeStock 格式无效/);
});

test('全量备份恢复拒绝模板、商品和单据中的外部附件或图片 URL', () => {
  const template = validBackup();
  template.data.printTemplates = [{
    id: 'template-1',
    layoutJson: { elements: [{ id: 'image-1', type: 'image', x: 0, y: 0, w: 10, h: 10, imageUrl: 'https://example.com/logo.png' }] },
  }];
  assert.equal(validateFullBackupPayload(template).ok, false);

  const product = validBackup();
  product.data.products = [{ id: 'product-1', images: ['https://example.com/product.png'] }];
  assert.equal(validateFullBackupPayload(product).ok, false);

  const variant = validBackup();
  variant.data.productVariants = [{ id: 'variant-1', image: 'https://example.com/variant.png' }];
  assert.equal(validateFullBackupPayload(variant).ok, false);

  const attachment = validBackup();
  attachment.data.salesOrders = [{ id: 'sale-1', orderNo: 'S-1', items: [{ id: 'sale-item-1' }], attachments: ['https://example.com/file.pdf'] }];
  assert.equal(validateFullBackupPayload(attachment).ok, false);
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
  assert.equal(backupMatchesCurrentTenant(result.payload, null), false);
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
  assert.match(route, /validateSettingsPatch\(getRestorableBackupSettingsPatch\(backupSetting\)\)/);
  assert.match(route, /await prisma\.\$transaction\(async \(tx\)/);
  assert.ok(route.indexOf('await tx.paymentAllocation.deleteMany()') < route.indexOf('await createManyBatched(tx.printTemplate'));
  assert.ok(route.indexOf('await tx.fundFlow.deleteMany()') < route.indexOf('await tx.purchaseReturnDebtAllocation.deleteMany()'));
  assert.ok(route.indexOf('await tx.purchaseReturnDebtAllocation.deleteMany()') < route.indexOf('await tx.purchaseReturnItem.deleteMany()'));
  assert.ok(route.indexOf('await tx.purchaseReturnItem.deleteMany()') < route.indexOf('await tx.purchaseReturn.deleteMany()'));
  assert.ok(route.indexOf('await tx.purchaseReturn.deleteMany()') < route.indexOf('await tx.purchaseOrderItem.deleteMany()'));
  assert.ok(route.indexOf('createManyBatched(tx.purchaseOrderItem') < route.indexOf('createManyBatched(tx.purchaseReturn,'));
  assert.ok(route.indexOf('createManyBatched(tx.purchaseReturn,') < route.indexOf('createManyBatched(tx.purchaseReturnItem,'));
  assert.ok(route.indexOf('createManyBatched(tx.purchaseReturnItem,') < route.indexOf('createManyBatched(tx.purchaseReturnDebtAllocation,'));
  assert.ok(route.indexOf('await tx.product.deleteMany()') < route.indexOf('await createManyBatched(tx.product'));
  assert.match(route, /action: 'DATA_RESTORE'/);
  assert.match(route, /\}, tx\)/);
  assert.match(route, /timeout: 300_000/);

  const initRoute = readFileSync(join(root, 'src/app/api/settings/system-init/route.ts'), 'utf8');
  assert.ok(initRoute.indexOf('await tx.fundFlow.deleteMany()') < initRoute.indexOf('await tx.purchaseReturnDebtAllocation.deleteMany()'));
  assert.ok(initRoute.indexOf('await tx.purchaseReturnDebtAllocation.deleteMany()') < initRoute.indexOf('await tx.purchaseReturnItem.deleteMany()'));
  assert.ok(initRoute.indexOf('await tx.purchaseReturnItem.deleteMany()') < initRoute.indexOf('await tx.purchaseReturn.deleteMany()'));
  assert.ok(initRoute.indexOf('await tx.purchaseReturn.deleteMany()') < initRoute.indexOf('await tx.purchaseOrderItem.deleteMany()'));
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
