import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const root = process.cwd();

test('v1.51.2 上传接口存在，且不会被 .dockerignore / .gitignore 排除', () => {
  assert.ok(existsSync(join(root, 'src/app/api/uploads/route.ts')));
  assert.ok(existsSync(join(root, 'src/app/api/uploads/[filename]/route.ts')));
  for (const file of ['.dockerignore', '.gitignore']) {
    if (!existsSync(join(root, file))) {
      assert.equal(file, '.gitignore', `${file} 必须在构建上下文中`);
      continue;
    }
    const lines = readFileSync(join(root, file), 'utf8').split('\n').map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
    for (const line of lines) {
      assert.ok(!/^(\*\*\/)?uploads\/?$/.test(line), `${file} 中的「${line}」会把 src/app/api/uploads 一起排除`);
    }
    assert.ok(lines.includes(file === '.gitignore' ? '/uploads/' : '/uploads'), `${file} 应只排除根目录 /uploads`);
  }
});

test('v1.51.2 前端上传统一走 /api/uploads，不再请求不存在的 /api/upload', () => {
  const files = ['src/components/AttachmentUploader.tsx', 'src/components/ProductMultiSpecEditor.tsx', 'src/components/modules/FinanceOrderManager.tsx', 'src/components/print/PrintTemplateEditor.tsx'];
  for (const f of files) {
    const src = readFileSync(join(root, f), 'utf8');
    assert.doesNotMatch(src, /fetch\('\/api\/upload'/, f);
    assert.match(src, /uploadFilesToServer\(/, f);
  }
});

test('v1.51.2 Docker：Node 24、启动时修正附件目录归属、生产环境不静默写临时目录', () => {
  const dockerfile = readFileSync(join(root, 'Dockerfile'), 'utf8');
  assert.equal((dockerfile.match(/FROM node:24-alpine/g) || []).length, 3);
  assert.doesNotMatch(dockerfile, /node:20/);
  assert.match(dockerfile, /su-exec/);
  const entry = readFileSync(join(root, 'docker-entrypoint.sh'), 'utf8');
  assert.match(entry, /chown -R nextjs:nodejs "\$UPLOAD_PATH"/);
  assert.match(entry, /exec su-exec nextjs:nodejs/);
  const upload = readFileSync(join(root, 'src/lib/upload.ts'), 'utf8');
  assert.match(upload, /UPLOAD_ALLOW_TMP_FALLBACK/);
});
