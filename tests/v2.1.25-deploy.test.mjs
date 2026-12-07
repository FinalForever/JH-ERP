import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gzipSync } from 'node:zlib';
import test from 'node:test';

const root = new URL('..', import.meta.url).pathname;
const read = (p) => readFileSync(join(root, p), 'utf8');

// ---------------------------------------------------------------- N2
test('N2: database init no longer depends on host file modes and the role SQL runs once', () => {
  assert.deepEqual(readdirSync(join(root, 'database/init')).sort(), ['10-application-roles.sh'], 'initdb.d only contains the .sh');
  assert.ok(existsSync(join(root, 'database/roles/application-roles.sql')));
  const compose = read('docker-compose.yml');
  const db = compose.slice(compose.indexOf('\n  db:'), compose.indexOf('\n  db-roles:'));
  assert.match(db, /entrypoint: \["\/bin\/sh", "\/jh-erp-db\/db-entrypoint\.sh"\]/);
  assert.match(db, /command: \["postgres", "-c", "timezone=UTC"\]/);
  assert.match(db, /- \.\/database:\/jh-erp-db:ro/);
  assert.doesNotMatch(compose, /\/docker-entrypoint-initdb\.d:ro/, 'host directory is no longer bind-mounted as initdb.d');
  const roles = compose.slice(compose.indexOf('\n  db-roles:'), compose.indexOf('\n  backup:'));
  assert.match(roles, /entrypoint: \["\/bin\/sh", "\/jh-erp-db\/init\/10-application-roles\.sh"\]/);
  assert.match(roles, /JH_ERP_ROLES_SQL: \/jh-erp-db\/roles\/application-roles\.sql/);

  const wrapper = read('database/db-entrypoint.sh');
  assert.equal(spawnSync('sh', ['-n', join(root, 'database/db-entrypoint.sh')]).status, 0);
  assert.match(wrapper, /install -m 0755 "\$SRC_DIR\/init\/10-application-roles\.sh" \/docker-entrypoint-initdb\.d\/10-application-roles\.sh/);
  assert.match(wrapper, /install -m 0644 "\$SRC_DIR\/roles\/application-roles\.sql" \/usr\/local\/share\/jh-erp\/application-roles\.sql/);
  assert.match(wrapper, /rm -f \/docker-entrypoint-initdb\.d\/10-application-roles\.sql/);
  assert.match(wrapper, /exec docker-entrypoint\.sh "\$@"/);

  const script = read('database/init/10-application-roles.sh');
  assert.equal(spawnSync('sh', ['-n', join(root, 'database/init/10-application-roles.sh')]).status, 0);
  assert.match(script, /-f "\$ROLES_SQL"/);
  assert.doesNotMatch(script, /docker-entrypoint-initdb\.d\/10-application-roles\.sql/);
});

