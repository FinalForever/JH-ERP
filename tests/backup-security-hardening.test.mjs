import assert from 'node:assert/strict';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const runBash = (script, env = {}) => spawnSync('bash', ['-c', script], {
  cwd: root,
  encoding: 'utf8',
  env: { ...process.env, ...env },
});

test('backup 策略环境变量严格校验，非法保留期、Cron 和远端目标均拒绝启动', () => {
  const cron = join(root, 'backup/cron-matcher.sh');
  const runtime = join(root, 'backup/runtime-settings.sh');
  const validate = `source '${cron}'; source '${runtime}'; validate_backup_strategy`;
  for (const env of [
    { BACKUP_RETENTION_DAYS: '0', BACKUP_CRON: '0 3 * * *', RCLONE_REMOTE: '' },
    { BACKUP_RETENTION_DAYS: '30', BACKUP_CRON: '0 0 31 2 *', RCLONE_REMOTE: '' },
    { BACKUP_RETENTION_DAYS: '30', BACKUP_CRON: '0 3 * * *', RCLONE_REMOTE: ':memory:' },
    { BACKUP_RETENTION_DAYS: '30', BACKUP_CRON: '0 3 * * *', RCLONE_REMOTE: 'backup:../outside' },
    { BACKUP_RETENTION_DAYS: '030x', BACKUP_CRON: '0 3 * * *', RCLONE_REMOTE: '' },
  ]) {
    const result = runBash(validate, env);
    assert.notEqual(result.status, 0, JSON.stringify(env));
  }
  const valid = runBash(validate, { BACKUP_RETENTION_DAYS: '030', BACKUP_CRON: '0 3 * * *', RCLONE_REMOTE: 'archive:jh-erp' });
  assert.equal(valid.status, 0, valid.stderr);
});

test('schema 迁移幂等删除三个旧策略列，并在 provisioner db push 之前执行', () => {
  const migration = readFileSync(join(root, 'scripts/migrate-backup-runtime-settings.mjs'), 'utf8');
  const entrypoint = readFileSync(join(root, 'docker-entrypoint.sh'), 'utf8');
  const schema = readFileSync(join(root, 'prisma/schema.prisma'), 'utf8');
  const route = readFileSync(join(root, 'src/app/api/superadmin/runtime-settings/route.ts'), 'utf8');
  const component = readFileSync(join(root, 'src/components/superadmin/PlatformBackupSettings.tsx'), 'utf8');
  assert.match(migration, /ALTER TABLE IF EXISTS public\.platform_settings/);
  for (const column of ['backup_retention_days', 'backup_cron', 'backup_remote']) {
    assert.match(migration, new RegExp(`DROP COLUMN IF EXISTS ${column}`));
    assert.doesNotMatch(schema, new RegExp(column));
  }
  assert.ok(entrypoint.indexOf('migrate-backup-runtime-settings.mjs') < entrypoint.indexOf('prisma/build/index.js db push'));
  assert.doesNotMatch(route, /backup_retention_days|backup_cron|backup_remote|retentionDays|backupCron|backupRemote/);
  assert.doesNotMatch(component, /retentionDays|backupCron|backupRemote/);
});

