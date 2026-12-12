import assert from 'node:assert/strict';
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageScript = path.join(repoRoot, 'scripts/package-release.py');

function mode(target) {
  return statSync(target).mode & 0o777;
}

test('release ZIP records 0644/0755 Unix modes and Linux unzip restores them', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'jh-erp-release-permissions-'));
  try {
    const root = path.join(temp, 'fixture');
    const output = path.join(temp, 'JH-ERP-v9.9.9.zip');
    const extracted = path.join(temp, 'unzipped');
    const scripts = path.join(root, 'scripts');
    const desktop = path.join(root, 'desktop');
    const docs = path.join(root, 'docs');
    const backup = path.join(root, 'backup');
    mkdirSync(scripts, { recursive: true });
    mkdirSync(desktop, { recursive: true });
    mkdirSync(docs, { recursive: true });
    mkdirSync(backup, { recursive: true });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    writeFileSync(path.join(root, '启动嘉恒进销存-Windows客户端.bat'), '@echo off\r\n', { mode: 0o600 });
    writeFileSync(path.join(desktop, '打包Windows安装包.bat'), '@echo off\r\n', { mode: 0o600 });
    writeFileSync(path.join(scripts, 'run-check.sh'), '#!/bin/sh\necho ok\n', { mode: 0o755 });
    writeFileSync(path.join(docs, '普通说明.txt'), 'synthetic package fixture\n', { mode: 0o600 });
    for (const name of ['backup.sh', 'restore.sh']) {
      const source = path.join(repoRoot, 'backup', name);
      assert.ok(mode(source) & 0o111, `${name} must be executable in the source tree`);
      writeFileSync(path.join(backup, name), readFileSync(source), { mode: mode(source) });
    }
    chmodSync(docs, 0o700);

    const packed = spawnSync('python3', [packageScript, '--root', root, '--out', output], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(packed.status, 0, `${packed.stdout}\n${packed.stderr}`);
    assert.match(packed.stdout, /Unix 权限已显式记录/);
    assert.ok(readFileSync(output).length > 0);

    mkdirSync(extracted);
    const unzip = spawnSync('/usr/bin/unzip', ['-q', output, '-d', extracted], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(unzip.status, 0, `${unzip.stdout}\n${unzip.stderr}`);
    assert.equal(mode(path.join(extracted, '启动嘉恒进销存-Windows客户端.bat')), 0o644);
    assert.equal(mode(path.join(extracted, 'desktop/打包Windows安装包.bat')), 0o644);
    assert.equal(mode(path.join(extracted, 'scripts/run-check.sh')), 0o755);
    assert.equal(mode(path.join(extracted, 'docs/普通说明.txt')), 0o644);
    assert.equal(mode(path.join(extracted, 'backup/backup.sh')), 0o755);
    assert.equal(mode(path.join(extracted, 'backup/restore.sh')), 0o755);
    assert.equal(mode(path.join(extracted, 'scripts')), 0o755);
    assert.equal(mode(path.join(extracted, 'docs')), 0o755);
    assert.equal(mode(extracted), 0o755);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