test('N2: role script locates the SQL next to itself when run from a mounted ./database directory', () => {
  const dir = mkdtempSync(join(tmpdir(), 'jh-roles-'));
  try {
    mkdirSync(join(dir, 'init'));
    mkdirSync(join(dir, 'roles'));
    mkdirSync(join(dir, 'bin'));
    writeFileSync(join(dir, 'init/10-application-roles.sh'), read('database/init/10-application-roles.sh'));
    writeFileSync(join(dir, 'roles/application-roles.sql'), '-- synthetic\n');
    const marker = join(dir, 'psql-args');
    writeFileSync(join(dir, 'bin/psql'), `#!/bin/sh\nprintf '%s\\n' "$@" > "${marker}"\n`);
    chmodSync(join(dir, 'bin/psql'), 0o755);
    const env = {
      PATH: `${join(dir, 'bin')}:${process.env.PATH}`,
      PGHOST: 'db',
      POSTGRES_USER: 'erp_user', POSTGRES_PASSWORD: 'b'.repeat(40), POSTGRES_DB: 'jh_erp',
      ERP_RUNTIME_USER: 'erp_runtime', ERP_RUNTIME_PASSWORD: 'r'.repeat(40),
      ERP_MIGRATOR_USER: 'erp_migrator', ERP_MIGRATOR_PASSWORD: 'm'.repeat(40),
    };
    const result = spawnSync('sh', [join(dir, 'init/10-application-roles.sh')], { encoding: 'utf8', env });
    assert.equal(result.status, 0, result.stderr);
    assert.match(readFileSync(marker, 'utf8'), /\n-f\n.*roles\/application-roles\.sql\n/);
    rmSync(join(dir, 'roles/application-roles.sql'));
    const missing = spawnSync('sh', [join(dir, 'init/10-application-roles.sh')], { encoding: 'utf8', env });
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /找不到可读的 application-roles\.sql/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------- N7
function runRestoreWithStubs({ roleScriptBody, extraEnv = {}, withRoleFiles = true }) {
  const dir = mkdtempSync(join(tmpdir(), 'jh-restore-roles-'));
  const bin = join(dir, 'bin');
  const backups = join(dir, 'backups');
  mkdirSync(bin);
  mkdirSync(backups);
  const dbBackup = join(backups, 'jh_erp_20261207_000000.sql.gz.enc');
  writeFileSync(join(dir, 'plain.sql.gz'), gzipSync(Buffer.from('SELECT 1;\n')));
  writeFileSync(dbBackup, 'synthetic');
  writeFileSync(`${dbBackup}.mac`, `${'0'.repeat(64)}\n`);
  const stub = (name, body) => {
    writeFileSync(join(bin, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(bin, name), 0o755);
  };
  stub('openssl', `if [ "\${1:-}" = "dgst" ]; then printf '%s\\n' 'HMAC-SHA2-256(x)= ${'0'.repeat(64)}'; exit 0; fi\nif [ "\${1:-}" = "enc" ]; then cat "${join(dir, 'plain.sql.gz')}"; exit 0; fi\nexit 2`);
  stub('psql', `for arg in "$@"; do if [ "$arg" = "--single-transaction" ]; then cat >/dev/null; exit 0; fi; done\nprintf '0\\n'`);
  const roleScript = join(dir, 'roles.sh');
  const roleSql = join(dir, 'roles.sql');
  const marker = join(dir, 'role-env');
  if (withRoleFiles) {
    writeFileSync(roleScript, `#!/bin/sh\nprintf 'db=%s user=%s legacy=%s sql=%s\\n' "$POSTGRES_DB" "$POSTGRES_USER" "$LEGACY_DATABASE_USER" "$JH_ERP_ROLES_SQL" > "${marker}"\n${roleScriptBody}\n`);
    writeFileSync(roleSql, '-- synthetic\n');
  }
  const result = spawnSync('bash', [join(root, 'backup/restore.sh'), dbBackup], {
    encoding: 'utf8',
    env: {
      PATH: `${bin}:${process.env.PATH}`,
      BACKUP_ENCRYPTION_KEY: 'synthetic-key',
      PGUSER: 'erp_user', PGPASSWORD: 'p'.repeat(40), PGDATABASE: 'jh_erp_restore', PGHOST: 'db',
      ERP_RUNTIME_USER: 'erp_runtime', ERP_MIGRATOR_USER: 'erp_migrator',
      JH_ERP_ROLE_SCRIPT: roleScript, JH_ERP_ROLES_SQL: roleSql,
      ...extraEnv,
    },
  });
  const roleEnv = existsSync(marker) ? readFileSync(marker, 'utf8') : '';
  rmSync(dir, { recursive: true, force: true });
  return { result, roleEnv };
}

test('N7: restore.sh re-applies runtime/migrator grants on the restored database automatically', () => {
  const { result, roleEnv } = runRestoreWithStubs({ roleScriptBody: 'exit 0' });
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  assert.match(roleEnv, /^db=jh_erp_restore user=erp_user legacy=erp_user sql=.*roles\.sql$/m);
  assert.match(result.stdout, /应用角色授权已完成/);
  assert.match(result.stdout, /全部完成/);
  const script = read('backup/restore.sh');
  assert.ok(script.indexOf('DB_RESTORED=1') < script.indexOf('apply_role_grants || ROLE_GRANTS_OK=0'));
});

test('N7: failing or impossible grants are reported with a non-zero exit and the exact next step', () => {
  const failed = runRestoreWithStubs({ roleScriptBody: 'exit 1' });
  assert.equal(failed.result.status, 3);
  assert.match(failed.result.stderr, /角色授权失败[\s\S]*db-roles/);
  const missingEnv = runRestoreWithStubs({ roleScriptBody: 'exit 0', extraEnv: { ERP_RUNTIME_USER: '' } });
  assert.equal(missingEnv.result.status, 3);
  assert.match(missingEnv.result.stderr, /无法自动配置应用角色授权/);
  const skipped = runRestoreWithStubs({ roleScriptBody: 'exit 1', extraEnv: { RESTORE_SKIP_ROLE_GRANTS: '1' } });
  assert.equal(skipped.result.status, 0);
  assert.equal(skipped.roleEnv, '');
  assert.match(skipped.result.stdout, /RESTORE_SKIP_ROLE_GRANTS=1/);
});

test('N7: compose backup service carries the role variables and the ./database mount', () => {
  const compose = read('docker-compose.yml');
  const backup = compose.slice(compose.indexOf('\n  backup:'), compose.indexOf('\nnetworks:'));
  for (const name of ['ERP_RUNTIME_USER', 'ERP_RUNTIME_PASSWORD', 'ERP_MIGRATOR_USER', 'ERP_MIGRATOR_PASSWORD', 'LEGACY_DATABASE_USER']) {
    assert.match(backup, new RegExp(`${name}: \\$\\{`), name);
  }
  assert.match(backup, /- \.\/database:\/jh-erp-db:ro/);
  const install = read('INSTALL.md');
  assert.match(install, /-v "\$\(pwd\)\/database:\/jh-erp-db:ro"/);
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
  assert.equal(lock.packages['node_modules/parse5'].version, '7.3.0');
});

test('N10: prisma/seed.ts ships with the package, refuses by default and never touches the database without MANUAL_SEED=1', () => {
  const seed = read('prisma/seed.ts');
  assert.match(read('package.json'), /"db:seed": "tsx prisma\/seed\.ts"/);
  assert.ok(seed.indexOf("process.env.MANUAL_SEED !== '1'") < seed.indexOf("import('../src/lib/prisma')"));
  const tsx = join(root, 'node_modules/tsx/dist/cli.mjs');
  if (!existsSync(tsx)) return;
  const env = { PATH: process.env.PATH, HOME: process.env.HOME || '/tmp', DATABASE_URL: 'postgresql://nobody@127.0.0.1:1/none' };
  const refused = spawnSync(process.execPath, [tsx, 'prisma/seed.ts'], { cwd: root, encoding: 'utf8', env, timeout: 60_000 });
  assert.equal(refused.status, 1);
  assert.match(refused.stderr, /默认拒绝执行/);
  const weak = spawnSync(process.execPath, [tsx, 'prisma/seed.ts'], { cwd: root, encoding: 'utf8', env: { ...env, MANUAL_SEED: '1', SEED_ADMIN_PASSWORD: 'short' }, timeout: 60_000 });
  assert.equal(weak.status, 1);
  assert.match(weak.stderr, /至少 12 位/);
});
