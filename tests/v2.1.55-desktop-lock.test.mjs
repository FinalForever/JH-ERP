// v2.1.55：Windows 客户端构建依赖锁定。
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const read = (p) => readFileSync(p, 'utf8');
const pkg = JSON.parse(read('desktop/package.json'));
const lock = JSON.parse(read('desktop/package-lock.json'));

test('v2.1.55 桌面端依赖使用精确版本，并有与之一致的 package-lock.json', () => {
  const declared = { ...pkg.dependencies, ...pkg.devDependencies };
  for (const [name, range] of Object.entries(declared)) {
    assert.match(range, /^\d+\.\d+\.\d+$/, `${name} 必须是精确版本，实际 ${range}`);
    assert.equal(lock.packages[`node_modules/${name}`]?.version, range, `${name} 锁定版本与声明一致`);
  }
  assert.equal(lock.lockfileVersion, 3);
  assert.equal(lock.version, pkg.version);
  assert.deepEqual(lock.packages[''].dependencies, pkg.dependencies);
  assert.deepEqual(lock.packages[''].devDependencies, pkg.devDependencies);
});

test('v2.1.55 锁文件中每个下载包都带 sha512 完整性校验且来自 npm 官方源', () => {
  let count = 0;
  for (const [key, entry] of Object.entries(lock.packages)) {
    if (!key || entry.link) continue;
    count += 1;
    assert.match(entry.integrity || '', /^sha512-/, `${key} 缺少 sha512 integrity`);
    assert.match(entry.resolved || '', /^https:\/\/registry\.npmjs\.org\//, `${key} resolved 必须是 https 官方源`);
  }
  assert.ok(count > 100);
});

test('v2.1.55 Electron 二进制按 npm 包内 checksums.json 校验（不启用远程校验和）', () => {
  const bat = readFileSync('desktop/打包Windows安装包.bat');
  const text = bat.toString('latin1');
  assert.ok(!/[^\x00-\x7f]/.test(text), '.bat 必须是纯 ASCII');
  assert.ok(!/[^\r]\n/.test(text), '.bat 必须是 CRLF');
  assert.match(text, /call npm ci --no-audit --no-fund/);
  assert.doesNotMatch(text, /call npm install/);
  assert.match(text, /if not exist package-lock\.json/);
  assert.match(text, /set "electron_use_remote_checksums="/);
});

test('v2.1.55 Windows CI 用 npm ci 安装，第三方 Actions 固定到提交 SHA', () => {
  const wf = read('.github/workflows/desktop.yml');
  assert.match(wf, /run: npm ci --no-audit --no-fund/);
  assert.doesNotMatch(wf, /npm install/);
  for (const m of wf.matchAll(/uses:\s*(\S+)/g)) {
    assert.match(m[1], /@[0-9a-f]{40}$/, `${m[1]} 必须固定到 40 位提交 SHA`);
  }
});
