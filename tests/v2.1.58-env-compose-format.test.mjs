// v2.1.58：.env.example / docker-compose.yaml 新格式与运行要求一致；密钥文档覆盖全部密钥类变量；占位值被拒绝。
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (p) => readFileSync(p, 'utf8');
const compose = read('docker-compose.yaml');
const env = read('.env.example');
const install = read('INSTALL.md');

const envKeys = [...env.matchAll(/^([A-Z][A-Z0-9_]*)=/gm)].map((m) => m[1]);
const composeRefs = [...new Set([...compose.matchAll(/(?<!\$)\$\{([A-Z][A-Z0-9_]*)/g)].map((m) => m[1]))]; // $${X} 是容器内变量
const section = (name, next) => compose.slice(compose.indexOf(`\n  ${name}:`), next ? compose.indexOf(`\n  ${next}:`) : compose.indexOf('\nnetworks:'));

// 代码实际读取的密钥 / 口令类变量（.env 层面）
const SECRET_VARS = [
  'POSTGRES_PASSWORD', 'ERP_RUNTIME_PASSWORD', 'ERP_MIGRATOR_PASSWORD', 'ERP_TENANT_LOGIN_SECRET',
  'JWT_SECRET', 'DATA_ENCRYPTION_KEY', 'BACKUP_ENCRYPTION_KEY', 'BACKUP_ALERT_SECRET', 'DATABASE_URL',
];

test('v2.1.58 compose 引用的每个变量都在 .env.example 中，.env.example 的每个变量都被 compose 使用', () => {
  assert.deepEqual(composeRefs.filter((k) => !envKeys.includes(k)), []);
  assert.deepEqual(envKeys.filter((k) => !composeRefs.includes(k)), []);
  assert.equal(new Set(envKeys).size, envKeys.length, '.env.example 无重复变量');
});

test('v2.1.58 必填密钥在 compose 中 fail-fast；空值会导致崩溃的参数带默认值', () => {
  for (const key of ['POSTGRES_PASSWORD', 'ERP_RUNTIME_PASSWORD', 'ERP_MIGRATOR_PASSWORD', 'ERP_TENANT_LOGIN_SECRET', 'JWT_SECRET', 'BACKUP_ALERT_SECRET', 'BACKUP_ENCRYPTION_KEY', 'ERP_RUNTIME_USER', 'ERP_MIGRATOR_USER']) {
    const refs = [...compose.matchAll(new RegExp(`(?<!\\$)\\$\\{${key}(:[?-][^}]*)?\\}`, 'g'))];
    assert.ok(refs.length > 0, key);
    for (const ref of refs) assert.match(ref[0], /:\?/, `${key} must be required wherever referenced`);
  }
  for (const [key, def] of Object.entries({
    PG_CONNECTION_BUDGET: '40', PG_CONNECTION_WAIT_TIMEOUT_MS: '15000', APP_PORT: '3000', APP_BIND_ADDR: '0.0.0.0',
    IP2REGION_DB_DIR: '/app/geoip', POSTGRES_DB: 'jh_erp', POSTGRES_USER: 'erp_user',
  })) {
    const refs = [...compose.matchAll(new RegExp(`(?<!\\$)\\$\\{${key}(:[?-][^}]*)?\\}`, 'g'))];
    assert.ok(refs.length > 0, key);
    for (const ref of refs) assert.equal(ref[0], `\${${key}:-${def}}`, `${key} default`);
  }
});

test('v2.1.58 compose 保留全部安全设置与 v8 角色版本', () => {
  const app = section('app', 'provisioner');
  const prov = section('provisioner', 'db');
  const db = section('db', 'backup');
  const backup = section('backup');
  for (const svc of [app, prov, db, backup]) assert.match(svc, /security_opt:\s*\n\s*- no-new-privileges:true/);
  for (const svc of [app, prov, backup]) assert.match(svc, /\n\s+init: true/);
  assert.match(backup, /cap_drop:\s*\n\s*- ALL\s*\n\s*cap_add:\s*\n\s*- CHOWN\s*\n\s*- FOWNER\s*\n\s*- DAC_READ_SEARCH\s*\n\s*- SETUID\s*\n\s*- SETGID/);
  assert.equal([...compose.matchAll(/ERP_ROLE_SCHEMA_VERSION: "8"/g)].length, 2);
  assert.doesNotMatch(db, /ports:/);
  assert.doesNotMatch(prov, /ports:/);
  assert.match(db, /expose:\s*\n\s*- "5432"/);
  assert.doesNotMatch(app, /ERP_MIGRATOR_PASSWORD|DATABASE_MIGRATOR_URL|POSTGRES_PASSWORD/);
  for (const svc of [app, prov, db, backup]) assert.match(svc, /ERP_TENANT_LOGIN_SECRET: \$\{ERP_TENANT_LOGIN_SECRET:\?/);
  for (const svc of [app, prov, db]) assert.match(svc, /healthcheck:/);
  assert.match(app, /provisioner:\s*\n\s*condition: service_healthy/);
  assert.doesNotMatch(app, /PROXY_SHARED_SECRET|TRUST_PROXY_HEADERS/);
  assert.doesNotMatch(env, /^(PROXY_SHARED_SECRET|TRUST_PROXY_HEADERS)=/m);
  assert.doesNotMatch(compose, /TRUST_PROXY_HEADERS/);
  assert.doesNotMatch(app, /PDF_EXPORT_MAX_BODY_BYTES|PDF_RENDER_CONCURRENCY|UPLOAD_ORPHAN_SWEEP/);
  assert.match(app, /HTTP_ALLOWED_CIDRS: \$\{HTTP_ALLOWED_CIDRS:-\}/);
  assert.match(read('src/lib/access-guard.ts'), /DEFAULT_HTTP_ALLOWED_CIDRS = '192\.168\.0\.0\/16,10\.0\.0\.0\/8,172\.21\.0\.1\/32,fd00::\/8'/);
  assert.match(app, /host_ip: "\$\{APP_BIND_ADDR:-0\.0\.0\.0\}"/);
});

test('v2.1.58 .env.example 与 INSTALL 为每个密钥写明用途、要求、生成方法与更换后果', () => {
  for (const key of SECRET_VARS) {
    assert.ok(envKeys.includes(key), key);
    assert.match(install, new RegExp(`\\| \`${key}\` \\|`), `INSTALL secret table lists ${key}`);
  }
  assert.match(install, /`backup\/rclone\.conf`/);
  for (const text of [env, install]) {
    assert.match(text, /openssl rand -hex 32/);
    assert.match(text, /RandomNumberGenerator/, 'PowerShell 方式');
    assert.match(text, /crypto\.getRandomValues/, '浏览器离线方式');
  }
  assert.match(env, /ERP_TENANT_LOGIN_SECRET[\s\S]{0,40}正好 64 位十六进制|正好 64 位十六进制[\s\S]{0,200}ERP_TENANT_LOGIN_SECRET=/);
  assert.match(install, /openssl rand -hex 24/);
  assert.match(install, /48 位十六进制共享密钥/);
  assert.doesNotMatch(install, /\| `PROXY_SHARED_SECRET` \|/);
  assert.match(env, /更换[^\n]*重新登录/);
  assert.match(install, /从 v2\.1\.55 及更早版本升级时，`\.env` 必须新增一行 `ERP_TENANT_LOGIN_SECRET=/);
  assert.doesNotMatch(install, /升级无需任何手动步骤/);
});

test('v2.1.58 文档中的长度要求与代码校验一致', () => {
  assert.match(read('scripts/check-jwt-secret.mjs'), /JWT_SECRET_MIN_LENGTH = 32/);
  assert.match(read('src/lib/proxy-shared-secret.ts'), /MIN_PROXY_SHARED_SECRET_LENGTH = 24/);
  assert.match(read('src/lib/proxy-shared-secret.ts'), /MAX_PROXY_SHARED_SECRET_LENGTH = 512/);
  assert.match(read('src/lib/tenant-login-credentials.mjs'), /\^\[a-f0-9\]\{64\}\$/);
  assert.match(read('database/apply-application-roles.sh'), /-lt 32/);
  assert.match(read('src/lib/crypto-field.ts'), /raw\.length < 32/);
  assert.match(read('src/app/api/internal/backup-alert/route.ts'), /secret\.length < 32/);
});

test('v2.1.58 数据库角色口令为占位值时授权脚本拒绝执行（不输出口令）', () => {
  const placeholder = 'REPLACE_WITH_UNIQUE_64_HEX_RANDOM_CHARS';
  const result = spawnSync('sh', ['database/apply-application-roles.sh'], {
    encoding: 'utf8',
    env: {
      PATH: process.env.PATH,
      POSTGRES_USER: 'erp_user', POSTGRES_PASSWORD: 'a'.repeat(64), POSTGRES_DB: 'jh_erp',
      ERP_RUNTIME_USER: 'erp_runtime', ERP_RUNTIME_PASSWORD: placeholder,
      ERP_MIGRATOR_USER: 'erp_migrator', ERP_MIGRATOR_PASSWORD: 'b'.repeat(64),
      ERP_TENANT_LOGIN_SECRET: 'c'.repeat(64), ERP_ROLE_SCHEMA_VERSION: '8',
    },
  });
  assert.equal(result.status, 2, result.stderr);
  assert.match(result.stderr, /占位值/);
  assert.doesNotMatch(result.stderr + result.stdout, new RegExp(placeholder));
  const dbEntry = read('database/db-entrypoint.sh');
  assert.match(dbEntry, /reject_placeholder POSTGRES_PASSWORD/);
  assert.match(read('backup/backup.sh'), /BACKUP_ENCRYPTION_KEY 仍是 \.env\.example 中的占位值/);
});

test('v2.1.58/v2.1.91 备份告警入口：空请求体 400、超过 4KB 413，均先于配置检查；仅未配置时 503', () => {
  const route = read('src/app/api/internal/backup-alert/route.ts');
  // v2.1.91：体积上限改为按 4096 字节流式读取（readBodyTextWithLimit），不再只看 Content-Length。
  // 顺序：读正文（超限在 catch 里 413）→ 空体 400 → 未配置 503 → 验签 401。
  const readBody = route.indexOf('readBodyTextWithLimit(request, BACKUP_ALERT_MAX_BODY_BYTES)');
  const tooLarge = route.indexOf('err instanceof RequestBodyTooLargeError');
  const empty = route.indexOf('if (body.length === 0)');
  const unconfigured = route.indexOf('secret.length < 32');
  const signature = route.indexOf('verifyBackupAlertSignature(');
  assert.ok(readBody > 0 && tooLarge > readBody && empty > tooLarge && unconfigured > empty && signature > unconfigured);
  assert.match(route.slice(tooLarge, empty), /status: 413/);
  assert.match(route.slice(empty, unconfigured), /status: 400/);
  assert.match(route.slice(unconfigured, signature), /status: 503/);
});
