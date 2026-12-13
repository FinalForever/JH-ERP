import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { generateInviteCode, getInviteStatus, isValidInviteCodeFormat } from '../src/lib/registration-invite';
import { computeUpsertTables, isBackupDue, topoSortTables, TENANT_BACKUP_EXCLUDED_TABLES } from '../src/lib/tenant-backup';

const root = process.cwd();
const read = (p: string) => readFileSync(join(root, p), 'utf8');

test('v1.52 邀请码状态：停用 / 过期 / 次数用完 / 有效', () => {
  const now = new Date('2026-11-30T08:00:00Z');
  const base = { isActive: true, expiresAt: null as Date | null, maxUses: null as number | null, usedCount: 0 };
  assert.equal(getInviteStatus(base, now), 'ACTIVE');
  assert.equal(getInviteStatus({ ...base, isActive: false }, now), 'DISABLED');
  assert.equal(getInviteStatus({ ...base, expiresAt: new Date('2026-11-30T07:59:59Z') }, now), 'EXPIRED');
  assert.equal(getInviteStatus({ ...base, expiresAt: new Date('2026-12-01T00:00:00Z') }, now), 'ACTIVE');
  assert.equal(getInviteStatus({ ...base, maxUses: 3, usedCount: 3 }, now), 'USED_UP');
  assert.equal(getInviteStatus({ ...base, maxUses: 3, usedCount: 2 }, now), 'ACTIVE');
  const code = generateInviteCode();
  assert.match(code, /^[A-HJ-NP-Z2-9]{8}$/);
  assert.ok(isValidInviteCodeFormat(code));
  assert.ok(!isValidInviteCodeFormat('a b'));
});

