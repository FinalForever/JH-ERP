import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { gzipSync } from 'node:zlib';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const read = (p) => readFileSync(join(root, p), 'utf8');

// ---------------------------------------------------------------- N2 / N7: v2.1.31 database role schema supervision
 test('N2: PostgreSQL entrypoint waits for TCP readiness and uses marker plus metadata version as a fast path', () => {
  const compose = read('docker-compose.yaml');
  const dbStart = compose.indexOf('\n  db:');
  const dbEnd = compose.indexOf('\n  backup:', dbStart);
  const db = compose.slice(dbStart, dbEnd);
  assert.match(db, /entrypoint: \["\/bin\/sh", "\/jh-erp-db\/db-entrypoint\.sh"\]/);
  assert.match(db, /ERP_ROLE_SCHEMA_VERSION: "8"/);
  assert.match(db, /pg_isready[\s\S]*SELECT schema_version FROM jh_erp_meta\.role_schema_metadata/);
  assert.match(db, /ERP_ROLE_SCHEMA_VERSION/);
  assert.doesNotMatch(compose, /db-roles:|docker-entrypoint-initdb\.d/);
  assert.deepEqual(readdirSync(join(root, 'database')).sort(), ['apply-application-roles.sh', 'db-entrypoint.sh', 'roles']);
  assert.equal(existsSync(join(root, 'database/init')), false, 'legacy initdb.d role scripts are removed');

  const entrypoint = read('database/db-entrypoint.sh');
  assert.equal(spawnSync('sh', ['-n', join(root, 'database/db-entrypoint.sh')]).status, 0);
  assert.match(entrypoint, /docker-entrypoint\.sh "\$@" &/);
  assert.match(entrypoint, /pg_isready -h 127\.0\.0\.1[\s\S]*-d "\$POSTGRES_DB"/);
  assert.match(entrypoint, /to_regclass\(.jh_erp_meta\.role_schema_metadata.\)/);
  assert.match(entrypoint, /\[ "\$MARKER_CONTENT" = "\$EXPECTED_MARKER" \] && \[ "\$ACTUAL_ROLE_SCHEMA_VERSION" = "\$ERP_ROLE_SCHEMA_VERSION" \]/);
  assert.ok(entrypoint.indexOf('if ! JH_ERP_ROLES_SQL=') < entrypoint.indexOf('printf \'%s\' "$EXPECTED_MARKER"'), 'marker is written only after grants succeed');
  assert.match(entrypoint, /if ! JH_ERP_ROLES_SQL=[\s\S]*apply-application-roles\.sh; then[\s\S]*不写入成功 marker/);

  const apply = read('database/apply-application-roles.sh');
  assert.equal(spawnSync('sh', ['-n', join(root, 'database/apply-application-roles.sh')]).status, 0);
  assert.match(apply, /--single-transaction[\s\S]*-v ON_ERROR_STOP=1[\s\S]*-f "\$ROLES_SQL"/);
  const sql = read('database/roles/application-roles.sql');
  assert.doesNotMatch(sql, /jh_erp_role_schema_metadata/);
  assert.match(sql, /ERP_ROLE_SCHEMA_VERSION/);
  assert.match(sql, /INSERT INTO jh_erp_meta\.role_schema_metadata/);
});

test('N2: app startup uses code-internal expected role schema version and health reports mismatch as 503', () => {
  const expected = JSON.parse(read('src/lib/role-schema-version.json'));
  assert.equal(expected.expectedVersion, 8);
  const check = read('scripts/check-role-schema.mjs');
  assert.match(check, /role-schema-version\.json/);
  assert.match(check, /expectedVersion/);
  assert.match(check, /FROM jh_erp_meta\.role_schema_metadata/);
  assert.match(check, /actualVersion !== expectedVersion/);
  const entry = read('docker-entrypoint.sh');
  assert.ok(entry.indexOf('node ./scripts/check-role-schema.mjs') < entry.indexOf('prisma/build/index.js db push'));
  const health = read('src/app/api/health/route.ts');
  assert.match(health, /database_role_schema_mismatch/);
  assert.match(health, /\{ status: 503 \}/);
});

