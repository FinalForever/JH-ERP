// v2.2.78：2.x 三端依赖全面升级回归（glob / minimatch / electron 安全修复 + 同大版本小版本更新；版本号保持 2.2.78）。
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const readJson = (p) => JSON.parse(readFileSync(p, 'utf8'));
const parse = (v) => v.split('-')[0].split('.').map(Number);
const gte = (v, min) => {
  const a = parse(v);
  const b = parse(min);
  for (let i = 0; i < 3; i++) {
    if (a[i] !== b[i]) return a[i] > b[i];
  }
  return true;
};
const within = (v, lo, hi) => gte(v, lo) && gte(hi, v);

// GHSA-ph72-6qx5-m2gq：glob >= 10.4.0 且 <= 15.0.4 受影响；GHSA-p9q2-3w37-w9wr：minimatch >= 11.0.0 且 < 11.0.25 受影响。
const assertGlobSafe = (lock, label) => {
  const entries = Object.entries(lock.packages).filter(([k]) => /(^|\/)glob$/.test(k));
  assert.ok(entries.length > 0, `${label}: no glob entry`);
  for (const [k, v] of entries) {
    assert.ok(!within(v.version, '10.4.0', '15.0.4'), `${label}: ${k} glob@${v.version} 仍受 GHSA-ph72 影响`);
  }
};
const assertMinimatchSafe = (lock, label) => {
  const entries = Object.entries(lock.packages).filter(([k]) => /(^|\/)minimatch$/.test(k));
  assert.ok(entries.length > 0, `${label}: no minimatch entry`);
  for (const [k, v] of entries) {
    assert.ok(
      !within(v.version, '7.0.0', '11.0.7') && !within(v.version, '11.0.0', '11.0.24'),
      `${label}: ${k} minimatch@${v.version} 落在已知漏洞区间`
    );
  }
};

test('v2.2.78: 根目录 glob 升到 15.0.20、minimatch 11.0.31 且直接依赖同大版本小版本更新', () => {
  const pkg = readJson('package.json');
  const lock = readJson('package-lock.json');
  assert.equal(pkg.version, '2.2.79');
  assert.equal(pkg.overrides.glob, '15.0.20');
  assert.equal(pkg.overrides.eslint.minimatch, '11.0.31');
  assert.equal(pkg.overrides['@eslint/config-array'].minimatch, '11.0.31');
  assert.equal(pkg.overrides['@typescript-eslint/typescript-estree'].minimatch, '11.0.31');
  assert.equal(lock.packages['node_modules/glob'].version, '15.0.20');
  assert.equal(lock.packages['node_modules/minimatch'].version, '11.0.31');
  assert.equal(pkg.dependencies['lucide-react'], '^1.97.0');
  assert.equal(pkg.dependencies['mmdb-lib'], '^3.0.7');
  assert.equal(pkg.devDependencies.tsx, '^4.23.18');
  assert.equal(lock.packages['node_modules/lucide-react'].version, '1.97.0');
  assert.equal(lock.packages['node_modules/mmdb-lib'].version, '3.0.7');
  assert.equal(lock.packages['node_modules/tsx'].version, '4.23.18');
  assertGlobSafe(lock, 'root');
  assertMinimatchSafe(lock, 'root');
});

test('v2.2.78: 桌面端 electron 45.8.3、electron-builder 26.18.1，glob/minimatch 修复且保持 @electron/asar 兼容', () => {
  const pkg = readJson('desktop/package.json');
  const lock = readJson('desktop/package-lock.json');
  assert.equal(pkg.version, '2.2.79');
  assert.equal(pkg.devDependencies.electron, '45.8.3');
  assert.equal(pkg.devDependencies['electron-builder'], '26.18.1');
  assert.equal(lock.packages['node_modules/electron'].version, '45.8.3');
  assert.equal(lock.packages['node_modules/electron-builder'].version, '26.18.1');
  assert.equal(lock.packages['node_modules/semver'].version, '7.8.6');
  // 不再用顶层 glob 覆盖强行把 @electron/asar 的 glob@7（promisify(glob) 调用约定）顶到 glob 15，否则打包会挂起。
  assert.equal(pkg.overrides.glob, undefined);
  assert.equal(pkg.overrides['@electron/asar'].minimatch, '3.1.5');
  assert.equal(pkg.overrides['dir-compare'].minimatch, '3.1.5');
  assert.equal(lock.packages['node_modules/glob'].version, '7.2.3');
  assert.equal(lock.packages['node_modules/@electron/asar/node_modules/minimatch'].version, '3.1.5');
  assert.equal(lock.packages['node_modules/dir-compare/node_modules/minimatch'].version, '3.1.5');
  // rimraf 自身要求 glob ^15.0.9，锁定修复版 15.0.20。
  assert.equal(pkg.overrides.rimraf, '6.1.7');
  assert.equal(lock.packages['node_modules/rimraf'].version, '6.1.7');
  assert.equal(lock.packages['node_modules/rimraf/node_modules/glob'].version, '15.0.20');
  assert.equal(lock.packages['node_modules/minimatch'].version, '11.0.31');
  assertGlobSafe(lock, 'desktop');
  assertMinimatchSafe(lock, 'desktop');
});

test('v2.2.78: 移动端 tar 8.2.3、glob 15.0.20、minimatch 11.0.31 且版本号同步为 2.2.78', () => {
  const pkg = readJson('mobile/package.json');
  const lock = readJson('mobile/package-lock.json');
  assert.equal(pkg.version, '2.2.78');
  assert.equal(pkg.overrides.tar, '8.2.3');
  assert.equal(lock.packages['node_modules/tar'].version, '8.2.3');
  assert.equal(lock.packages['node_modules/glob'].version, '15.0.20');
  assert.equal(lock.packages['node_modules/minimatch'].version, '11.0.31');
  assertGlobSafe(lock, 'mobile');
  assertMinimatchSafe(lock, 'mobile');
});
