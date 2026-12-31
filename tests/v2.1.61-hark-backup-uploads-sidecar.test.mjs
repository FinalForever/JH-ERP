import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const root = fileURLToPath(new URL('..', import.meta.url));

test('附件备份排除 app 私有的 .upload-auth sidecar（backup 默认 UID 1011 读不到 0600 文件）', () => {
  const backup = readFileSync(join(root, 'backup/backup.sh'), 'utf8');
  const tarLine = backup.split('\n').find((line) => /tar -C "\$UPLOADS_SRC"/.test(line)) || '';
  assert.match(tarLine, /--exclude='\.upload-auth'/);
  assert.match(tarLine, /--exclude='\.image-cache'/);
  // v2.2.38：uploads/exports 下的明文导出文件也是 0600（7 天临时产物），随附件备份一起排除
  assert.match(tarLine, /--exclude='\.\/exports'/);
  assert.ok(backup.includes("-type d \\( -name '.image-cache' -o -name '.upload-auth' -o -path \"$UPLOADS_SRC/exports\" \\) -prune -o -type f ! -name '*.xlsx.meta.json' -print"));
  // upload.ts 仍以 0600 写 sidecar；若将来改为备份 sidecar，必须同时解决跨 UID 读取问题。
  const upload = readFileSync(join(root, 'src/lib/upload.ts'), 'utf8');
  assert.match(upload, /\.upload-auth/);
});

test('同一 tar 参数在 GNU tar 下确实跳过 .upload-auth 目录', () => {
  const temp = mkdtempSync(join(tmpdir(), 'jh-erp-upload-auth-'));
  try {
    mkdirSync(join(temp, 'jh_t_a', '.upload-auth'), { recursive: true });
    writeFileSync(join(temp, 'jh_t_a', 'a.png'), 'png');
    writeFileSync(join(temp, 'jh_t_a', '.upload-auth', 'a.png.json'), '{}');
    const result = spawnSync('bash', ['-c', `tar -C '${temp}' --exclude='.image-cache' --exclude='.upload-auth' -cf - . | tar -tf -`], { encoding: 'utf8' });
    assert.equal(result.status, 0, result.stderr);
    assert.match(result.stdout, /jh_t_a\/a\.png/);
    assert.doesNotMatch(result.stdout, /upload-auth/);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
