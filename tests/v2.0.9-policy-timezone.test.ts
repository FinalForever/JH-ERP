import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { isMutationOriginAllowed, mutationHostFromHeaders } from '../src/lib/csrf';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '../src/lib/password-policy';

test('account passwords require 8–64 characters with at least one letter and digit', () => {
  assert.equal(isValidAccountPassword('StrongPass123'), true);
  assert.equal(isValidAccountPassword('12345678'), false);
  assert.equal(isValidAccountPassword('abcdefgh'), false);
  assert.equal(isValidAccountPassword('Abc123'), false);
  assert.equal(isValidAccountPassword(`A1${'x'.repeat(63)}`), false);
  assert.match(USER_PASSWORD_POLICY_ERROR, /字母和一个数字/);
  for (const path of [
    'src/app/api/users/route.ts',
    'src/app/api/tenants/[id]/users/route.ts',
    'src/app/api/superadmin/security/route.ts',
  ]) {
    assert.match(readFileSync(path, 'utf8'), /isValidAccountPassword/);
  }
});

test('session-authenticated mutations require a matching Origin; unauthenticated entry points remain available', () => {
  assert.equal(isMutationOriginAllowed({ origin: 'https://erp.example.com', host: 'erp.example.com', hasSessionCookie: true }), true);
  assert.equal(isMutationOriginAllowed({ origin: 'https://evil.example', host: 'erp.example.com', hasSessionCookie: true }), false);
  assert.equal(isMutationOriginAllowed({ origin: 'not a url', host: 'erp.example.com', hasSessionCookie: true }), false);
  assert.equal(isMutationOriginAllowed({ origin: null, host: 'erp.example.com', hasSessionCookie: true }), false);
  assert.equal(isMutationOriginAllowed({ origin: null, host: 'erp.example.com', hasSessionCookie: false }), true);
  assert.match(readFileSync('src/proxy.ts', 'utf8'), /isMutationOriginAllowed\(\{ origin, host, hasSessionCookie \}\)/);
});

test('CSRF Host 校验忽略客户端伪造的 X-Forwarded-Host', () => {
  const headers = new Headers({ host: 'erp.example.com', 'x-forwarded-host': 'evil.example' });
  const host = mutationHostFromHeaders(headers);
  assert.equal(host, 'erp.example.com');
  assert.equal(isMutationOriginAllowed({ origin: 'https://evil.example', host, hasSessionCookie: true }), false);
  const proxy = readFileSync('src/proxy.ts', 'utf8');
  assert.match(proxy, /mutationHostFromHeaders\(request\.headers\)/);
  assert.doesNotMatch(proxy, /x-forwarded-host/);
});

test('Compose pins PostgreSQL session timezone to UTC and invite expiry uses explicit UTC wall time', () => {
  const compose = readFileSync('docker-compose.yaml', 'utf8');
  const invite = readFileSync('src/lib/registration-invite.ts', 'utf8');
  assert.match(compose, /command:\s*\["postgres", "-c", "timezone=UTC"\]/);
  assert.match(invite, /"expires_at" > \(now\(\) AT TIME ZONE 'UTC'\)/);
  assert.match(invite, /invite\.expiresAt\.getTime\(\) <= now\.getTime\(\)/);
});