test('Compose 只把备份策略和可配置 UID/GID 注入 backup 容器，入口按数值映射容器账号', () => {
  const compose = readFileSync(join(root, 'docker-compose.yaml'), 'utf8');
  const backupStart = compose.indexOf('\n  backup:');
  const backupSection = compose.slice(backupStart);
  const appSection = compose.slice(0, compose.indexOf('\n  provisioner:'));
  const provisionerSection = compose.slice(compose.indexOf('\n  provisioner:'), backupStart);
  for (const variable of ['BACKUP_RETENTION_DAYS', 'BACKUP_CRON', 'RCLONE_REMOTE']) {
    assert.match(backupSection, new RegExp(`${variable}:`));
    assert.doesNotMatch(appSection, new RegExp(`${variable}:`));
    assert.doesNotMatch(provisionerSection, new RegExp(`${variable}:`));
  }
  for (const [variable, value] of [['BACKUP_UID', '1011'], ['BACKUP_GID', '1011']]) {
    assert.match(backupSection, new RegExp(`${variable}: \\$\\{${variable}:-${value}\\}`));
    assert.doesNotMatch(appSection, new RegExp(`${variable}:`));
    assert.doesNotMatch(provisionerSection, new RegExp(`${variable}:`));
  }
  assert.doesNotMatch(backupSection, /^\s+user:/m, 'Compose does not override backup image user');
  const dockerfile = readFileSync(join(root, 'backup/Dockerfile'), 'utf8');
  assert.match(dockerfile, /BACKUP_UID=1011/);
  assert.match(dockerfile, /BACKUP_GID=1011/);
  assert.match(dockerfile, /addgroup -S -g 1011 backup/);
  assert.match(dockerfile, /adduser -S -D -H -u 1011 -G backup/);
  assert.match(dockerfile, /ENTRYPOINT \["\/scripts\/entrypoint\.sh"\]/);
  const entrypoint = readFileSync(join(root, 'backup/entrypoint.sh'), 'utf8');
  assert.equal(spawnSync('bash', ['-n', join(root, 'backup/entrypoint.sh')], { encoding: 'utf8' }).status, 0);
  assert.match(entrypoint, /validate_id BACKUP_UID/);
  assert.match(entrypoint, /validate_id BACKUP_GID/);
  const privateSqlPrepare = entrypoint.indexOf('  prepare_private_role_sql');
  const userDrop = entrypoint.indexOf('exec su-exec "$BACKUP_USER:$BACKUP_USER" /bin/bash "$0" "$@"');
  assert.ok(privateSqlPrepare >= 0 && privateSqlPrepare < userDrop, 'root copies SQL files before dropping privileges');
  assert.match(entrypoint, /cp "\$source_file" "\$target_file"/);
  assert.match(entrypoint, /chown -R "\$BACKUP_UID:\$BACKUP_GID" "\$private_dir"/);
  assert.ok(entrypoint.includes('chmod 600 "$private_dir/apply-application-roles.sh" \\\n    "$private_dir/roles/application-roles.sql" "$private_dir/roles/prov-registry.sql"'));
  assert.match(entrypoint, /2147483647/);
  assert.match(entrypoint, /\/etc\/passwd/);
  assert.match(entrypoint, /\/etc\/group/);
  assert.match(entrypoint, /chown -R "\$BACKUP_UID:\$BACKUP_GID"/);
  const homeRootSetup = entrypoint.indexOf('chown -R 0:0 "$BACKUP_HOME"');
  const configCopy = entrypoint.indexOf('cp "$RCLONE_SRC" "$RCLONE_COPY"');
  const homeUserHandoff = entrypoint.lastIndexOf('chown -R "$BACKUP_UID:$BACKUP_GID" "$BACKUP_HOME"');
  assert.ok(homeRootSetup >= 0 && homeRootSetup < configCopy && configCopy < homeUserHandoff, 'rclone copy is prepared before HOME is handed to backup');
  assert.match(entrypoint, /export BACKUP_UID BACKUP_GID HOME="\$BACKUP_HOME"/);
  assert.match(entrypoint, /test -r "\$RCLONE_COPY"/);
  assert.match(entrypoint, /不可写；请在 NAS\/宿主机授予该身份写入权限/);
});

