import test from 'node:test';
import assert from 'node:assert/strict';
import { assertProductionJwtSecret, isConfiguredJwtSecret } from '../src/lib/jwt-secret-config';

test('production JWT secret rejects empty, short, development and documented placeholder values', () => {
  for (const value of [undefined, '', 'short', 'dev-only-insecure-secret-change-me', 'CHANGE_ME_RANDOM_HEX_64_CHARS_FOR_JWT_SIGNING_SECRET', 'replace-me-with-a-secure-secret']) {
    assert.equal(isConfiguredJwtSecret(value), false, String(value));
    assert.throws(() => assertProductionJwtSecret(value));
  }
});

test('production JWT secret accepts a sufficiently long non-placeholder value', () => {
  // v2.1.25（N5）：'a'.repeat(64) 这类低熵值不再被接受，改用 openssl rand -hex 32 形式的随机值
  const secret = '88453750383f55e13192b09e7fae28d971548009c58130d7719244235e458015';
  assert.equal(isConfiguredJwtSecret(secret), true);
  assert.doesNotThrow(() => assertProductionJwtSecret(secret));
});
