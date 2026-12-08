import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  publicTenantHttpStatus,
  TenantConflictError,
  TenantInputError,
  normalizeTenantRegistrationError,
  tenantUniqueConflict,
} from '../src/lib/tenant-registration-errors';

const read = (path: string) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('known tenant registry unique conflicts map only their own fields to HTTP 409', () => {
  const account = tenantUniqueConflict({ code: 'P2002', meta: { target: ['account_code'] } });
  const email = tenantUniqueConflict({ code: 'P2002', meta: { target: 'email' } });
  const schema = tenantUniqueConflict({ code: 'P2002', meta: { target: ['schema_name'] } });

  assert.ok(account instanceof TenantConflictError);
  assert.equal(account.message, '该主账号已被占用，请更换其他主账号');
  assert.ok(email instanceof TenantConflictError);
  assert.equal(email.message, '该邮箱已被其他主账号绑定');
  assert.ok(schema instanceof TenantConflictError);
  assert.equal(publicTenantHttpStatus(account), 409);
  assert.equal(publicTenantHttpStatus(email), 409);
  assert.equal(publicTenantHttpStatus(schema), 409);
});

test('unknown P2002 targets are not mislabeled as account/email conflicts', () => {
  assert.equal(tenantUniqueConflict({ code: 'P2002', meta: { target: ['username'] } }), null);
  assert.equal(tenantUniqueConflict({ code: 'P2002' }), null);
  assert.equal(publicTenantHttpStatus({ code: 'P2002', meta: { target: ['username'] } }), 500);
});

test('tenant registration status distinguishes validation, conflict, and internal errors', () => {
  assert.equal(publicTenantHttpStatus(new TenantInputError('invalid input')), 400);
  assert.equal(publicTenantHttpStatus(new TenantConflictError('already registered')), 409);
  assert.equal(publicTenantHttpStatus(new Error('database unavailable')), 500);
});

test('unknown P2002 registration errors remain internal failures after normalization', () => {
  const unknown = { code: 'P2002', meta: { target: ['username'] } };
  const normalized = normalizeTenantRegistrationError(unknown);

  assert.equal(normalized, unknown);
  assert.equal(publicTenantHttpStatus(normalized), 500);
  assert.ok(normalizeTenantRegistrationError({ code: 'P2002', meta: { target: ['account_code'] } }) instanceof TenantConflictError);
});

test('registration route uses typed status mapping and does not physically drop a non-empty failed schema', () => {
  const route = read('src/app/api/tenants/register/route.ts');
  const tenant = read('src/lib/tenant.ts');
  const provisioner = read('scripts/schema-provisioner.mjs');

  assert.match(route, /publicTenantHttpStatus\(err\)/);
  assert.match(tenant, /const registrationError = normalizeTenantRegistrationError\(err\)/);
  assert.match(tenant, /if \(registrationError instanceof TenantInputError\) throw registrationError;\s*throw registrationError;/);
  assert.doesNotMatch(tenant, /code\?: string\}\)\.code === 'P2002'\) throw new TenantInputError/);
  assert.match(tenant, /if \(cleanupFailed\)[\s\S]*?registrationConflict\)[\s\S]*?throw registrationConflict/);
  const rollback = provisioner.slice(provisioner.indexOf('async function rollback'), provisioner.indexOf('async function archiveWith'));
  assert.match(rollback, /has_objects/);
  assert.match(rollback, /schema is not empty; refusing physical deletion/);
  assert.doesNotMatch(rollback, /DROP SCHEMA[^\n]*CASCADE/);
});

test('pure Docker DB and backup commands pass the current role schema version explicitly', () => {
  const install = read('INSTALL.md');
  const dbRun = install.slice(install.indexOf('### 第 3 步：启动 PostgreSQL'), install.indexOf('### 第 4 步：启动内部 provisioner'));
  const backupRun = install.slice(install.indexOf('### 第 6 步：启动每日定时'), install.indexOf('## 六、公网 HTTPS'));

  assert.match(dbRun, /-e ERP_ROLE_SCHEMA_VERSION=5/);
  assert.match(backupRun, /-e ERP_ROLE_SCHEMA_VERSION=5/);
});

test('pure Docker example cron value is shell-safe for source .env', () => {
  const envExample = read('.env.example');
  assert.match(envExample, /^BACKUP_CRON=['"]0 3 \* \* \*['"]$/m);
});

test('fresh PostgreSQL 18 bind mount setup documents private UID 70 ownership', () => {
  const install = read('INSTALL.md');
  assert.match(install, /sudo chown -R 70:70 data\/pg18/);
  assert.match(install, /sudo chmod 700 data\/pg18/);
});

test('current docs state role schema version 5 while v2.1.30 version 4 is explicitly historical', () => {
  const install = read('INSTALL.md');
  const handoff = read('AI-AGENT-HANDOFF.md');
  const historicalTest = read('tests/v2.1.30-hardening.test.mjs');

  assert.match(install, /本版（v2\.1\.32）角色 schema 版本仍为 5/);
  assert.match(install, /v2\.1\.30 历史[^\n]*角色版本 4/);
  assert.match(handoff, /角色版本 4（v2\.1\.30 历史；当前 v2\.1\.32 为 5）/);
  assert.match(historicalTest, /v2\.1\.30 历史权限收敛规则.*当前角色版本 5/);
});
