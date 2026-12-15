import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

test('v2.1.55 登录接口：空正文 / 非 JSON 返回 400，不再因 JSON 解析异常落入 500', () => {
  const src = readFileSync('src/app/api/auth/login/route.ts', 'utf8');
  // v2.1.58：统一改为 readJsonBody（空正文 / 非 JSON / 非对象 → 400「请求格式错误」）
  // v2.1.92：错误响应统一 withNoStore 包裹（清单 8.2 auth/login 全量补 Cache-Control）
  assert.match(src, /const jsonBody = await readJsonBody\(req, \{ errorMessage: '请求格式错误' \}\);\s*if \(!jsonBody\.ok\) return withNoStore\(jsonBody\.response\);\s*const body: unknown = jsonBody\.body;/);
  assert.match(src, /if \(!body \|\| typeof body !== 'object' \|\| Array\.isArray\(body\)\) \{\s*return noStoreJson\(\{ error: '请求格式错误' \}, \{ status: 400 \}\);/);
  assert.doesNotMatch(src, /const body = await req\.json\(\);/);
});
