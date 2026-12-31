import assert from 'node:assert/strict';
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import test from 'node:test';

const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const packageScript = path.join(repoRoot, 'scripts/package-release.py');
const routePath = path.join(repoRoot, 'src/app/api/sales/import/route.ts');

test('sales template GET enforces sales.import after authentication and before template output', () => {
  const route = readFileSync(routePath, 'utf8');
  const getBody = route.match(/export async function GET\(req: NextRequest\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(getBody, 'GET handler must exist');
  assert.match(getBody, /const auth = await requireAuth\(\);\s*if \(auth\.error\) return auth\.error;/);
  assert.match(getBody, /const permissionError = requirePermission\(auth\.user, 'sales\.import'\);\s*if \(permissionError\) return permissionError;/);
  assert.ok(getBody.indexOf('if (auth.error) return auth.error;') < getBody.indexOf("requirePermission(auth.user, 'sales.import')"));
  assert.ok(getBody.indexOf("requirePermission(auth.user, 'sales.import')") < getBody.indexOf("searchParams.get('template')"));
  assert.ok(getBody.indexOf("requirePermission(auth.user, 'sales.import')") < getBody.indexOf('new ExcelJS.Workbook()'));

  const postBody = route.match(/export async function POST\(req: NextRequest\) \{([\s\S]*?)\n\}/)?.[1];
  assert.ok(postBody, 'POST handler must exist');
  assert.match(postBody, /const auth = await requireAuth\(\);\s*if \(auth\.error\) return auth\.error;\s*const permissionError = requirePermission\(auth\.user, 'sales\.import'\);\s*if \(permissionError\) return permissionError;/);
});

test('release ZIP excludes root .exit files only and preserves application API source', () => {
  const temp = mkdtempSync(path.join(os.tmpdir(), 'jh-erp-exit-exclusion-'));
  try {
    const root = path.join(temp, 'fixture');
    const output = path.join(temp, 'release.zip');
    const apiDir = path.join(root, 'src/app/api/sales/import');
    const nestedDir = path.join(root, 'scripts');
    const excludedDir = path.join(root, 'node_modules/pkg');
    mkdirSync(apiDir, { recursive: true });
    mkdirSync(nestedDir, { recursive: true });
    mkdirSync(excludedDir, { recursive: true });
    writeFileSync(path.join(root, 'package.json'), JSON.stringify({ version: '9.9.9' }));
    writeFileSync(path.join(root, '启动嘉恒进销存-Windows客户端.bat'), '@echo off\r\n');
    mkdirSync(path.join(root, 'desktop'), { recursive: true });
    writeFileSync(path.join(root, 'desktop/打包Windows安装包.bat'), '@echo off\r\n');
    writeFileSync(path.join(root, 'sample.exit'), '0\n');
    writeFileSync(path.join(nestedDir, 'nested.exit'), 'keep nested same-suffix file\n');
    writeFileSync(path.join(apiDir, 'route.ts'), 'export const source = true;\n');
    writeFileSync(path.join(excludedDir, 'package.js'), 'excluded dependency\n');
    writeFileSync(path.join(root, '.env.local'), 'secret\n');
    writeFileSync(path.join(root, '.env.example'), 'example\n');
    writeFileSync(path.join(nestedDir, 'debug.log'), 'excluded log\n');
    writeFileSync(path.join(nestedDir, 'cache.tsbuildinfo'), 'excluded compiler state\n');
    writeFileSync(path.join(nestedDir, 'rclone.conf'), 'excluded config\n');
    writeFileSync(path.join(nestedDir, '.DS_Store'), 'excluded metadata\n');
    mkdirSync(path.join(root, 'src/generated'), { recursive: true });
    writeFileSync(path.join(root, 'src/generated/client.ts'), 'generated client\n');

    const packed = spawnSync('python3', [packageScript, '--root', root, '--out', output], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(packed.status, 0, `${packed.stdout}\n${packed.stderr}`);
    const listing = spawnSync('python3', ['-c', 'import sys, zipfile; print("\\n".join(zipfile.ZipFile(sys.argv[1]).namelist()))', output], {
      encoding: 'utf8',
      timeout: 30_000,
    });
    assert.equal(listing.status, 0, `${listing.stdout}\n${listing.stderr}`);
    // Windows 下 Python 文本模式会把 \n 翻译成 \r\n，解析前统一换行符（条目名尾部不能残留 \r）
    const names = new Set(listing.stdout.replace(/\r\n/g, '\n').trim().split('\n'));

    assert.ok(!names.has('sample.exit'), 'root .exit files must not be packaged');
    assert.ok(names.has('scripts/nested.exit'), 'nested .exit files must remain packageable');
    assert.ok(names.has('src/app/api/sales/import/route.ts'), 'application API source must remain packaged');
    assert.ok(names.has('.env.example'));
    for (const excluded of [
      '.env.local',
      'scripts/debug.log',
      'scripts/cache.tsbuildinfo',
      'scripts/rclone.conf',
      'scripts/.DS_Store',
      'node_modules/pkg/package.js',
      'src/generated/client.ts',
    ]) assert.ok(!names.has(excluded), `${excluded} must remain excluded`);
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
});
