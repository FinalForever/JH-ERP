import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { spawnSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';

const read = (path) => readFileSync(path, 'utf8');
const loginRoute = read('src/app/api/auth/login/route.ts');
const desktopUnlockRoute = read('src/app/api/auth/desktop-unlock/route.ts');
const passwordHash = read('src/lib/password-hash.ts');
const proxy = read('src/proxy.ts');
const downloadScript = read('scripts/download-geolite2.sh');
const releaseAssetParser = read('scripts/geolite2-release-asset.mjs');
const mmdbValidator = read('scripts/validate-geolite2.mjs');

function runReleaseAssetParser(directory, release) {
  const metadataPath = join(directory, 'release.json');
  writeFileSync(metadataPath, JSON.stringify(release));
  return spawnSync('node', ['scripts/geolite2-release-asset.mjs', metadataPath], {
    cwd: process.cwd(),
    encoding: 'utf8',
    timeout: 10_000,
  });
}

test('login uses cost-12 dummy bcrypt for unknown accounts and desktop unlock is session-bound', () => {
  assert.match(passwordHash, /DUMMY_PASSWORD_HASH\s*=\s*['"]\$2[aby]\$12\$/);
  assert.match(passwordHash, /verifyPasswordForUnknownAccount[\s\S]*?verifyPassword\(password, DUMMY_PASSWORD_HASH\)/);
  assert.match(loginRoute, /if \(!sa \|\| !sa\.isActive\) \{\s*await verifyPasswordForUnknownAccount\(password\);/);
  assert.match(loginRoute, /if \(!tenant\) \{\s*await verifyPasswordForUnknownAccount\(password\);/);
  assert.match(loginRoute, /if \(!user \|\| !user\.isActive\) \{\s*await verifyPasswordForUnknownAccount\(password\);/);
  assert.match(loginRoute, /if \(!tenant\.isActive\) \{\s*await verifyPasswordForUnknownAccount\(password\);/);
  assert.ok(desktopUnlockRoute.indexOf('requireAuth()') < desktopUnlockRoute.indexOf('findTenantByAccount(account)'));
  assert.match(desktopUnlockRoute, /if \(auth\.user\.isSuperAdmin \|\| !tenant \|\| !tenant\.isActive[\s\S]*?auth\.user\.username\.toLowerCase\(\) !== username\.toLowerCase\(\)[\s\S]*?status: 403/);
  assert.match(desktopUnlockRoute, /if \(user\?\.isActive\)[\s\S]*?else await verifyPasswordForUnknownAccount\(password\)/);
});

test('TRACE is rejected before database-backed proxy settings are loaded', () => {
  const traceGuard = proxy.indexOf("request.method === 'TRACE'");
  const databaseSettingsRead = proxy.indexOf('getPlatformRuntimeAccessSettings(');
  assert.ok(traceGuard >= 0 && traceGuard < databaseSettingsRead);
  assert.match(proxy.slice(traceGuard, databaseSettingsRead), /status: 501/);
});

test('GeoLite downloader requires a SHA-256 digest, validates size and MMDB before replacing the database', () => {
  assert.match(downloadScript, /GEOLITE2_SHA256/);
  assert.match(downloadScript, /EXPECTED_SIZE/);
  assert.match(downloadScript, /sha256sum/);
  assert.match(downloadScript, /validate-geolite2\.mjs/);
  assert.ok(downloadScript.indexOf('SHA-256 校验通过') < downloadScript.indexOf('validate-geolite2.mjs'));
  assert.ok(downloadScript.indexOf('validate-geolite2.mjs') < downloadScript.indexOf('mv -f "$TMP"'));
  assert.match(downloadScript, /trap cleanup 0 HUP INT TERM/);
  assert.match(releaseAssetParser, /item\?\.name === 'GeoLite2-City\.mmdb'/);
  assert.match(releaseAssetParser, /asset\.digest/);
  assert.match(releaseAssetParser, /url\.hostname !== 'github\.com'/);
  assert.match(mmdbValidator, /new Reader\(buffer\)/);
  assert.match(mmdbValidator, /databaseType !== 'GeoLite2-City'/);
  assert.match(mmdbValidator, /reader\.get\('1\.1\.1\.1'\)/);
});

test('GitHub Release asset parser returns the upstream URL, SHA-256 and exact size, and rejects absent digests', () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'jh-geolite-release-'));
  const digest = 'a'.repeat(64);
  const url = 'https://github.com/P3TERX/GeoLite.mmdb/releases/download/2026.12.10/GeoLite2-City.mmdb';
  const asset = {
    name: 'GeoLite2-City.mmdb',
    state: 'uploaded',
    digest: `sha256:${digest}`,
    size: 50_443_225,
    browser_download_url: url,
  };
  try {
    const valid = runReleaseAssetParser(temporaryRoot, { assets: [asset] });
    assert.equal(valid.status, 0, valid.stderr);
    assert.equal(valid.stdout, `${url}\n${digest}\n50443225\n`);

    const missingDigest = runReleaseAssetParser(temporaryRoot, { assets: [{ ...asset, digest: null }] });
    assert.notEqual(missingDigest.status, 0);
    assert.match(missingDigest.stderr, /未提供有效的 SHA-256 摘要/);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('official single-test image includes the Python runtime required by the release package test', () => {
  // v2.1.78：镜像同时补上 curl / unzip（GeoLite 下载与打包权限用例依赖），这里按包名逐项断言
  const testImagePackages = (read('Dockerfile.test').match(/apk add --no-cache ([^\n]+)/)?.[1] ?? '').split(/\s+/);
  for (const pkg of ['bash', 'libc6-compat', 'curl', 'openssl', 'python3', 'unzip']) {
    assert.ok(testImagePackages.includes(pkg), `官方单测镜像缺少 ${pkg}`);
  }
  assert.match(read('tests/release-package-permissions.test.mjs'), /spawnSync\('python3'/);
});

test('a correctly hashed but invalid GeoLite payload leaves the existing database untouched', () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'jh-geolite-download-format-'));
  const destination = join(temporaryRoot, 'geoip');
  const payload = join(temporaryRoot, 'invalid.mmdb');
  const existingDatabase = join(destination, 'GeoLite2-City.mmdb');
  const invalidPayload = Buffer.alloc(1_000_001, 0x41);
  const expectedDigest = createHash('sha256').update(invalidPayload).digest('hex');
  mkdirSync(destination);
  writeFileSync(payload, invalidPayload);
  writeFileSync(existingDatabase, 'existing-database');
  try {
    const result = spawnSync('sh', ['scripts/download-geolite2.sh', destination], {
      cwd: process.cwd(),
      env: { ...process.env, GEOLITE2_URL: `file://${payload}`, GEOLITE2_SHA256: expectedDigest },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /SHA-256 校验通过/);
    assert.match(`${result.stdout}\n${result.stderr}`, /不是可读取的 MMDB 数据库/);
    assert.equal(readFileSync(existingDatabase, 'utf8'), 'existing-database');
    assert.equal(existsSync(join(destination, '.GeoLite2-City.mmdb.download')), false);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});

test('a mismatched GeoLite SHA-256 leaves the existing database untouched and skips MMDB parsing', () => {
  const temporaryRoot = mkdtempSync(join(tmpdir(), 'jh-geolite-download-digest-'));
  const destination = join(temporaryRoot, 'geoip');
  const payload = join(temporaryRoot, 'payload.mmdb');
  const existingDatabase = join(destination, 'GeoLite2-City.mmdb');
  mkdirSync(destination);
  writeFileSync(payload, Buffer.alloc(1_000_001, 0x42));
  writeFileSync(existingDatabase, 'existing-database');
  try {
    const result = spawnSync('sh', ['scripts/download-geolite2.sh', destination], {
      cwd: process.cwd(),
      env: { ...process.env, GEOLITE2_URL: `file://${payload}`, GEOLITE2_SHA256: '0'.repeat(64) },
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(result.error, undefined, result.error?.message);
    assert.notEqual(result.status, 0);
    assert.match(`${result.stdout}\n${result.stderr}`, /SHA-256 不匹配/);
    assert.doesNotMatch(`${result.stdout}\n${result.stderr}`, /MMDB 校验通过/);
    assert.equal(readFileSync(existingDatabase, 'utf8'), 'existing-database');
    assert.equal(existsSync(join(destination, '.GeoLite2-City.mmdb.download')), false);
  } finally {
    rmSync(temporaryRoot, { recursive: true, force: true });
  }
});
