import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  publicTenantHttpStatus,
  TenantConflictError,
  TenantInputError,
  TenantProvisionerQuotaExceededError,
  TenantProvisionerUnavailableError,
  normalizeTenantRegistrationError,
  tenantUniqueConflict,
} from '../src/lib/tenant-registration-errors';
import { provisionTenantSchemaRemote } from '../src/lib/schema-provisioner-client';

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
  assert.equal(tenantUniqueConflict({
    code: 'P2002',
    meta: { driverAdapterError: { cause: { constraint: { index: 'users_username_key', fields: ['username'] } } } },
  }), null);
});

test('Prisma 7 PostgreSQL adapter constraint metadata maps concurrent account conflicts to 409', async () => {
  const errors = Array.from({ length: 4 }, () => ({
    code: 'P2002',
    meta: {
      driverAdapterError: {
        cause: { constraint: { index: 'tenants_account_code_key', fields: ['account_code'] } },
      },
    },
  }));
  const statuses = await Promise.all(errors.map(async (error) =>
    publicTenantHttpStatus(normalizeTenantRegistrationError(error))
  ));

  assert.deepEqual(statuses, [409, 409, 409, 409]);
  assert.equal(publicTenantHttpStatus(normalizeTenantRegistrationError({
    code: 'P2002',
    meta: { driverAdapterError: { cause: { constraint: { index: 'tenants_email_key', fields: ['email'] } } } },
  })), 409);
  assert.equal(publicTenantHttpStatus(normalizeTenantRegistrationError({
    code: 'P2002',
    meta: { driverAdapterError: { cause: { constraint: { index: 'tenants_schema_name_key', fields: ['schema_name'] } } } },
  })), 409);
});

test('transient provisioner transport failures and explicit unready responses map to retryable 503', async () => {
  const previousFetch = globalThis.fetch;
  const previousUrl = process.env.ERP_SCHEMA_PROVISIONER_URL;
  const previousSecret = process.env.JWT_SECRET;
  process.env.ERP_SCHEMA_PROVISIONER_URL = 'http://provisioner:3001';
  process.env.JWT_SECRET = 'synthetic-test-secret-that-is-long-enough';
  try {
    globalThis.fetch = (async () => { throw new TypeError('fetch failed'); }) as typeof fetch;
    await assert.rejects(provisionTenantSchemaRemote('jh_t_test_abcdef'), (error: unknown) => {
      assert.ok(error instanceof TenantProvisionerUnavailableError);
      assert.equal(publicTenantHttpStatus(error), 503);
      return true;
    });

    globalThis.fetch = (async () => { throw new TypeError('Failed to parse URL from malformed'); }) as typeof fetch;
    await assert.rejects(provisionTenantSchemaRemote('jh_t_test_abcdef'), (error: unknown) => {
      assert.equal(publicTenantHttpStatus(error), 500);
      return true;
    });

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'starting' }), {
      status: 503,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
    await assert.rejects(provisionTenantSchemaRemote('jh_t_test_abcdef'), (error: unknown) => {
      assert.ok(error instanceof TenantProvisionerUnavailableError);
      assert.equal(publicTenantHttpStatus(error), 503);
      return true;
    });

    globalThis.fetch = (async () => new Response(JSON.stringify({ error: 'too many tenant schemas created in the last hour' }), {
      status: 429,
      headers: { 'content-type': 'application/json' },
    })) as typeof fetch;
    await assert.rejects(provisionTenantSchemaRemote('jh_t_test_abcdef'), (error: unknown) => {
      assert.ok(error instanceof TenantProvisionerQuotaExceededError);
      assert.ok(error instanceof TenantInputError);
      assert.equal(error.message, '一小时内新建账套过多，请稍后再试');
      assert.equal(publicTenantHttpStatus(error), 429);
      return true;
    });

    globalThis.fetch = (async () => new Response('{}', { status: 500 })) as typeof fetch;
    await assert.rejects(provisionTenantSchemaRemote('jh_t_test_abcdef'), (error: unknown) => {
      assert.equal(publicTenantHttpStatus(error), 500);
      return true;
    });
  } finally {
    globalThis.fetch = previousFetch;
    if (previousUrl === undefined) delete process.env.ERP_SCHEMA_PROVISIONER_URL;
    else process.env.ERP_SCHEMA_PROVISIONER_URL = previousUrl;
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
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
  const superadminRoute = read('src/app/api/tenants/route.ts');
  const tenant = read('src/lib/tenant.ts');
  const provisioner = read('scripts/schema-provisioner.mjs');
  const dockerfile = read('Dockerfile');

  assert.match(route, /publicTenantHttpStatus\(err\)/);
  assert.match(route, /publicTenantErrorMessage\(err, '注册主账号失败'\)/);
  assert.match(route, /Retry-After': '5'/);
  assert.match(superadminRoute, /publicTenantHttpStatus\(err\)/);
  assert.match(superadminRoute, /publicTenantErrorMessage\(err, '创建主账号失败'\)/);
  assert.match(superadminRoute, /Retry-After': '5'/);
  assert.match(tenant, /err instanceof TenantProvisionerUnavailableError\) return err\.message/);
  assert.match(tenant, /if \(err instanceof TenantInputError\) return err\.message/);
  assert.match(tenant, /const registrationError = normalizeTenantRegistrationError\(err\)/);
  assert.match(tenant, /if \(registrationError instanceof TenantInputError\) throw registrationError;\s*throw registrationError;/);
  assert.doesNotMatch(tenant, /code\?: string\}\)\.code === 'P2002'\) throw new TenantInputError/);
  assert.match(tenant, /if \(cleanupFailed\)[\s\S]*?registrationConflict\)[\s\S]*?throw registrationConflict/);
  assert.match(provisioner, /await withClient\(\(c\) => c\.query\('SELECT 1'\)\)/);
  assert.match(provisioner, /if \(isTemporaryDatabaseUnavailable\(e\)\) return send\(res, 503, \{ ok: false, error: 'database not ready' \}\)/);
  assert.match(provisioner, /database health check failed[\s\S]*?return send\(res, 500/);
  assert.match(provisioner, /isTemporaryDatabaseUnavailable\(e\)[\s\S]*?send\(res, 503, \{ error: 'database temporarily unavailable' \}\)/);
  assert.match(dockerfile, /COPY --from=builder \/app\/scripts\/schema-provisioner-errors\.mjs \.\/scripts\/schema-provisioner-errors\.mjs/);
  assert.match(dockerfile, /chmod 644 .*scripts\/schema-provisioner-errors\.mjs/);
  assert.match(dockerfile, /COPY --from=builder \/app\/src\/lib\/tenant-login-credentials\.mjs \.\/src\/lib\/tenant-login-credentials\.mjs/);
  assert.match(dockerfile, /chmod 644 .*src\/lib\/tenant-login-credentials\.mjs/);
  const rollback = provisioner.slice(provisioner.indexOf('async function rollback'), provisioner.indexOf('async function archiveWith'));
  assert.match(rollback, /has_objects/);
  assert.match(rollback, /schema is not empty; refusing physical deletion/);
  assert.doesNotMatch(rollback, /DROP SCHEMA[^\n]*CASCADE/);
});

