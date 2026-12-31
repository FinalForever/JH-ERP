import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));
const entrypoint = readFileSync(join(root, 'backup/entrypoint.sh'), 'utf8');

test('BACKUP_GID 可与镜像内 GID≥100 的普通组共享；GID<100 和 UID 冲突仍拒绝', () => {
  assert.doesNotMatch(entrypoint, /BACKUP_GID 与容器内其他组冲突；请选择未占用的数字 GID/);
  assert.match(entrypoint, /shared_group=\$\(awk -F: -v id="\$BACKUP_GID"/);
  assert.match(entrypoint, /if \(\( 10#\$BACKUP_GID < 100 \)\); then/);
  assert.match(entrypoint, /BACKUP_GID \$\{BACKUP_GID\} 低于 100，属于保留系统组范围/);
  assert.match(entrypoint, /是容器内系统组 \$\{shared_group\}/);
  assert.match(entrypoint, /BACKUP_GID \$\{BACKUP_GID\} 与容器内组 \$\{shared_group\} 数字相同，按数字共用/);
  assert.match(entrypoint, /BACKUP_UID 与容器内其他账号冲突/);
});
