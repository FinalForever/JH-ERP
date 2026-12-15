import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { NextResponse } from 'next/server';
import test from 'node:test';
import { browserDeviceSessionCookieName, setBrowserDeviceSessionCookie } from '../src/lib/auth';
import { isValidDeviceSessionId } from '../src/lib/device-sessions';

test('浏览器设备 Cookie 名称按账套和用户隔离，且不暴露原始身份字段', () => {
  const first = browserDeviceSessionCookieName('jh_t_shop_abc123', 'user-1');
  assert.match(first, /^erp_browser_device_[a-f0-9]{64}$/);
  assert.notEqual(first, browserDeviceSessionCookieName('jh_t_other_abc123', 'user-1'));
  assert.notEqual(first, browserDeviceSessionCookieName('jh_t_shop_abc123', 'user-2'));
  assert.equal(first.includes('shop'), false);
  assert.equal(first.includes('user-1'), false);
});

test('设备会话标识只接受 UUID，拒绝注入式或格式错误的 Cookie 值', () => {
  assert.equal(isValidDeviceSessionId('d9428888-122b-4c2a-9f2b-8c21e2fbd7a1'), true);
  for (const value of [undefined, null, '', 'not-a-uuid', '1'.repeat(36), 'd9428888-122b-4c2a-9f2b-8c21e2fbd7aZ']) {
    assert.equal(isValidDeviceSessionId(value), false, String(value));
  }
});

test('浏览器设备 Cookie 为 HttpOnly 持久 Cookie，值为服务端生成的会话 UUID', async () => {
  const response = NextResponse.json({});
  const tenantSchema = 'jh_t_shop_abc123';
  const userId = 'user-1';
  const sessionId = 'd9428888-122b-4c2a-9f2b-8c21e2fbd7a1';
  const cookieName = browserDeviceSessionCookieName(tenantSchema, userId);

  await setBrowserDeviceSessionCookie(response, tenantSchema, userId, sessionId);

  assert.equal(response.cookies.get(cookieName)?.value, sessionId);
  const setCookie = response.headers.get('set-cookie') || '';
  assert.match(setCookie, /HttpOnly/i);
  assert.match(setCookie, /SameSite=Lax/i);
  assert.match(setCookie, /Max-Age=31536000/i);
});

test('重登复用只更新同用户、同类型且未撤销的会话，并续期活动时间', () => {
  const source = readFileSync('src/lib/device-sessions.ts', 'utf8');
  assert.match(source, /isValidDeviceSessionId\(browserDeviceSessionId\)\s*\? browserDeviceSessionId : null/);
  // v2.1.90：只复用仍在有效期内的会话（过期的必须重新走并发设备上限检查）
  assert.match(source, /where: \{ id: reusableId, userId, deviceType, revokedAt: null, expiresAt: \{ gt: now \} \}/);
  assert.match(source, /lastSeenAt: now,\s*expiresAt: new Date\(now\.getTime\(\) \+ 12 \* 60 \* 60 \* 1000\)/);
  assert.match(source, /if \(reused\.count === 1\) return \{ id: reusableId, deviceType/);
});

test('业务登录读取并回写浏览器设备 Cookie，可信移动 App 登录仍不复用该标识', () => {
  const route = readFileSync('src/app/api/auth/login/route.ts', 'utf8');
  assert.match(route, /const browserDeviceSessionId = isMobileAppLogin \? null : req\.cookies\.get\(browserDeviceCookieName\)\?\.value/);
  assert.match(route, /createTenantDeviceSession\(tenant\.schemaName, user\.id, req, browserDeviceSessionId\)/);
  assert.match(route, /if \(!isMobileAppLogin\) \{\s*await setBrowserDeviceSessionCookie\(res, tenant\.schemaName, user\.id, deviceSession\.id\)/);
});