test('N2: database health dependency is startup-only, so DB health loss does not stop or restart a running app', () => {
  const compose = read('docker-compose.yaml');
  const app = compose.slice(compose.indexOf('\n  app:'), compose.indexOf('\n  provisioner:'));
  assert.match(app, /restart: unless-stopped/);
  assert.match(app, /depends_on:[\s\S]*db:[\s\S]*condition: service_healthy/);
  assert.doesNotMatch(app, /depends_on:[\s\S]*restart:/, 'no dependency restart propagation is configured');
  assert.match(app, /fetch\('http:\/\/127\.0\.0\.1:3000\/api\/health'\)/);
});

// ---------------------------------------------------------------- N7: restore grants-only recovery
 test('N7: grants-only targets PGDATABASE and is structurally isolated from backup reads and restore execution', () => {
  const script = read('backup/restore.sh');
  const branchStart = script.indexOf('if [ "${RESTORE_GRANTS_ONLY:-0}" = "1" ]; then');
  const branchEnd = script.indexOf('\nif [ $# -lt 1 ]', branchStart);
  assert.ok(branchStart >= 0 && branchEnd > branchStart);
  const branch = script.slice(branchStart, branchEnd);
  assert.match(branch, /: "\$\{PGDATABASE:\?/);
  assert.match(branch, /POSTGRES_DB="\$PGDATABASE"/);
  assert.match(branch, /sh "\$ROLE_SCRIPT"/);
  assert.match(branch, /仅为目标数据库 \$\{PGDATABASE\}/);
  assert.doesNotMatch(branch, /ENC_FILE|verify\s+|openssl enc|gzip -dc|psql .*single-transaction|DB_RESTORED/);
  assert.ok(branchEnd < script.indexOf('ENC_FILE="$1"'), 'normal restore flow begins only after grants-only exits');
  assert.match(script, /不会读取备份或执行 restore/);
  const roleScript = read('database/apply-application-roles.sh');
  assert.match(roleScript, /-d "\$POSTGRES_DB"/);
  assert.match(roleScript, /--single-transaction/);
});

test('N7: compose backup service mounts the shared role migration files and configures schema version', () => {
  const compose = read('docker-compose.yaml');
  const backup = compose.slice(compose.indexOf('\n  backup:'), compose.indexOf('\nnetworks:'));
  for (const name of ['ERP_RUNTIME_USER', 'ERP_RUNTIME_PASSWORD', 'ERP_MIGRATOR_USER', 'ERP_MIGRATOR_PASSWORD', 'ERP_ROLE_SCHEMA_VERSION']) {
    assert.match(backup, new RegExp(`${name}:`), name);
  }
  assert.match(backup, /- \.\/database:\/jh-erp-db:ro/);
});

// ---------------------------------------------------------------- N9 / N10
test('N9: a single npm lockfile — no stale pnpm lock, and package-lock covers every declared dependency', () => {
  assert.equal(existsSync(join(root, 'pnpm-lock.yaml')), false);
  assert.equal(existsSync(join(root, 'pnpm-workspace.yaml')), false);
  const pkg = JSON.parse(read('package.json'));
  const lock = JSON.parse(read('package-lock.json'));
  const rootEntry = lock.packages[''];
  for (const field of ['dependencies', 'devDependencies']) {
    assert.deepEqual(rootEntry[field], pkg[field], `package-lock root ${field} matches package.json`);
    for (const name of Object.keys(pkg[field])) {
      assert.ok(lock.packages[`node_modules/${name}`], `${name} is locked`);
    }
  }
  assert.equal(lock.packages['node_modules/parse5'].version, '8.1.1');
});

test('N10: prisma/seed.ts ships with the package, refuses by default and never touches the database without MANUAL_SEED=1', () => {
  const seed = read('prisma/seed.ts');
  assert.match(read('package.json'), /"db:seed": "tsx prisma\/seed\.ts"/);
  assert.ok(seed.indexOf("process.env.MANUAL_SEED !== '1'") < seed.indexOf("import('../src/lib/prisma')"));
  const tsx = join(root, 'node_modules/tsx/dist/cli.mjs');
  if (!existsSync(tsx)) return;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', TMPDIR: process.env.TMPDIR || '/tmp', DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' };
  const refused = spawnSync(process.execPath, [tsx, 'prisma/seed.ts'], { cwd: root, encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /默认拒绝执行/);
  const weak = spawnSync(process.execPath, [tsx, 'prisma/seed.ts'], { cwd: root, encoding: 'utf8', env: { ...env, MANUAL_SEED: '1', SEED_ADMIN_PASSWORD: 'short' }, timeout: 60_000 });
  assert.equal(weak.status, 1);
  assert.match(weak.stderr, /至少 12 位/);
});
