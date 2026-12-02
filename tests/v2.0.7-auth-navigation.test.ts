import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import test from 'node:test';

const srcRoot = path.join(__dirname, '..', 'src');

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    if (statSync(full).isDirectory()) return sourceFiles(full);
    return /\.(tsx?|mjs)$/.test(name) ? [full] : [];
  });
}

// v2.0.7：/ 与 /login 之间的跳转必须是整页文档请求，CSP style nonce 才与运行时注入的 <style nonce> 一致。
test('login/logout never soft-navigate between documents with Next client routing', () => {
  const offenders = sourceFiles(srcRoot).filter((file) => /\brouter\.(replace|push)\(/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders.map((f) => path.relative(srcRoot, f)), []);
});

test('auth entry points use the full-reload navigation helper', () => {
  for (const rel of ['app/login/page.tsx', 'components/ErpWorkspace.tsx', 'components/SuperAdminWorkspace.tsx']) {
    const text = readFileSync(path.join(srcRoot, rel), 'utf8');
    assert.match(text, /navigateWithFullReload\('\/(login)?'\)/, rel);
    assert.doesNotMatch(text, /from 'next\/navigation'/, rel);
  }
});