test('v1.52 邀请码次数扣减是单条带条件的 UPDATE（并发不超用），注册失败会退还', () => {
  const src = read('src/lib/registration-invite.ts');
  assert.match(src, /"used_count" < "max_uses"/);
  assert.match(src, /"expires_at" > \(now\(\) AT TIME ZONE 'UTC'\)/);
  const route = read('src/app/api/tenants/register/route.ts');
  assert.match(route, /consumeInviteCode/);
  assert.match(route, /releaseInviteCode/);
  assert.match(route, /requireInviteCode: Boolean\(setting\.requireInviteCode\)/);
  // 只有不存在的邀请码计入猜测防护
  // v2.1.58：计数繁忙时返回 503（见 v2.1.58-login-attempt-retry 测试）
  assert.match(route, /if \(consumed\.unknownCode\) \{\s*try \{\s*await recordInviteFailure\(ip\);/);
});

test('v1.52 删除账套、恢复/删除备份必须二次验证超管密码与 2FA', () => {
  const tenants = read('src/app/api/tenants/route.ts');
  const del = tenants.slice(tenants.indexOf('export async function DELETE'));
  assert.ok(del.indexOf('verifySuperAdminReauth') > 0 && del.indexOf('verifySuperAdminReauth') < del.indexOf('archiveTenantSchema('));
  const backups = read('src/app/api/superadmin/backups/route.ts');
  assert.ok(backups.indexOf('verifySuperAdminReauth') < backups.indexOf('restoreTenantBackup({'));
  assert.ok(backups.indexOf('verifySuperAdminReauth') < backups.indexOf('await deleteTenantBackup('));
  const reauth = read('src/lib/superadmin-reauth.ts');
  assert.match(reauth, /verifyPassword\(/);
  assert.match(reauth, /sa\.totpEnabled/);
  assert.match(reauth, /recordLoginFailure/);
});

test('v2.1.64 超管鉴权指引不再推荐空壳别名，危险路由仍显式二次验证', () => {
  const auth = read('src/lib/auth.ts');
  assert.doesNotMatch(auth, /export\s+(?:async\s+)?function\s+requireElevatedSuperAdmin\b/);
  const handoff = read('AI-AGENT-HANDOFF.md');
  assert.doesNotMatch(handoff, /requireElevatedSuperAdmin/);
  assert.match(handoff, /普通超级管理员身份检查使用 `requireSuperAdmin\(\)`/);
  assert.match(handoff, /危险操作必须显式调用 `verifySuperAdminReauth\(\)`/);
  const tenantsDelete = read('src/app/api/tenants/route.ts').split('export async function DELETE')[1] ?? '';
  assert.ok(tenantsDelete.indexOf('verifySuperAdminReauth') > 0);
  for (const operation of ['restoreTenantBackup({', 'await deleteTenantBackup(']) {
    const backups = read('src/app/api/superadmin/backups/route.ts');
    assert.ok(backups.indexOf('verifySuperAdminReauth') >= 0);
    assert.ok(backups.indexOf('verifySuperAdminReauth') < backups.indexOf(operation));
  }
});

test('v1.52 账套备份接口只给超级管理员；初始化与导入前先做保护性备份', () => {
  for (const p of ['src/app/api/superadmin/backups/route.ts', 'src/app/api/superadmin/invites/route.ts']) {
    const src = read(p);
    for (const fn of ['GET', 'POST', 'PATCH', 'DELETE']) {
      const i = src.indexOf(`export async function ${fn}`);
      if (i < 0) continue;
      assert.match(src.slice(i, i + 200), /requireSuperAdmin\(\)/, `${p} ${fn}`);
    }
  }
  const init = read('src/app/api/settings/system-init/route.ts');
  assert.ok(init.indexOf("'PRE_INIT'") > 0 && init.indexOf("'PRE_INIT'") < init.indexOf('prisma.$transaction'));
  const imp = read('src/app/api/settings/backup/import/route.ts');
  assert.ok(imp.indexOf("'PRE_IMPORT'") > 0 && imp.indexOf("'PRE_IMPORT'") < imp.indexOf('prisma.$transaction'));
  // 账套管理员端没有任何入口能读到平台备份
  assert.doesNotMatch(read('src/components/modules/SettingsView.tsx'), /superadmin\/backups/);
});

test('v1.52 恢复顺序：父表先写、子表先删；被审计日志引用的员工/角色只按主键覆盖', () => {
  const tables = ['customers', 'products', 'roles', 'sales_order_items', 'sales_orders', 'users'];
  const fks = [
    { child: 'audit_logs', parent: 'users' },
    { child: 'users', parent: 'roles' },
    { child: 'sales_orders', parent: 'customers' },
    { child: 'sales_order_items', parent: 'sales_orders' },
    { child: 'sales_order_items', parent: 'products' },
  ];
  const order = topoSortTables(tables, fks);
  assert.ok(order.indexOf('customers') < order.indexOf('sales_orders'));
  assert.ok(order.indexOf('sales_orders') < order.indexOf('sales_order_items'));
  assert.ok(order.indexOf('roles') < order.indexOf('users'));
  assert.deepEqual([...computeUpsertTables(tables, fks)].sort(), ['roles', 'users']);
  for (const t of ['audit_logs', 'login_attempts', 'tenants', 'platform_admins', 'tenant_backups', 'registration_invites']) {
    assert.ok(TENANT_BACKUP_EXCLUDED_TABLES.has(t), t);
  }
});

test('v1.52 定时备份到期判断与轮换只删 AUTO', () => {
  const now = new Date('2026-11-30T12:00:00Z');
  assert.equal(isBackupDue({ enabled: false, intervalHours: 24, lastRunAt: null }, now), false);
  assert.equal(isBackupDue({ enabled: true, intervalHours: 24, lastRunAt: null }, now), true);
  assert.equal(isBackupDue({ enabled: true, intervalHours: 24, lastRunAt: new Date('2026-11-29T13:00:00Z') }, now), false);
  assert.equal(isBackupDue({ enabled: true, intervalHours: 24, lastRunAt: new Date('2026-11-29T12:00:00Z') }, now), true);
  const src = read('src/lib/tenant-backup.ts');
  assert.match(src, /where: \{ schemaName: schema, kind: 'AUTO' \}/);
});

test('v1.52 部署：账套备份目录挂载、权限与忽略规则', () => {
  assert.match(read('docker-compose.yaml'), /\.\/tenant-backups:\/app\/tenant-backups/);
  assert.match(read('docker-entrypoint.sh'), /chown -R nextjs:nodejs "\$TENANT_BACKUP_PATH"/);
  assert.match(read('.gitignore'), /^\/tenant-backups\/$/m);
  assert.match(read('.dockerignore'), /^\/tenant-backups$/m);
});
