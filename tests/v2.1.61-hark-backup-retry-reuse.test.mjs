import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));

test('漏备补跑只重试远端同步，不在远端持续故障时每 15 分钟新增一套本地备份', () => {
  const entrypoint = readFileSync(join(root, 'backup/entrypoint.sh'), 'utf8');
  const backup = readFileSync(join(root, 'backup/backup.sh'), 'utf8');
  assert.match(entrypoint, /should_run=2/);
  assert.match(entrypoint, /period_due="\$MONITOR_NEXT_DUE"/);
  assert.match(entrypoint, /JH_BACKUP_PERIOD_DUE="\$period_due" JH_BACKUP_REUSE_SINCE="\$reuse_since" \/scripts\/backup\.sh/);
  assert.match(backup, /JH_BACKUP_PERIOD_DUE/);
  assert.match(backup, /JH_BACKUP_REUSE_SINCE/);
  const reuse = backup.indexOf('REUSED_SET=1');
  const guard = backup.indexOf('if [ "$REUSED_SET" = 0 ]; then');
  const dump = backup.indexOf("BACKUP_STAGE='数据库导出与加密'");
  assert.ok(reuse > 0 && guard > reuse && dump > guard, 'dump and archive are skipped when a set is reused');
  assert.ok(backup.indexOf("BACKUP_STAGE='异地备份同步'") > dump, 'remote sync still runs');
  assert.match(backup, /grep -Fxq "due=\$\{JH_BACKUP_PERIOD_DUE\}" "\$marker"/);
  assert.match(backup, /verify_sealed_file "\$candidate"/);
  assert.match(backup, /verify_sealed_file "\$candidate_uploads"/);
  assert.match(backup, /uploads=none/);
  assert.match(backup, /-name 'jh_erp_\*\.sql\.gz\.enc\.set'/);
});

test('本期集合清单登记数据库与附件是否齐全，并记录其 MAC 校验', () => {
  const backup = readFileSync(join(root, 'backup/backup.sh'), 'utf8');
  assert.match(backup, /printf 'version=1\\n'/);
  assert.match(backup, /printf 'due=%s\\n' "\$JH_BACKUP_PERIOD_DUE"/);
  assert.match(backup, /printf 'database=%s\\n'/);
  assert.match(backup, /printf 'uploads=%s\\n' "\$upload_manifest"/);
  assert.match(backup, /verify_sealed_file\(\)/);
  assert.match(backup, /actual=\$\(python3 "\$HMAC_HELPER" backup-mac "\$path"\)/);
});
