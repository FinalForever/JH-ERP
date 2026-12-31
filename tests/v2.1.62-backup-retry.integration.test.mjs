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
import { createHash } from 'node:crypto';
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
  const xlsxMetadata = path.join(tenant, 'catalog.xlsx.meta.json');
  const home = path.join(dir, 'home');
  const config = path.join(dir, 'rclone.conf');
  const dumpLog = path.join(dir, 'pg-dump.log');
  const rcloneLog = path.join(dir, 'rclone-copy.log');
  const alertLog = path.join(dir, 'alerts.log');
  mkdirSync(bin, { recursive: true });
  mkdirSync(backups, { recursive: true });
  mkdirSync(tenant, { recursive: true });
  mkdirSync(sidecar);
  mkdirSync(home, { recursive: true });
  writeFileSync(path.join(tenant, 'invoice.pdf'), 'synthetic attachment\n');
  writeFileSync(path.join(sidecar, 'upload-token.json'), '{"synthetic":true}\n', { mode: 0o600 });
  writeFileSync(path.join(tenant, 'catalog.xlsx'), 'synthetic workbook\n');
  writeFileSync(xlsxMetadata, '{"schema":"synthetic"}\n', { mode: 0o600 });
  // Same filesystem user as this test, but the backup process still cannot traverse this directory.
  chmodSync(sidecar, 0o000);
  chmodSync(xlsxMetadata, 0o000);
  writeFileSync(config, '[remote]\ntype = local\nurl = file:///synthetic\n');
  writeFileSync(path.join(bin, 'pg_dump'), '#!/bin/sh\nprintf "dump\\n" >> "$PG_DUMP_LOG"\nprintf "synthetic database dump\\n"\n');
  writeFileSync(path.join(bin, 'psql'), '#!/bin/sh\ncase "$*" in\n  *to_regclass*) printf "f\\n" ;;\n  *backup_disk_low_used_percent*) printf "85\\n" ;;\n  *) exit 2 ;;\nesac\n');
  writeFileSync(path.join(bin, 'df'), '#!/bin/sh\nprintf "Filesystem 1024-blocks Used Available Capacity Mounted on\\nsynthetic 1000 100 900 10%% /synthetic\\n"\n');
  writeFileSync(path.join(bin, 'rclone'), '#!/bin/sh\ncase "$3" in\n  copy) printf "%s\\n" "$(basename "$4")" >> "$RCLONE_COPY_LOG"; [ "${RCLONE_TEST_FAIL:-0}" = 1 ] && exit 23; exit 0 ;;\n  lsf|deletefile) exit 0 ;;\n  *) exit 2 ;;\nesac\n');
  writeFileSync(path.join(bin, 'curl'), '#!/bin/sh\nprintf "alert\\n" >> "$BACKUP_ALERT_LOG"\nexit "${BACKUP_ALERT_FAIL:-0}"\n');
  for (const name of ['pg_dump', 'psql', 'df', 'rclone', 'curl']) chmodSync(path.join(bin, name), 0o755);
  const due = String(Math.floor(Date.now() / 1000) - 5);
  const cron = '0 3 * * *';
  const cronFingerprint = createHash('sha256').update(cron).digest('hex');
  const monitorState = path.join(backups, '.jh-erp-backup-monitor');
  writeFileSync(monitorState, `${due}\n0\n0\n0\n0\n${cronFingerprint}\n0\n`, { mode: 0o600 });
  const envBase = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    HOME: home,
    BACKUP_DIR: backups,
    UPLOADS_DIR: uploads,
    BACKUP_RETENTION_DAYS: '30',
    BACKUP_CRON: cron,
    BACKUP_ENCRYPTION_KEY: 'local-v2.1.62-integration-test-key',
    BACKUP_ALERT_SECRET: 'synthetic-test-alert-secret-0123456789',
    BACKUP_ALERT_LOG: alertLog,
    BACKUP_MONITOR_STATE: monitorState,
    RCLONE_REMOTE: 'remote:backup-test',
    JH_RCLONE_CONFIG: config,
    JH_BACKUP_PERIOD_DUE: due,
    JH_BACKUP_REUSE_SINCE: due,
    PG_DUMP_LOG: dumpLog,
    RCLONE_COPY_LOG: rcloneLog,
  };
  const run = (remoteFails, periodDue = due) => spawnSync('bash', [backupScript], {
    cwd: repoRoot,
    env: {
      ...envBase,
      JH_BACKUP_PERIOD_DUE: periodDue,
      JH_BACKUP_REUSE_SINCE: periodDue,
      RCLONE_TEST_FAIL: remoteFails ? '1' : '0',
    },
    encoding: 'utf8',
    timeout: 60_000,
  });
  const artifacts = () => readdirSync(backups).filter((name) => backupNames.test(name)).sort();
  const dumpCount = () => existsSync(dumpLog) ? readFileSync(dumpLog, 'utf8').trim().split('\n').length : 0;
  return {
    dir, sidecar, xlsxMetadata, backups, uploads, config, envBase, run, artifacts, dumpCount,
    copyNames: () => existsSync(rcloneLog) ? readFileSync(rcloneLog, 'utf8').trim().split('\n').filter(Boolean) : [],
    alertCount: () => existsSync(alertLog) ? readFileSync(alertLog, 'utf8').trim().split('\n').filter(Boolean).length : 0,
  };
}

