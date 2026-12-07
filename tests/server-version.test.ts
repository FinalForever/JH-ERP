import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { GET } from '../src/app/api/version/route';
import { SERVER_VERSION } from '../src/lib/server-version';

const packageJson = JSON.parse(readFileSync('package.json', 'utf8')) as { version: string };

test('服务端版本 API 返回当前 package 版本且禁止缓存', async () => {
  const response = await GET();
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('cache-control'), 'no-store');
  assert.deepEqual(await response.json(), { version: packageJson.version });
  assert.equal(SERVER_VERSION, packageJson.version);
});

test('网页/Windows 通用设置从服务端接口显示一个当前版本号', () => {
  const settings = readFileSync('src/components/modules/SettingsView.tsx', 'utf8');
  assert.match(settings, /fetch\('\/api\/version', \{ cache: 'no-store' \}\)/);
  assert.match(settings, /当前版本/);
  assert.match(settings, /Windows 客户端与服务器使用同一版本号/);
  assert.equal([...settings.matchAll(/当前版本/g)].length, 1, '网页/Windows 设置页只显示一个版本行');
});
