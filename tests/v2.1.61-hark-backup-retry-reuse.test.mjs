import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = new URL('..', import.meta.url).pathname;

test('漏备补跑只重试远端同步，不在远端持续故障时每 15 分钟新增一套完整本地备份', () => {
  const entrypoint = readFileSync(join(root, 'backup/entrypoint.sh'), 'utf8');
  const backup = readFileSync(join(root, 'backup/backup.sh'), 'utf8');
  assert.match(entrypoint, /should_run=2/);
  assert.match(entrypoint, /JH_BACKUP_REUSE_SINCE="\$reuse_since" \/scripts\/backup\.sh/);
  assert.match(backup, /JH_BACKUP_REUSE_SINCE/);
  const reuse = backup.indexOf('REUSED_SET=1');
  const dump = backup.indexOf("BACKUP_STAGE='数据库导出与加密'");
  const guard = backup.indexOf('if [ "$REUSED_SET" = 0 ]; then');
  assert.ok(reuse > 0 && guard > reuse && dump > guard, 'dump is skipped when a set is reused');
  assert.ok(backup.indexOf("BACKUP_STAGE='异地备份同步'") > dump, 'remote sync still runs');
  assert.match(backup, /\[ -n "\$\{RCLONE_REMOTE:-\}" \] && \[\[ "\$\{JH_BACKUP_REUSE_SINCE:-\}" =~/);
});