test('pure Docker DB and backup commands pass the current role schema version explicitly', () => {
  const install = read('INSTALL.md');
  const dbRun = install.slice(install.indexOf('### 第 3 步：启动 PostgreSQL'), install.indexOf('### 第 4 步：启动内部 provisioner'));
  const backupStart = install.indexOf('### 第 6 步：启动每日定时');
  assert.ok(backupStart > 0);
  const backupRun = install.slice(backupStart, install.indexOf('\n---', backupStart));

  assert.match(dbRun, /-e ERP_ROLE_SCHEMA_VERSION=8/);
  assert.match(backupRun, /-e ERP_ROLE_SCHEMA_VERSION=8/);
  assert.match(dbRun, /docker exec jh-erp-db/);
  assert.match(dbRun, /SELECT schema_version FROM jh_erp_meta\.role_schema_metadata WHERE id = 1/);
  assert.match(dbRun, /actual.*ERP_ROLE_SCHEMA_VERSION/);
});

test('backup Cron is required through .env and is not database-managed by the app', () => {
  const envExample = read('.env.example');
  const backupSettings = read('src/lib/backup-settings.ts');
  assert.match(envExample, /^BACKUP_CRON='0 3 \* \* \*'$/m);
  assert.doesNotMatch(backupSettings, /BACKUP_CRON|cron:/);
});

test('fresh PostgreSQL 18 named volume setup documents image-managed UID 70 ownership', () => {
  const install = read('INSTALL.md');
  const compose = read('docker-compose.yaml');
  // v2.1.79：数据库数据改挂 Docker 命名卷 pg18_data，宿主机不再需要 data/pg18 目录与 chown，
  // 卷内目录归属由 PostgreSQL 18 官方镜像按 UID 70 初始化。
  assert.match(compose, /pg18_data:\/var\/lib\/postgresql/);
  assert.match(install, /`pg18_data`/);
  assert.match(install, /UID(?:\/GID)? `?70`?/);
  assert.doesNotMatch(install, /sudo chown -R 70:70 data\/pg18/);
  assert.doesNotMatch(install, /sudo chmod 700 data\/pg18/);
});

test('current docs state role schema version 8 and retain accurate historical version notes', () => {
  const install = read('INSTALL.md');
  const handoff = read('AI-AGENT-HANDOFF.md');
  const historicalTest = read('tests/v2.1.30-hardening.test.mjs');

  // v2.1.58：INSTALL 只写当前版本；历代版本说明原文移入 CHANGELOG.md
  const changelog = read('CHANGELOG.md');
  assert.match(install, /数据库角色 schema 版本 8/);
  assert.doesNotMatch(install, /角色 Schema 版本 7 → 8|ERP_ROLE_SCHEMA_VERSION=7/);
  assert.match(changelog, /v2\.1\.57：租户独立登录、上下文隔离与数据库角色加固/);
  assert.match(changelog, /角色 Schema 版本 7 → 8/);
  assert.match(changelog, /v2\.1\.30 历史[^\n]*角色版本 4/);
  assert.match(handoff, /角色权限版本沿革.*v2\.1\.30 为版本 4.*当前 v2\.1\.59 为版本 8/);
  assert.match(historicalTest, /v2\.1\.30 历史权限收敛规则.*当前角色版本 8/);
});
