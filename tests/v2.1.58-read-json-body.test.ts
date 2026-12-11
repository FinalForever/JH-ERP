import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { readJsonBody } from '../src/lib/request-json';

function request(body: string | undefined) {
  return new Request('http://localhost/api/x', { method: 'POST', body, headers: { 'content-type': 'application/json' } });
}

test('v2.1.58 readJsonBody：畸形 JSON、null、数组、标量、空正文一律 400', async () => {
  for (const raw of ['{bad', 'null', '[]', '[1,2]', '1', '"str"', 'true', '', '   ', undefined]) {
    const r = await readJsonBody(request(raw));
    assert.equal(r.ok, false, `body ${JSON.stringify(raw)} must be rejected`);
    if (!r.ok) {
      assert.equal(r.response.status, 400);
      const payload = await r.response.json();
      assert.equal(payload.code, 'INVALID_JSON_BODY');
    }
  }
});

test('v2.1.58 readJsonBody：合法 JSON 对象原样返回；allowEmpty / allowArray / errorMessage 选项', async () => {
  const ok = await readJsonBody(request('{"a":1,"b":{"c":[1]}}'));
  assert.ok(ok.ok);
  if (ok.ok) assert.deepEqual(ok.body, { a: 1, b: { c: [1] } });

  const empty = await readJsonBody(request(''), { allowEmpty: true });
  assert.ok(empty.ok);
  if (empty.ok) assert.deepEqual(empty.body, {});
  const emptyStillBad = await readJsonBody(request('{bad'), { allowEmpty: true });
  assert.equal(emptyStillBad.ok, false, 'allowEmpty 不放过畸形 JSON');
  const nullStillBad = await readJsonBody(request('null'), { allowEmpty: true });
  assert.equal(nullStillBad.ok, false, 'allowEmpty 不放过 null');

  const arr = await readJsonBody(request('[{"layoutJson":{}}]'), { allowArray: true });
  assert.ok(arr.ok);

  const custom = await readJsonBody(request('{bad'), { errorMessage: '请求格式错误' });
  assert.equal(custom.ok, false);
  if (!custom.ok) assert.equal((await custom.response.json()).error, '请求格式错误');
});

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = path.join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : /\.(ts|tsx)$/.test(name) ? [full] : [];
  });
}

test('v2.1.58 src 中不再有裸 req.json() / request.json()（统一走 readJsonBody）', () => {
  const offenders = walk('src/app/api').concat(walk('src/lib'))
    .filter((file) => !file.endsWith(path.join('lib', 'request-json.ts')))
    .filter((file) => /\b(req|request)\.json\(\)/.test(readFileSync(file, 'utf8')));
  assert.deepEqual(offenders, []);
  const usages = walk('src/app/api').filter((file) => readFileSync(file, 'utf8').includes('readJsonBody(')).length;
  assert.ok(usages >= 40, `expected readJsonBody across API routes, got ${usages}`);
  const lint = readFileSync('eslint.config.mjs', 'utf8');
  assert.match(lint, /no-restricted-syntax/);
  assert.match(lint, /callee\.property\.name='json'/);
});
