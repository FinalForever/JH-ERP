import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { createHash, createHmac } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const scriptPath = fileURLToPath(new URL('../backup/backup.sh', import.meta.url));
const restoreScriptPath = fileURLToPath(new URL('../backup/restore.sh', import.meta.url));
const script = readFileSync(scriptPath, 'utf8');
const restoreScript = readFileSync(restoreScriptPath, 'utf8');

test('备份脚本语法有效且启用严格错误处理', () => {
  const result = spawnSync('bash', ['-n', scriptPath], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
  assert.match(script, /^set -Eeuo pipefail/m);
  assert.match(script, /trap on_error ERR/);
});

test('远端配置已要求但配置丢失、空文件或仅占位内容时明确失败', () => {
  assert.match(script, /if \[ -n "\$\{RCLONE_REMOTE:-\}" \]/);
  assert.match(script, /! -s "\$RCLONE_CONFIG"/);
  assert.match(script, /rclone\.conf 缺失、为空或仍为示例占位配置/);
  assert.match(script, /report_failure 1/);
  assert.match(script, /BACKUP_FAILURE_EVENT=backup_sync_failed/);
});

test('归档登记表检查查询失败时拒绝备份、清理临时文件并只发送一次阶段告警', () => {
  const root = mkdtempSync(join(tmpdir(), 'jh-erp-backup-query-failure-'));
  try {
    const bin = join(root, 'bin');
    const backups = join(root, 'backups');
    const alertFile = join(root, 'alerts.jsonl');
    mkdirSync(bin);
    mkdirSync(backups);
    const writeStub = (name, body) => {
      const file = join(bin, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
    };
    writeStub('pg_dump', 'printf \'%s\\n\' \'synthetic pg_dump output\'');
    writeStub('psql', 'case "$*" in *"backup_disk_low_used_percent"*) printf "85\\n"; exit 0 ;; *) printf \'synthetic connection error\\n\' >&2; exit 2 ;; esac');
    writeStub('df', 'printf "Filesystem 1024-blocks Used Available Capacity Mounted on\\nsynthetic 100000 1000 99000 1%% %s\\n" "$BACKUP_DIR"');
    writeStub('curl', 'for arg do body="$arg"; done\nprintf \'%s\\n\' "$body" >> "$BACKUP_TEST_ALERT_FILE"');

    const result = spawnSync('bash', [scriptPath], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        BACKUP_ENCRYPTION_KEY: 'synthetic-test-encryption-key',
        BACKUP_ALERT_SECRET: 'synthetic-test-alert-secret-1234567890',
        BACKUP_TEST_ALERT_FILE: alertFile,
        BACKUP_DIR: backups,
        BACKUP_RETENTION_DAYS: '30',
        BACKUP_CRON: '0 3 * * *',
        RCLONE_REMOTE: '',
        UPLOADS_DIR: join(root, 'missing-uploads'),
        PGHOST: 'synthetic-db',
        PGUSER: 'synthetic-user',
        PGPASSWORD: 'synthetic-password',
        PGDATABASE: 'synthetic-db',
      },
    });

    const output = `${result.stdout}\n${result.stderr}`;
    assert.equal(result.status, 1, output);
    assert.match(output, /无法检查 jh_erp_prov\.archived_schemas/);
    assert.match(output, /数据库导出与加密阶段失败/);
    assert.doesNotMatch(output, /\[Backup\]\[OK\]/);
    assert.equal(existsSync(alertFile), true, '失败应发送平台告警');
    const alerts = readFileSync(alertFile, 'utf8').trim().split('\n');
    assert.equal(alerts.length, 1, '管道中的失败只发送一次告警');
    assert.match(alerts[0], /数据库导出与加密阶段失败/);
    assert.deepEqual(readdirSync(backups).filter((f) => f !== '.jh-erp-backup.lock'), [], '失败后清理临时备份文件');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('远端 copy/delete 任一失败不会走到成功状态，未配置远端会明确标注本地模式', () => {
  const copy = script.indexOf('rclone --config "$RCLONE_CONFIG" copy');
  const deletion = script.indexOf('cleanup_remote_backups "$RCLONE_CONFIG"');
  const localMode = script.indexOf('本地备份成功，远端异地备份未配置');
  const success = script.indexOf('[Backup][OK]');
  assert.ok(copy > 0 && deletion > copy && success > deletion);
  assert.ok(localMode > 0 && localMode < success);
  assert.match(script, /远端同步与远端过期文件清理均已完成/);
  const cleanup = readFileSync(new URL('../backup/remote-cleanup.sh', import.meta.url), 'utf8');
  assert.match(cleanup, /--files-only --max-depth 1 --min-age/);
  assert.match(cleanup, /deletefile/);
  assert.match(cleanup, /jh_erp_\[0-9\]\{8\}_\[0-9\]\{6\}/);
  assert.doesNotMatch(cleanup, /rclone .* delete "\$remote"/);
});

test('失败诊断不展开 shell 命令、环境值或备份密钥', () => {
  assert.match(script, /备份任务在\$\{BACKUP_STAGE\}阶段失败（退出码 \$\{rc\}）/);
  assert.doesNotMatch(script, /echo .*BACKUP_ENCRYPTION_KEY=|echo .*PGPASSWORD=|set -x/);
});

test('备份失败告警使用 HMAC-SHA256、短时 nonce 与仅固定内网目标，不输出密钥', () => {
  assert.match(script, /python3 "\$HMAC_HELPER" alert/);
  assert.match(script, /BACKUP_ALERT_SECRET/);
  assert.doesNotMatch(script, /-hmac "\$secret"/, '密钥不再出现在 openssl argv');
  assert.match(script, /x-jh-backup-timestamp/);
  assert.match(script, /x-jh-backup-nonce/);
  assert.match(script, /x-jh-backup-signature/);
  assert.match(script, /http:\/\/app:3000\/api\/internal\/backup-alert/);
  assert.match(script, /curl --fail --silent --show-error/);
  assert.match(script, /未设置备份加密密钥[\s\S]*?report_failure 1/);
  assert.match(script, /平台通知未送达；请检查告警密钥、应用容器及通知渠道配置/);
  assert.doesNotMatch(script, /echo .*BACKUP_ALERT_SECRET|echo .*\$secret/);
});

test('低磁盘预警使用可配置 df 阈值并且告警失败不会中断备份', () => {
  assert.match(script, /BACKUP_DISK_LOW_USED_PERCENT:-85/);
  assert.match(script, /df -Pk "\$BACKUP_DIR"/);
  assert.match(script, /event":"disk_low/);
  assert.match(script, /send_backup_alert_body "\$body"/);
  assert.match(script, /if ! send_backup_alert_body "\$body"; then[\s\S]*?低磁盘告警未送达[\s\S]*?fi/);
  assert.ok(script.indexOf('check_backup_disk_space') < script.indexOf('seal() {'));
  assert.doesNotMatch(script, /MAC_KEY/, '派生 MAC 密钥不再放 shell 变量里传给 argv');
  assert.doesNotMatch(script, /hexkey:/);
  assert.match(script, /python3 "\$HMAC_HELPER" backup-mac/);
  assert.match(script, /return 0\b/);
});

test('恢复脚本语法有效且附件解包预检先于数据库恢复', () => {
  const syntax = spawnSync('bash', ['-n', restoreScriptPath], { encoding: 'utf8' });
  assert.equal(syntax.status, 0, syntax.stderr);
  assert.match(restoreScript, /^set -euo pipefail/m);
  const attachmentPreflight = restoreScript.indexOf('tar -C "$UPLOADS_STAGE"');
  const databaseRestore = restoreScript.indexOf('psql --no-psqlrc -X -v ON_ERROR_STOP=1 --single-transaction');
  assert.ok(attachmentPreflight > 0 && databaseRestore > attachmentPreflight);
  assert.match(restoreScript, /附件备份解密或解包失败；数据库尚未修改/);
  assert.match(restoreScript, /DB_RESTORED=1/);
});

test('无效附件归档在恢复数据库前失败，临时附件暂存被清理', () => {
  const root = mkdtempSync(join(tmpdir(), 'jh-erp-restore-test-'));
  try {
    const bin = join(root, 'bin');
    const backups = join(root, 'backups');
    const uploads = join(root, 'uploads');
    mkdirSync(bin);
    mkdirSync(backups);
    mkdirSync(uploads);
    const dbBackup = join(backups, 'test.sql.gz.enc');
    const uploadsBackup = join(backups, 'test.uploads.tar.gz.enc');
    const macFor = (content) => {
      const key = createHash('sha256').update('jh-erp-backup-mac-v1:synthetic-test-key').digest();
      return createHmac('sha256', key).update(content).digest('hex') + '\n';
    };
    writeFileSync(dbBackup, 'synthetic-db-ciphertext');
    writeFileSync(`${dbBackup}.mac`, macFor('synthetic-db-ciphertext'));
    writeFileSync(uploadsBackup, 'synthetic-uploads-ciphertext');
    writeFileSync(`${uploadsBackup}.mac`, macFor('synthetic-uploads-ciphertext'));

    const restoreMarker = join(root, 'database-restore-attempted');
    const tarMarker = join(root, 'tar-validation-called');
    const writeStub = (name, body) => {
      const file = join(bin, name);
      writeFileSync(file, `#!/bin/sh\n${body}\n`);
      chmodSync(file, 0o755);
    };
    writeStub('openssl', `if [ "\${1:-}" = "dgst" ]; then printf '%s\\n' 'SHA2-256(fake)= ${'0'.repeat(64)}'; exit 0; fi\nif [ "\${1:-}" = "enc" ]; then printf 'not a valid gzip stream'; exit 0; fi\nexit 2`);
    writeStub('tar', 'printf called > "$RESTORE_TEST_TAR_MARKER"\ncat >/dev/null\nexit 2');
    writeStub('psql', `for arg in "$@"; do\n  if [ "$arg" = "--single-transaction" ]; then printf called > "$RESTORE_TEST_DB_MARKER"; cat >/dev/null; exit 0; fi\ndone\nprintf '0\\n'`);

    const result = spawnSync('bash', [restoreScriptPath, dbBackup, uploads], {
      encoding: 'utf8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        BACKUP_ENCRYPTION_KEY: 'synthetic-test-key',
        PGDATABASE: 'synthetic_test_db',
        RESTORE_TEST_DB_MARKER: restoreMarker,
        RESTORE_TEST_TAR_MARKER: tarMarker,
      },
    });

    assert.notEqual(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(`${result.stdout}\n${result.stderr}`, /附件备份解密或解包失败；数据库尚未修改/);
    assert.equal(existsSync(tarMarker), true, '附件解包预检应已运行');
    assert.equal(existsSync(restoreMarker), false, '数据库恢复命令不得运行');
    assert.deepEqual(readdirSync(uploads), [], '失败后清理临时附件暂存');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