function closeFixture(fixture) {
  chmodSync(fixture.sidecar, 0o700);
  chmodSync(fixture.xlsxMetadata, 0o600);
  rmSync(fixture.dir, { recursive: true, force: true });
}

function assertRunSucceededOrFailed(result, expectedSuccess, context) {
  assert.equal(result.error, undefined, `${context}: process starts (${result.error?.message ?? ''})`);
  assert.equal(result.status === 0, expectedSuccess, `${context}: exit ${result.status}\n${result.stdout}\n${result.stderr}`);
}

test('不可读附件 sidecar 不影响计数/归档；远端失败去重，恢复后新故障周期可再次通知', () => {
  const fixture = makeFixture();
  try {
    const first = fixture.run(true);
    assertRunSucceededOrFailed(first, false, 'first remote attempt');
    assert.match(first.stdout, /附件备份：.*（2 个文件，/, 'authorization and Excel metadata sidecars are not counted');
    assert.equal(fixture.alertCount(), 1, 'first remote failure sends one alert');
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
    const listing = spawnSync('tar', ['-tzf', path.basename(decryptedTar)], { cwd: path.dirname(decryptedTar), encoding: 'utf8' });
    assert.equal(listing.status, 0, `attachment archive opens: ${listing.stderr}`);
    assert.match(listing.stdout, /invoice\.pdf/);
    assert.match(listing.stdout, /catalog\.xlsx/);
    assert.doesNotMatch(listing.stdout, /\.upload-auth/);
    assert.doesNotMatch(listing.stdout, /catalog\.xlsx\.meta\.json/);

    const second = fixture.run(true);
    assertRunSucceededOrFailed(second, false, 'second remote attempt');
    assert.match(second.stdout, /补跑：沿用本期已生成的本地备份/);
    assert.match(second.stderr, /跳过重复通知/);
    assert.equal(fixture.alertCount(), 1, 'same due period suppresses repeat alert');
    assert.deepEqual(fixture.artifacts(), initialArtifacts, 'second remote failure creates no additional local backup files');
    assert.equal(fixture.dumpCount(), 1, 'second attempt skips database export');
    assert.deepEqual(fixture.copyNames(), [initialArtifacts[0].endsWith('.sql.gz.enc') ? initialArtifacts[0] : initialArtifacts[1], initialArtifacts.find((name) => name.endsWith('.sql.gz.enc'))]);

    const recovered = fixture.run(false);
    assertRunSucceededOrFailed(recovered, true, 'remote recovery');
    assert.match(recovered.stdout, /补跑：沿用本期已生成的本地备份/);
    assert.equal(fixture.alertCount(), 1, 'successful sync does not send a failure alert');
    assert.deepEqual(fixture.artifacts(), initialArtifacts, 'recovery reuses the same local set');
    assert.equal(fixture.dumpCount(), 1, 'recovery skips database export');
    const dbName = initialArtifacts.find((name) => name.endsWith('.sql.gz.enc'));
    const archiveName = initialArtifacts.find((name) => name.endsWith('.uploads.tar.gz.enc'));
    assert.deepEqual(fixture.copyNames().slice(-4), [dbName, `${dbName}.mac`, archiveName, `${archiveName}.mac`]);

    const currentState = readFileSync(path.join(fixture.backups, '.jh-erp-backup-monitor'), 'utf8').trim().split('\n');
    assert.equal(currentState[6], '0', 'success clears the prior failure-notification cycle');
    spawnSync('sleep', ['1']);
    const nextDue = String(Math.floor(Date.now() / 1000) - 5);
    writeFileSync(path.join(fixture.backups, '.jh-erp-backup-monitor'), `${nextDue}\n${currentState[1]}\n0\n0\n0\n${currentState[5]}\n0\n`, { mode: 0o600 });
    const nextFailure = fixture.run(true, nextDue);
    assertRunSucceededOrFailed(nextFailure, false, 'remote failure in a new due period');
    assert.equal(fixture.alertCount(), 2, 'a later due period sends a fresh failure alert');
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
