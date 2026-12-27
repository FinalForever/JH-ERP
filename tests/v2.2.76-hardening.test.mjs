import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { spawnSync } from 'node:child_process';

const root = process.cwd();
const read = (rel) => readFileSync(resolve(root, rel), 'utf8');

test('v2.2.76: 超管二次验证覆盖 runtime-settings、ip-databases 与短时提权接口 /api/superadmin/reauth', () => {
  const reauthRoute = read('src/app/api/superadmin/reauth/route.ts');
  assert.match(reauthRoute, /requireSuperAdmin\(\)/);
  assert.match(reauthRoute, /verifySuperAdminReauth\(/);
  assert.match(reauthRoute, /signElevatedToken\(/);
  assert.match(reauthRoute, /setElevatedCookie\(/);

  const runtimeRoute = read('src/app/api/superadmin/runtime-settings/route.ts');
  assert.match(runtimeRoute, /verifyElevatedAccess\(auth\.user\)/);
  assert.match(runtimeRoute, /verifySuperAdminReauth\(\{/);
  assert.match(runtimeRoute, /actionLabel: '修改平台运行设置'/);

  const ipDbRoute = read('src/app/api/superadmin/ip-databases/route.ts');
  assert.equal((ipDbRoute.match(/verifyElevatedAccess\(auth\.user\)/g) || []).length, 4);
  assert.match(ipDbRoute, /actionLabel: '下载更新 IP 归属地库'/);
  assert.match(ipDbRoute, /actionLabel: '修改 IP 归属地查询顺序'/);
  assert.match(ipDbRoute, /actionLabel: '删除 IP 归属地库'/);
  assert.match(ipDbRoute, /上传 IP 归属地库需要完成超级管理员二次验证/);

  const ws = read('src/components/SuperAdminWorkspace.tsx');
  assert.match(ws, /<PlatformBackupSettings totpEnabled=\{totpEnabled\} \/>/);
  assert.match(ws, /<IpDatabaseManager totpEnabled=\{totpEnabled\} \/>/);

  const platformUi = read('src/components/superadmin/PlatformBackupSettings.tsx');
  assert.match(platformUi, /<SuperAdminReauthDialog/);
  assert.match(platformUi, /\/api\/superadmin\/reauth/);

  const ipUi = read('src/components/modules/IpDatabaseManager.tsx');
  assert.match(ipUi, /<SuperAdminReauthDialog/);
  assert.match(ipUi, /\/api\/superadmin\/reauth/);
});

test('v2.2.76: check-jwt-secret.mjs 对 DATA_ENCRYPTION_KEY 平滑告警且支持 REQUIRE_DATA_ENCRYPTION_KEY=1 严格拒启', () => {
  const script = resolve(root, 'scripts/check-jwt-secret.mjs');
  const strongJwt = '9f4a8c2d7e1b5f0a3c6d9e2f4a7b1c8d5e0f3a6b9c2d4e7f8a1b3c5d7e9f0a2b';
  const strongDek = '1a2b9c8d7e6f5a4b3c2d1e0f9a8b7c6d5e4f3a2b1c0d9e8f7a6b5c4d3e2f1a0b';

  const warnRun = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, JWT_SECRET: strongJwt, DATA_ENCRYPTION_KEY: '', REQUIRE_DATA_ENCRYPTION_KEY: '' },
  });
  assert.equal(warnRun.status, 0);
  assert.match(warnRun.stderr, /\[ERP\]\[WARN\].*DATA_ENCRYPTION_KEY/);

  const strictRun = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, JWT_SECRET: strongJwt, DATA_ENCRYPTION_KEY: '', REQUIRE_DATA_ENCRYPTION_KEY: '1' },
  });
  assert.equal(strictRun.status, 1);
  assert.match(strictRun.stderr, /\[ERP\]\[FATAL\].*REQUIRE_DATA_ENCRYPTION_KEY/);

  const okRun = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, JWT_SECRET: strongJwt, DATA_ENCRYPTION_KEY: strongDek, REQUIRE_DATA_ENCRYPTION_KEY: '1' },
  });
  assert.equal(okRun.status, 0);
  assert.doesNotMatch(okRun.stderr, /\[ERP\]\[WARN\]/);
  assert.doesNotMatch(okRun.stderr, /\[ERP\]\[FATAL\]/);
});

test('v2.2.76: 剩余 6 处业务舍入统一为十进制 round2，且备份锁文件权限收紧至 600', () => {
  for (const rel of [
    'src/app/api/export/excel/route.ts',
    'src/app/api/customers/import/route.ts',
    'src/app/api/products/[id]/route.ts',
    'src/app/api/products/import/route.ts',
  ]) {
    const src = read(rel);
    assert.match(src, /import \{[^}]*\bround2\b[^}]*\} from '@\/lib\/money';/);
    assert.doesNotMatch(src, /Math\.round\([^\n]*\*\s*100\)\s*\/\s*100/);
  }

  const orderLines = read('mobile/app/src/lib/order-lines.ts');
  assert.match(orderLines, /export const round2 =/);
  for (const rel of ['mobile/app/src/pages/Inventory.tsx', 'mobile/app/src/pages/SalesEditor.tsx']) {
    const src = read(rel);
    assert.match(src, /import \{[^}]*\bround2\b[^}]*\} from '\.\.\/lib\/order-lines\.ts';/);
    assert.doesNotMatch(src, /Math\.round\([^\n]*\*\s*100\)\s*\/\s*100/);
  }

  const backupSh = read('backup/backup.sh');
  assert.match(backupSh, /chmod 700 "\$BACKUP_DIR" 2>\/dev\/null \|\| true/);
  assert.match(backupSh, /chmod 600 "\$BACKUP_LOCK_FILE" 2>\/dev\/null \|\| true/);
});

