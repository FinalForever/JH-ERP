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
