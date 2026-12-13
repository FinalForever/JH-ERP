import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createMemoryRateLimitStores, getApiRateLimitKey } from '../src/lib/rate-limit-memory';

const proxySource = readFileSync('src/proxy.ts', 'utf8');

test('普通 API 在 jwtVerify 成功后才构造主体桶，未验证请求固定使用可信 IP', () => {
  const verify = proxySource.indexOf('await jwtVerify(token');
  const subjectBucket = proxySource.indexOf('getApiRateLimitKey(payload, access.clientIp)');
  assert.ok(verify >= 0 && subjectBucket > verify, '主体桶必须位于 JWT 验签之后');
  assert.match(proxySource, /if \(!memoryLimiters\.api\.hit\(`api:\$\{access\.clientIp\}`/);
  assert.match(proxySource, /catch \{[\s\S]*?memoryLimiters\.api\.hit\(`api:\$\{access\.clientIp\}`/);
  assert.doesNotMatch(proxySource, /payload\.sub/);
  assert.doesNotMatch(proxySource, /cookies\.get\('erp_session'\)[\s\S]{0,100}(?:bucket|slice\(-24\))/);
});

test('轮换伪造 Cookie 不影响未登录桶键：没有 Cookie 派生桶键逻辑', () => {
  assert.doesNotMatch(proxySource, /sessionBucket/);
  assert.doesNotMatch(proxySource, /token\.slice\(-24\)/);
  assert.match(proxySource, /memoryLimiters\.api\.hit\(`api:\$\{access\.clientIp\}`/);
});

test('认证快速拒绝 Map 不会被普通 API 高基数请求逐出', () => {
  const stores = createMemoryRateLimitStores(2);
  assert.equal(stores.auth.hit('auth:192.0.2.1', 1, 60_000, 0), true);
  assert.equal(stores.api.hit('api:fake-cookie-a', 1, 60_000, 0), true);
  assert.equal(stores.api.hit('api:fake-cookie-b', 1, 60_000, 0), true);
  assert.equal(stores.api.hit('api:fake-cookie-c', 1, 60_000, 0), true);
  assert.equal(stores.auth.hit('auth:192.0.2.1', 1, 60_000, 1), false);
  assert.equal(stores.auth.size(), 1);
});

test('已验证 JWT 按租户与用户身份生成稳定 API 桶键', () => {
  const verify = proxySource.indexOf('await jwtVerify(token');
  const subject = proxySource.indexOf('getApiRateLimitKey(payload, access.clientIp)');
  const hit = proxySource.indexOf('memoryLimiters.api.hit(key, API_RATE_LIMIT.limit', subject);
  assert.ok(subject > verify && hit > subject);
  assert.equal(getApiRateLimitKey({ tenantSchema: 'jh_t_shop_a1b2c3', userId: 'user-1' }, '192.0.2.1'), 'api:u:jh_t_shop_a1b2c3:user-1');
  assert.notEqual(getApiRateLimitKey({ tenantSchema: 'jh_t_shop_a1b2c3', userId: 'user-1' }, '192.0.2.1'), getApiRateLimitKey({ tenantSchema: 'jh_t_shop_a1b2c3', userId: 'user-2' }, '192.0.2.1'));
  assert.notEqual(getApiRateLimitKey({ tenantSchema: 'jh_t_shop_a1b2c3', userId: 'user-1' }, '192.0.2.1'), getApiRateLimitKey({ tenantSchema: 'jh_t_shop_d4e5f6', userId: 'user-1' }, '192.0.2.1'));
  assert.equal(getApiRateLimitKey({ userId: 'user-1' }, '192.0.2.1'), 'api:192.0.2.1');
});
