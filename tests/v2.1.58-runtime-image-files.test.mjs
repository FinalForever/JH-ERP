// v2.1.58：运行镜像脚本完整性防回归。
// v2.1.57 曾漏 COPY scripts/backfill-login-attempt-window-start.mjs，provisioner 崩溃循环、全新部署失败。
// 本测试静态解析 Dockerfile 运行阶段的 COPY 与 docker-entrypoint.sh 执行的脚本，
// 递归检查每个脚本 import/require/new URL 引用的相对文件都被复制进镜像对应路径，且在 chmod 644 列表里（0600 源文件 UID 1001 读不到）。
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const read = (file) => readFileSync(file, 'utf8');

function runtimeStage(dockerfile) {
  const idx = dockerfile.lastIndexOf('\nFROM ');
  assert.ok(idx >= 0, 'Dockerfile must have a runtime stage');
  return dockerfile.slice(idx);
}

/** 返回 Map<镜像内相对 /app 的路径, 仓库源路径>；目录复制记为前缀 */
export function parseRuntimeCopies(dockerfile) {
  const stage = runtimeStage(dockerfile);
  const files = new Map();
  const dirs = [];
  for (const raw of stage.split('\n')) {
    const line = raw.trim();
    if (!line.startsWith('COPY ')) continue;
    const parts = line.split(/\s+/).slice(1).filter((p) => !p.startsWith('--'));
    const dest = parts.pop();
    const sources = parts.map((src) => src.replace(/^\/app\//, ''));
    const destNorm = dest.replace(/^\/app\//, './').replace(/^\.\//, '');
    const destIsDir = dest.endsWith('/') || sources.length > 1 || dest === './';
    for (const src of sources) {
      if (destIsDir) {
        const base = path.posix.basename(src);
        if (src.endsWith('/') || !path.posix.extname(base)) {
          dirs.push({ image: destNorm.replace(/\/$/, ''), source: src.replace(/\/$/, '') });
        } else {
          files.set(path.posix.join(destNorm, base), src);
        }
      } else {
        files.set(path.posix.normalize(destNorm), src);
      }
    }
  }
  return { files, dirs };
}

export function entrypointScripts(entrypoint) {
  const found = new Set();
  for (const m of entrypoint.matchAll(/\bnode\s+(?:-r\s+(\.?\/?[\w./-]+)\s+)?(\.?\/?[\w./-]+\.(?:mjs|cjs|js))\b/g)) {
    if (m[1]) found.add(path.posix.normalize(m[1]));
    found.add(path.posix.normalize(m[2]));
  }
  return [...found].filter((p) => !p.startsWith('node_modules/') && p !== 'server.js');
}

function relativeRefs(source) {
  const refs = new Set();
  for (const re of [/\bfrom\s+['"](\.{1,2}\/[^'"]+)['"]/g, /\bimport\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g, /\brequire\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*\)/g, /new URL\(\s*['"](\.{1,2}\/[^'"]+)['"]\s*,\s*import\.meta\.url\s*\)/g]) {
    for (const m of source.matchAll(re)) refs.add(m[1]);
  }
  return [...refs];
}

function chmodList(dockerfile) {
  const stage = runtimeStage(dockerfile);
  const m = stage.match(/chmod 644 ([^&]+)&&/s);
  assert.ok(m, 'runtime stage must chmod 644 runtime scripts');
  return m[1].replace(/\\\n/g, ' ').split(/\s+/).filter(Boolean).map((p) => p.replace(/^\.\//, ''));
}

function chmodCovers(list, imagePath) {
  return list.some((entry) => entry === imagePath || (entry.includes('*') && new RegExp(`^${entry.replace(/[.]/g, '\\.').replace(/\*/g, '[^/]*')}$`).test(imagePath)));
}

test('v2.1.58 entrypoint 执行的每个脚本及其全部相对依赖都在运行镜像中', () => {
  const dockerfile = read('Dockerfile');
  const entrypoint = read('docker-entrypoint.sh');
  const { files } = parseRuntimeCopies(dockerfile);
  const roots = entrypointScripts(entrypoint);
  // 运行期由应用代码按路径加载的脚本（pdf-sanitize.ts 从 /app/src/lib 加载 worker）
  roots.push('src/lib/pdf-sanitize-worker.mjs');
  for (const expected of ['scripts/backfill-login-attempt-window-start.mjs', 'scripts/check-role-schema.mjs', 'scripts/schema-provisioner.mjs', 'prisma/sync-tenant-columns.mjs', 'scripts/migrate-print-templates.mjs', 'peer-stamp.cjs', 'check-jwt-secret.mjs']) {
    assert.ok(roots.includes(expected), `entrypoint parser should find ${expected}`);
  }

  const missing = [];
  const seen = new Set();
  const queue = [...roots];
  while (queue.length) {
    const imagePath = queue.shift();
    if (seen.has(imagePath)) continue;
    seen.add(imagePath);
    const source = files.get(imagePath);
    if (!source) { missing.push(imagePath); continue; }
    assert.ok(existsSync(source), `COPY source ${source} must exist in repo`);
    if (!/\.(mjs|cjs|js)$/.test(source)) continue;
    for (const ref of relativeRefs(read(source))) {
      queue.push(path.posix.normalize(path.posix.join(path.posix.dirname(imagePath), ref)));
    }
  }
  assert.deepEqual(missing, [], `runtime image is missing files referenced by entrypoint scripts: ${missing.join(', ')}`);

  const chmod = chmodList(dockerfile);
  const notReadable = [...seen].filter((p) => !chmodCovers(chmod, p));
  assert.deepEqual(notReadable, [], `runtime scripts must be chmod 644 explicitly: ${notReadable.join(', ')}`);
});

test('v2.1.58 解析器能识别漏 COPY（防止测试本身失效）', () => {
  const dockerfile = read('Dockerfile').replace(/^COPY .*backfill-login-attempt-window-start\.mjs.*$/m, '');
  const { files } = parseRuntimeCopies(dockerfile);
  assert.equal(files.has('scripts/backfill-login-attempt-window-start.mjs'), false);
  assert.ok(entrypointScripts(read('docker-entrypoint.sh')).includes('scripts/backfill-login-attempt-window-start.mjs'));
});