test('rclone 清理仅逐个删除目标目录顶层且命名严格匹配的超期备份', () => {
  const temp = mkdtempSync(join(tmpdir(), 'jh-erp-remote-cleanup-'));
  try {
    const bin = join(temp, 'bin');
    const listPath = join(temp, 'listing.txt');
    const callPath = join(temp, 'calls.txt');
    mkdirSync(bin);
    writeFileSync(listPath, [
      'jh_erp_20200101_030000.sql.gz.enc',
      'jh_erp_20200101_030000.sql.gz.enc.mac',
      'other-project.sql.gz.enc',
      'jh_erp_20200101_030000.uploads.tar.gz.enc',
      'nested/jh_erp_20200101_030000.sql.gz.enc',
      'jh_erp_20200101_030000.sql.gz.enc.extra',
    ].join('\n') + '\n');
    const stub = join(bin, 'rclone');
    writeFileSync(stub, `#!/bin/sh\nif [ "$3" = lsf ]; then cat "$RCLONE_TEST_LIST"; exit 0; fi\nif [ "$3" = deletefile ]; then printf '%s\\n' "$*" >> "$RCLONE_TEST_CALLS"; exit 0; fi\nexit 2\n`);
    chmodSync(stub, 0o755);
    const cleanupPath = join(root, 'backup/remote-cleanup.sh');
    const result = runBash(`source '${cleanupPath}'; cleanup_remote_backups 'config' 'archive:tenant/backup' 30`, {
      PATH: `${bin}:${process.env.PATH}`,
      RCLONE_TEST_LIST: listPath,
      RCLONE_TEST_CALLS: callPath,
    });
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.equal(readFileSync(callPath, 'utf8').trim().split('\n').length, 3);
    const calls = readFileSync(callPath, 'utf8');
    assert.match(calls, /archive:tenant\/backup\/jh_erp_20200101_030000\.sql\.gz\.enc/);
    assert.match(calls, /archive:tenant\/backup\/jh_erp_20200101_030000\.sql\.gz\.enc\.mac/);
    assert.match(calls, /archive:tenant\/backup\/jh_erp_20200101_030000\.uploads\.tar\.gz\.enc/);
    assert.doesNotMatch(calls, /other-project|nested|\.extra/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('漏备监测重启保留原到期时间，并持久化单次告警状态，不查询数据库策略', () => {
  const temp = mkdtempSync(join(tmpdir(), 'jh-erp-backup-monitor-'));
  try {
    const statePath = join(temp, '.jh-erp-backup-monitor');
    const cron = join(root, 'backup/cron-matcher.sh');
    const monitor = join(root, 'backup/backup-monitor.sh');
    const result = runBash(`
      set -e
      source '${cron}'
      source '${monitor}'
      BACKUP_CRON='0 3 * * *'
      BACKUP_DIR='${temp}'
      BACKUP_MONITOR_STATE='${statePath}'
      now=$(date +%s)
      initialize_backup_monitor
      first=$(cat "$BACKUP_MONITOR_STATE")
      initialize_backup_monitor
      second=$(cat "$BACKUP_MONITOR_STATE")
      [ "$first" = "$second" ]
      monitor_state_load
      due=$((now - 7201))
      monitor_set_due "$due"
      monitor_state_load
      monitor_is_overdue "$now"
      monitor_log_overdue_once "$now" >'${temp}/first-alert' 2>&1
      monitor_log_overdue_once "$now" >'${temp}/second-alert' 2>&1
      first_alert=$(cat '${temp}/first-alert')
      second_alert=$(cat '${temp}/second-alert')
      [[ "$first_alert" == *'[Backup][ALERT]'* ]]
      [[ "$first_alert" == *'计划备份到期后'* ]]
      [[ "$first_alert" == *'存储空间'* ]]
      [[ "$first_alert" == *'检查备份日志'* ]]
      [[ "$first_alert" != *'計劃'* && "$first_alert" != *'後'* && "$first_alert" != *'請'* ]]
      [ -z "$second_alert" ]
      monitor_state_load
      [ "$MONITOR_ALERTED_DUE" = "$due" ]
      printf '%s\\n' "state=$BACKUP_MONITOR_STATE" "due=$MONITOR_NEXT_DUE" "alerted=$MONITOR_ALERTED_DUE"
    `);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /alerted=\d+/);
    const source = readFileSync(join(root, 'backup/backup-monitor.sh'), 'utf8');
    assert.doesNotMatch(source, /psql|platform_settings|DATABASE_URL/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('旧五字段状态迁移到新格式，未来期限随 BACKUP_CRON 变化重算', () => {
  const temp = mkdtempSync(join(tmpdir(), 'jh-erp-backup-cron-change-'));
  try {
    const statePath = join(temp, '.jh-erp-backup-monitor');
    writeFileSync(statePath, `${Math.floor(Date.now() / 1000) + 86_400}\n0\n0\n0\n0\n`);
    const cron = join(root, 'backup/cron-matcher.sh');
    const monitor = join(root, 'backup/backup-monitor.sh');
    const result = runBash(`
      set -e
      source '${cron}'
      source '${monitor}'
      BACKUP_DIR='${temp}'
      BACKUP_MONITOR_STATE='${statePath}'
      BACKUP_CRON='*/5 * * * *'
      now=$(date +%s)
      expected=$(cron_next_epoch "$BACKUP_CRON" "$now")
      initialize_backup_monitor
      monitor_state_load
      [ "$MONITOR_NEXT_DUE" = "$expected" ]
      [ "$MONITOR_CRON_FINGERPRINT" = "$(monitor_cron_fingerprint)" ]
      [ "$MONITOR_SYNC_ALERTED_DUE" = 0 ]
      [ "$(wc -l < "$BACKUP_MONITOR_STATE" | tr -d ' ')" = 7 ]
      printf 'due=%s expected=%s fields=%s\\n' "$MONITOR_NEXT_DUE" "$expected" "$(wc -l < "$BACKUP_MONITOR_STATE" | tr -d ' ')"
    `);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, /fields=7/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('更改 BACKUP_CRON 不清除已逾期补跑期限及其告警周期', () => {
  const temp = mkdtempSync(join(tmpdir(), 'jh-erp-backup-overdue-cron-'));
  try {
    const statePath = join(temp, '.jh-erp-backup-monitor');
    const due = Math.floor(Date.now() / 1000) - 7_201;
    const oldFingerprint = spawnSync('bash', ['-c', "printf %s '0 3 * * *' | sha256sum | awk '{print $1}'"], { encoding: 'utf8' }).stdout.trim();
    writeFileSync(statePath, `${due}\n10\n${due}\n20\n30\n${oldFingerprint}\n${due}\n`);
    const cron = join(root, 'backup/cron-matcher.sh');
    const monitor = join(root, 'backup/backup-monitor.sh');
    const result = runBash(`
      set -e
      source '${cron}'
      source '${monitor}'
      BACKUP_DIR='${temp}'
      BACKUP_MONITOR_STATE='${statePath}'
      BACKUP_CRON='*/10 * * * *'
      initialize_backup_monitor
      monitor_state_load
      [ "$MONITOR_NEXT_DUE" = '${due}' ]
      [ "$MONITOR_ALERTED_DUE" = '${due}' ]
      [ "$MONITOR_SYNC_ALERTED_DUE" = '${due}' ]
      [ "$MONITOR_CRON_FINGERPRINT" = "$(monitor_cron_fingerprint)" ]
      printf 'due=%s alerted=%s sync_alerted=%s\\n' "$MONITOR_NEXT_DUE" "$MONITOR_ALERTED_DUE" "$MONITOR_SYNC_ALERTED_DUE"
    `);
    assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
    assert.match(result.stdout, new RegExp(`due=${due} alerted=${due} sync_alerted=${due}`));
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});

test('backup 容器 docker stop/start 重启：无 DAC_OVERRIDE 时先 CHOWN 收回属主再清理/创建私有目录', () => {
  const entrypoint = readFileSync(join(root, 'backup/entrypoint.sh'), 'utf8');
  assert.equal(spawnSync('bash', ['-n', join(root, 'backup/entrypoint.sh')], { encoding: 'utf8' }).status, 0);
  // /run/jh-erp-db 上一轮已交给 BACKUP_UID，直接 rm -rf 会 EACCES 崩溃循环。
  const functionStart = entrypoint.indexOf('prepare_private_role_sql() {');
  const reclaimPrivate = entrypoint.indexOf('chown -R 0:0 "$private_dir"');
  const removePrivate = entrypoint.indexOf('rm -rf -- "$private_dir"');
  const handoffPrivate = entrypoint.indexOf('chown -R "$BACKUP_UID:$BACKUP_GID" "$private_dir"');
  assert.ok(functionStart >= 0 && reclaimPrivate > functionStart, 'prepare_private_role_sql 需先收回 $private_dir 属主');
  assert.ok(reclaimPrivate < removePrivate && removePrivate < handoffPrivate, '先 chown 0:0 再 rm -rf，最后交给 BACKUP_UID');
  assert.match(entrypoint, /rm -rf -- "\$private_dir" \|\| configuration_error/);
  // HOME 在重启时已是 BACKUP_UID 的 0700 目录，mkdir -p 前必须先收回。
  const reclaimHome = entrypoint.indexOf('chown -R 0:0 "$BACKUP_HOME"');
  const mkdirHome = entrypoint.indexOf('mkdir -p "${BACKUP_HOME}/.config/rclone"');
  const configCopy = entrypoint.indexOf('cp "$RCLONE_SRC" "$RCLONE_COPY"');
  assert.ok(reclaimHome >= 0 && reclaimHome < mkdirHome && mkdirHome < configCopy, 'mkdir HOME 前先 chown 0:0 收回属主');
  // /backups、/restore-uploads 递归 chown 前同样先收回属主，避免重启告警噪声。
  const reclaimDir = entrypoint.indexOf('chown -R 0:0 "$dir"');
  const handoffDir = entrypoint.indexOf('chown -R "$BACKUP_UID:$BACKUP_GID" "$dir"');
  assert.ok(reclaimDir > 0 && reclaimDir < handoffDir, '目录递归 chown 前先收回属主');
  // 权限能力仍只靠 compose 已授予的 CHOWN（无 DAC_OVERRIDE）。
  for (const file of ['docker-compose.yaml', 'docker-compose.local.yaml']) {
    const compose = readFileSync(join(root, file), 'utf8');
    const backupStart = compose.indexOf('\n  backup:');
    const backupBlock = compose.slice(backupStart, compose.indexOf('\nnetworks:', backupStart));
    assert.match(backupBlock, /- CHOWN/);
    assert.doesNotMatch(backupBlock, /- DAC_OVERRIDE/);
  }
});