test('v2.2.76-fix1 V276-M01/M02: Compose 透传 REQUIRE_DATA_ENCRYPTION_KEY、provisioner 跳过 DEK 校验且非空 DEK 走强度校验', () => {
  for (const rel of ['docker-compose.yaml', 'docker-compose.local.yaml']) {
    const yml = read(rel);
    assert.match(yml, /REQUIRE_DATA_ENCRYPTION_KEY:\s*\$\{REQUIRE_DATA_ENCRYPTION_KEY:-0\}/);
  }

  const script = resolve(root, 'scripts/check-jwt-secret.mjs');
  const strongJwt = '9f4a8c2d7e1b5f0a3c6d9e2f4a7b1c8d5e0f3a6b9c2d4e7f8a1b3c5d7e9f0a2b';

  const provRun = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, ERP_SERVICE_MODE: 'provisioner', JWT_SECRET: strongJwt, DATA_ENCRYPTION_KEY: '', REQUIRE_DATA_ENCRYPTION_KEY: '1' },
  });
  assert.equal(provRun.status, 0);
  assert.doesNotMatch(provRun.stderr, /\[ERP\]\[WARN\]/);
  assert.doesNotMatch(provRun.stderr, /\[ERP\]\[FATAL\]/);

  const weakDekWarn = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, ERP_SERVICE_MODE: '', JWT_SECRET: strongJwt, DATA_ENCRYPTION_KEY: '123456', REQUIRE_DATA_ENCRYPTION_KEY: '' },
  });
  assert.equal(weakDekWarn.status, 0);
  assert.match(weakDekWarn.stderr, /\[ERP\]\[WARN\].*DATA_ENCRYPTION_KEY/);

  const weakDekStrict = spawnSync(process.execPath, [script], {
    encoding: 'utf8',
    env: { ...process.env, ERP_SERVICE_MODE: '', JWT_SECRET: strongJwt, DATA_ENCRYPTION_KEY: 'change-me-example-secret-value-12345', REQUIRE_DATA_ENCRYPTION_KEY: '1' },
  });
  assert.equal(weakDekStrict.status, 1);
  assert.match(weakDekStrict.stderr, /\[ERP\]\[FATAL\].*DATA_ENCRYPTION_KEY/);
});

test('v2.2.76-fix1 V276-L01/L02/L03: 超管提权成功审计与限流、平台通知二次验证、ip-databases withNoStore 与十进制 sumMoney', () => {
  const reauthRoute = read('src/app/api/superadmin/reauth/route.ts');
  assert.match(reauthRoute, /action:\s*'SUPERADMIN_REAUTH_SUCCESS'/);
  assert.match(reauthRoute, /entityType:\s*'PlatformAdmin'/);
  assert.match(read('src/app/api/superadmin/security/route.ts'), /'SUPERADMIN_REAUTH_SUCCESS'/);
  assert.match(read('src/lib/audit-action-labels.ts'), /SUPERADMIN_REAUTH_SUCCESS:\s*'超管二次验证通过'/);
  assert.match(read('src/lib/audit-categories.ts'), /'SUPERADMIN_REAUTH_SUCCESS'/);

  const rateLimit = read('src/lib/rate-limit-memory.ts');
  assert.match(rateLimit, /'\/api\/superadmin\/reauth'/);

  const ipDbRoute = read('src/app/api/superadmin/ip-databases/route.ts');
  assert.doesNotMatch(ipDbRoute, /if \(!jsonBody\.ok\) return jsonBody\.response;/);
  assert.equal((ipDbRoute.match(/if \(!jsonBody\.ok\) return withNoStore\(jsonBody\.response\);/g) || []).length, 3);

  const notifRoute = read('src/app/api/superadmin/notifications/route.ts');
  assert.match(notifRoute, /verifyElevatedAccess\(auth\.user\)/);
  assert.match(notifRoute, /verifySuperAdminReauth\(\{/);
  assert.match(notifRoute, /actionLabel:\s*'修改平台通知配置'/);

  const ws = read('src/components/SuperAdminWorkspace.tsx');
  assert.match(ws, /<PlatformNotificationCenter totpEnabled=\{totpEnabled\} \/>/);
  const notifUi = read('src/components/superadmin/PlatformNotificationCenter.tsx');
  assert.match(notifUi, /<SuperAdminReauthDialog/);
  assert.match(notifUi, /\/api\/superadmin\/reauth/);

  const excelRoute = read('src/app/api/export/excel/route.ts');
  assert.match(excelRoute, /debtBalance:\s*sumMoney\(debtValues\)/);
  const prodIdRoute = read('src/app/api/products/[id]/route.ts');
  assert.match(prodIdRoute, /const sumStock = sumMoney\(/);
  assert.match(prodIdRoute, /const totalVariantStock = sumMoney\(/);
  const notifPanel = read('src/components/notifications/NotificationCenterPanel.tsx');
  assert.match(notifPanel, /try \{\s*if \(beforeSave\)/);
  const prodImportRoute = read('src/app/api/products/import/route.ts');
  assert.match(prodImportRoute, /const totalStock = sumMoney\(/);
  assert.match(prodImportRoute, /const remainingStock = sumMoney\(/);
});
