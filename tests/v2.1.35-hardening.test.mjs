import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (path) => readFileSync(new URL(`../${path}`, import.meta.url), 'utf8');

test('v2.1.35 app health maps database dependency failures to generic 503', () => {
  const health = read('src/app/api/health/route.ts');
  assert.match(health, /catch \{\s*return NextResponse\.json\(\{ status: 'error' \}, \{ status: 503 \}\);/);
  assert.doesNotMatch(health, /e\?\.message|err\.message|stack/);
});

test('v2.1.35 tenant registration locks normalized identity values before duplicate lookup and provisioning', () => {
  const tenant = read('src/lib/tenant.ts');
  const start = tenant.indexOf('export async function provisionTenantAccount');
  const end = tenant.indexOf('export async function archiveTenantSchema');
  const registration = tenant.slice(start, end);
  const lockAt = registration.indexOf("hashtext('jh-erp-tenant-identity')");
  const duplicateAt = registration.indexOf('tx.tenant.findFirst');
  const provisionAt = registration.indexOf('provisionTenantSchemaRemote(schemaName)');
  const registerAt = registration.indexOf('tx.tenant.create');
  assert.ok(lockAt >= 0 && lockAt < duplicateAt, 'identity lock must precede duplicate lookup');
  assert.ok(duplicateAt < provisionAt && provisionAt < registerAt, 'duplicate lookup must precede provisioning and registry insert');
  assert.ok(registration.includes('const identityValues = [...new Set([accountCode, ...(email ? [email] : [])])].sort();'));
  assert.match(registration, /timeout: 240_000/);
});

test('v2.1.35 provisioner quota uses a persistent rolling-hour ledger and a cross-instance transaction lock', () => {
  const provisioner = read('scripts/schema-provisioner.mjs');
  const reservation = provisioner.slice(provisioner.indexOf('async function reserveProvisionQuota'), provisioner.indexOf('// 串行执行'));
  assert.match(reservation, /pg_advisory_xact_lock/);
  assert.match(reservation, /clock_timestamp\(\)/);
  assert.match(reservation, /DELETE FROM jh_erp_prov\.schema_create_attempts/);
  assert.match(reservation, /SELECT count\(\*\) AS count FROM jh_erp_prov\.schema_create_attempts/);
  assert.match(reservation, /INSERT INTO jh_erp_prov\.schema_create_attempts/);
  assert.doesNotMatch(provisioner, /const createTimes = \[\]/);
  assert.match(read('database/roles/prov-registry.sql'), /CREATE TABLE IF NOT EXISTS jh_erp_prov\.schema_create_attempts/);
});

test('v2.1.35 role version 8 is consistent and quota registry stays migrator-only', () => {
  assert.equal(JSON.parse(read('src/lib/role-schema-version.json')).expectedVersion, 8);
  const composeVersions = [...read('docker-compose.yaml').matchAll(/ERP_ROLE_SCHEMA_VERSION:\s*"(\d+)"/g)].map((match) => match[1]);
  assert.deepEqual(composeVersions, ['8', '8']);
  const roles = read('database/roles/application-roles.sql');
  assert.match(roles, /REVOKE ALL ON ALL TABLES IN SCHEMA jh_erp_prov FROM %I/);
  assert.match(roles, /GRANT SELECT, INSERT, UPDATE, DELETE ON ALL TABLES IN SCHEMA jh_erp_prov TO %I/);
  assert.doesNotMatch(roles, /GRANT[^\n]*jh_erp_prov[^\n]*runtime_user/);
});
