import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import test from 'node:test';

const script = readFileSync(new URL('../backup/backup.sh', import.meta.url), 'utf8');

test('备份脚本语法有效且启用严格错误处理', () => {
  const result = spawnSync('bash', ['-n', new URL('../backup/backup.sh', import.meta.url).pathname], { encoding: 'utf8' });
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

test('远端 copy/delete 任一失败不会走到成功状态，未配置远端会明确标注本地模式', () => {
  const copy = script.indexOf('rclone --config "$RCLONE_CONFIG" copy');
  const deletion = script.indexOf('rclone --config "$RCLONE_CONFIG" delete');
  const localMode = script.indexOf('本地备份成功，远端异地备份未配置');
  const success = script.indexOf('[Backup][OK]');
  assert.ok(copy > 0 && deletion > copy && success > deletion);
  assert.ok(localMode > 0 && localMode < success);
  assert.match(script, /远端同步与远端过期文件清理均已完成/);
});

test('失败诊断不展开 shell 命令、环境值或备份密钥', () => {
  assert.match(script, /备份任务失败（退出码 \$\{rc\}）/);
  assert.doesNotMatch(script, /echo .*BACKUP_ENCRYPTION_KEY=|echo .*PGPASSWORD=|set -x/);
});

test('备份失败告警使用 HMAC-SHA256、短时 nonce 与仅固定内网目标，不输出密钥', () => {
  assert.match(script, /openssl dgst -sha256 -hmac "\$secret" -binary/);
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
  assert.match(script, /check_backup_disk_space\nMAC_KEY=/);
  assert.match(script, /return 0\b/);
});
