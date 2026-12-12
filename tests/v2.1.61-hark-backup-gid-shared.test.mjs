import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = new URL('..', import.meta.url).pathname;
const entrypoint = readFileSync(join(root, 'backup/entrypoint.sh'), 'utf8');

test('BACKUP_GID 可与镜像内非系统组共用数字（如 NAS 常见 100=users），系统组 GID < 100 仍拒绝', () => {
  assert.doesNotMatch(entrypoint, /BACKUP_GID 与容器内其他组冲突；请选择未占用的数字 GID/);
  assert.match(entrypoint, /shared_group=\$\(awk -F: -v id="\$BACKUP_GID"/);
  assert.match(entrypoint, /10#\$BACKUP_GID < 100/);
  // UID 冲突仍然拒绝
  assert.match(entrypoint, /BACKUP_UID 与容器内其他账号冲突/);
});
