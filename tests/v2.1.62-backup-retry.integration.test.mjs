import assert from 'node:assert/strict';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const backupScript = path.join(repoRoot, 'backup/backup.sh');
const backupNames = /^jh_erp_\d{8}_\d{6}\.(?:sql\.gz\.enc|uploads\.tar\.gz\.enc)$/;

function makeFixture() {
  const dir = mkdtempSync(path.join(os.tmpdir(), 'jh-erp-v2162-backup-'));
  const bin = path.join(dir, 'bin');
  const backups = path.join(dir, 'backups');
  const uploads = path.join(dir, 'uploads');
  const tenant = path.join(uploads, 'tenant-a');
  const sidecar = path.join(tenant, '.upload-auth');
  const home = path.join(dir, 'home');
  const config = path.join(dir, 'rclone.conf');
  const dumpLog = path.join(dir, 'pg-dump.log');
  const rcloneLog = path.join(dir, 'rclone-copy.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(tenant, { recursive: true });
  mkdirSync(sidecar);
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(tenant, 'invoice.pdf'), 'synthetic attachment\n');
  writeFileSync(path.join(sidecar, 'upload-token.json'), '{"synthetic":true}\n', { mode: 0o600 });
  // Same filesystem user as this test, but the backup process still cannot traverse this directory.
  chmodSync(sidecar, 0o000);
  writeFileSync(config, '[remote]\ntype = local\nurl = file:///synthetic\n');
  writeFileSync(path.join(bin, 'pg_dump'), '#!/bin/sh\nprintf "dump\\n" >> "$PG_DUMP_LOG"\nprintf "synthetic database dump\\n"\n');
  writeFileSync(path.join(bin, 'psql'), '#!/bin/sh\ncase "$*" in\n  *to_regclass*) printf "f\\n" ;;\n  *backup_disk_low_used_percent*) printf "85\\n" ;;\n  *) exit 2 ;;\nesac\n');
  writeFileSync(path.join(bin, 'rclone'), '#!/bin/sh\ncase "$3" in\n  copy) printf "%s\\n" "$(basename "$4")" >> "$RCLONE_COPY_LOG"; [ "${RCLONE_TEST_FAIL:-0}" = 1 ] && exit 23; exit 0 ;;\n  lsf|deletefile) exit 0 ;;\n  *) exit 2 ;;\nesac\n');
  for (const name of ['pg_dump', 'psql', 'rclone']) chmodSync(path.join(bin, name), 0o755);
  const due = String(Math.floor(Date.now() / 1000) - 5);
  const envBase = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    BACKUP_DIR: backups,
    UPLOADS_DIR: uploads,
    BACKUP_RETENTION_DAYS: '30',
    BACKUP_CRON: '0 3 * * *',
    BACKUP_ENCRYPTION_KEY: 'local-v2.1.62-integration-test-key',
    BACKUP_MONITOR_STATE: path.join(backups, '.jh-erp-backup-monitor'),
    RCLONE_REMOTE: 'remote:backup-test',
    JH_RCLONE_CONFIG: config,
    JH_BACKUP_PERIOD_DUE: due,
    JH_BACKUP_REUSE_SINCE: due,
    PG_DUMP_LOG: dumpLog,
    RCLONE_COPY_LOG: rcloneLog,
  };
  const run = (remoteFails) => spawnSync('bash', [backupScript], {
    cwd: repoRoot,
    env: { ...envBase, RCLONE_TEST_FAIL: remoteFails ? '1' : '0' },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const artifacts = () => readdirSync(backups).filter((name) => backupNames.test(name)).sort();
  const dumpCount = () => existsSync(dumpLog) ? readFileSync(dumpLog, 'utf8').trim().split('\n').length : 0;
  return {
    dir, sidecar, backups, uploads, config, envBase, run, artifacts, dumpCount,
    copyNames: () => existsSync(rcloneLog) ? readFileSync(rcloneLog, 'utf8').trim().split('\n').filter(Boolean) : [],
  };
}

function closeFixture(fixture) {
  chmodSync(fixture.sidecar, 0o700);
  rmSync(fixture.dir, { recursive: true, force: true });
}

function assertRunSucceededOrFailed(result, expectedSuccess, context) {
  assert.equal(result.error, undefined, `${context}: process starts (${result.error?.message ?? ''})`);
  assert.equal(result.status === 0, expectedSuccess, `${context}: exit ${result.status}\n${result.stdout}\n${result.stderr}`);
}

test('不可读 .upload-auth 不影响附件计数/归档；远端故障两轮复用同一完整集合，恢复后同步原集合', () => {
  const fixture = makeFixture();
  try {
    const first = fixture.run(true);
    assertRunSucceededOrFailed(first, false, 'first remote attempt');
    assert.match(first.stdout, /附件备份：.*（1 个文件，/, 'sidecar is not counted');
    const initialArtifacts = fixture.artifacts();
    assert.equal(initialArtifacts.length, 2, 'one database file and one attachment archive are published locally');
    assert.equal(fixture.dumpCount(), 1);

    const encryptedUploads = path.join(fixture.backups, initialArtifacts.find((name) => name.endsWith('.uploads.tar.gz.enc')));
    const decryptedTar = path.join(fixture.dir, 'decrypted-uploads.tar.gz');
    const decrypt = spawnSync('openssl', [
      'enc', '-d', '-aes-256-cbc', '-pbkdf2', '-iter', '100000', '-salt',
      '-pass', 'env:BACKUP_ENCRYPTION_KEY', '-in', encryptedUploads, '-out', decryptedTar,
    ], { env: fixture.envBase, encoding: 'utf8', timeout: 30_000 });
    assert.equal(decrypt.status, 0, `attachment archive decrypts: ${decrypt.stderr}`);
    const listing = spawnSync('tar', ['-tzf', decryptedTar], { encoding: 'utf8' });
    assert.equal(listing.status, 0, `attachment archive opens: ${listing.stderr}`);
    assert.match(listing.stdout, /invoice\.pdf/);
    assert.doesNotMatch(listing.stdout, /\.upload-auth/);

    const second = fixture.run(true);
    assertRunSucceededOrFailed(second, false, 'second remote attempt');
    assert.match(second.stdout, /补跑：沿用本期已生成的本地备份/);
    assert.deepEqual(fixture.artifacts(), initialArtifacts, 'second remote failure creates no additional local backup files');
    assert.equal(fixture.dumpCount(), 1, 'second attempt skips database export');
    assert.deepEqual(fixture.copyNames(), [initialArtifacts[0].endsWith('.sql.gz.enc') ? initialArtifacts[0] : initialArtifacts[1], initialArtifacts.find((name) => name.endsWith('.sql.gz.enc'))]);

    const recovered = fixture.run(false);
    assertRunSucceededOrFailed(recovered, true, 'remote recovery');
    assert.match(recovered.stdout, /补跑：沿用本期已生成的本地备份/);
    assert.deepEqual(fixture.artifacts(), initialArtifacts, 'recovery reuses the same local set');
    assert.equal(fixture.dumpCount(), 1, 'recovery skips database export');
    const dbName = initialArtifacts.find((name) => name.endsWith('.sql.gz.enc'));
    const archiveName = initialArtifacts.find((name) => name.endsWith('.uploads.tar.gz.enc'));
    assert.deepEqual(fixture.copyNames().slice(-4), [dbName, `${dbName}.mac`, archiveName, `${archiveName}.mac`]);
  } finally {
    closeFixture(fixture);
  }
});

test('附件密文或 MAC 缺失时不复用残缺备份集', async () => {
  const fixture = makeFixture();
  try {
    const first = fixture.run(true);
    assertRunSucceededOrFailed(first, false, 'initial remote failure');
    const archive = fixture.artifacts().find((name) => name.endsWith('.uploads.tar.gz.enc'));
    rmSync(path.join(fixture.backups, `${archive}.mac`));
    await new Promise((resolve) => setTimeout(resolve, 1_100));
    const second = fixture.run(true);
    assertRunSucceededOrFailed(second, false, 'retry with incomplete local set');
    assert.doesNotMatch(second.stdout, /补跑：沿用本期已生成的本地备份/);
    assert.equal(fixture.dumpCount(), 2, 'an incomplete candidate causes a fresh backup rather than reuse');
  } finally {
    closeFixture(fixture);
  }
});
