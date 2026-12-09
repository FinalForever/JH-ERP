import test from 'node:test';
import assert from 'node:assert/strict';
import {
  isTrustedMobilePreflight,
  isTrustedMobileRequest,
  MOBILE_APP_ORIGIN,
  MOBILE_IOS_CLIENT_ID,
  MOBILE_IOS_USER_AGENT_MARKER,
} from '../src/lib/mobile-client';

const actualMobileHeaders = () => new Headers({
  origin: MOBILE_APP_ORIGIN,
  'x-jh-client': MOBILE_IOS_CLIENT_ID,
  'user-agent': `Mozilla/5.0 ${MOBILE_IOS_USER_AGENT_MARKER}`,
});

const preflightHeaders = (overrides: Record<string, string> = {}) => new Headers({
  origin: MOBILE_APP_ORIGIN,
  'user-agent': `Mozilla/5.0 ${MOBILE_IOS_USER_AGENT_MARKER}`,
  'access-control-request-method': 'POST',
  'access-control-request-headers': 'authorization, content-type, x-jh-client',
  ...overrides,
});

test('actual iOS requests require exact Capacitor origin, X-JH-Client, and native user-agent marker', () => {
  assert.equal(isTrustedMobileRequest(actualMobileHeaders()), true);

  const wrongOrigin = actualMobileHeaders();
  wrongOrigin.set('origin', 'https://attacker.example');
  assert.equal(isTrustedMobileRequest(wrongOrigin), false);

  const wrongClient = actualMobileHeaders();
  wrongClient.set('x-jh-client', 'jh-mobile-ios/0.0.0');
  assert.equal(isTrustedMobileRequest(wrongClient), false);

  const wrongAgent = actualMobileHeaders();
  wrongAgent.set('user-agent', 'Mozilla/5.0 (iPhone)');
  assert.equal(isTrustedMobileRequest(wrongAgent), false);
});

test('preflight permits declared client identity without requiring a header value the browser cannot send', () => {
  const headers = preflightHeaders();
  assert.equal(headers.has('x-jh-client'), false);
  assert.equal(isTrustedMobilePreflight(headers), true);
});

test('preflight rejects wrong origin, missing client marker, unapproved methods, and unapproved headers', () => {
  assert.equal(isTrustedMobilePreflight(preflightHeaders({ origin: 'https://attacker.example' })), false);
  assert.equal(isTrustedMobilePreflight(preflightHeaders({ 'access-control-request-headers': 'authorization, content-type' })), false);
  assert.equal(isTrustedMobilePreflight(preflightHeaders({ 'access-control-request-method': 'TRACE' })), false);
  assert.equal(isTrustedMobilePreflight(preflightHeaders({ 'access-control-request-headers': 'x-jh-client, x-untrusted-header' })), false);
});

test('server mobile identity matches the version the bundled iOS App actually sends', async () => {
  const { readFileSync } = await import('node:fs');
  const path = await import('node:path');
  const root = process.cwd();
  const mobilePkg = JSON.parse(readFileSync(path.join(root, 'mobile/package.json'), 'utf8')) as { version: string };
  const capConfig = JSON.parse(readFileSync(path.join(root, 'mobile/capacitor.config.json'), 'utf8')) as { ios?: { appendUserAgent?: string } };
  const bridge = readFileSync(path.join(root, 'mobile/www/erp-mobile-bridge.js'), 'utf8');
  const bridgeVersion = /var APP_VERSION = '([^']+)'/.exec(bridge)?.[1];

  assert.equal(bridgeVersion, mobilePkg.version);
  assert.equal(MOBILE_IOS_CLIENT_ID, `jh-mobile-ios/${mobilePkg.version}`);
  assert.equal(capConfig.ios?.appendUserAgent, MOBILE_IOS_USER_AGENT_MARKER);
});

test('Android App: https://localhost origin + jh-mobile-android client + Android UA marker are trusted; platform pieces cannot be mixed', async () => {
  const mod = await import('../src/lib/mobile-client');
  const android = () => new Headers({
    origin: mod.MOBILE_ANDROID_ORIGIN,
    'x-jh-client': mod.MOBILE_ANDROID_CLIENT_ID,
    'user-agent': `Mozilla/5.0 (Linux; Android 14; wv) Chrome/130.0 Mobile Safari/537.36 ${mod.MOBILE_ANDROID_USER_AGENT_MARKER}`,
  });
  assert.equal(mod.MOBILE_ANDROID_ORIGIN, 'https://localhost');
  assert.equal(mod.trustedMobileClient(android())?.platform, 'android');
  assert.equal(mod.isTrustedMobileRequest(android()), true);
  // iOS 客户端标识配 Android Origin、Android 标识配 iOS Origin 均拒绝
  const mixed1 = android(); mixed1.set('x-jh-client', MOBILE_IOS_CLIENT_ID);
  assert.equal(mod.isTrustedMobileRequest(mixed1), false);
  const mixed2 = android(); mixed2.set('origin', MOBILE_APP_ORIGIN);
  assert.equal(mod.isTrustedMobileRequest(mixed2), false);
  const wrongVersion = android(); wrongVersion.set('x-jh-client', 'jh-mobile-android/0.0.0');
  assert.equal(mod.isTrustedMobileRequest(wrongVersion), false);
  // 预检：返回对应平台 Origin
  const pre = new Headers({
    origin: 'https://localhost',
    'user-agent': `Mozilla/5.0 ${mod.MOBILE_ANDROID_USER_AGENT_MARKER}`,
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'authorization, content-type, x-jh-client',
  });
  assert.equal(mod.trustedMobilePreflightClient(pre)?.origin, 'https://localhost');
  pre.set('user-agent', `Mozilla/5.0 ${MOBILE_IOS_USER_AGENT_MARKER}`);
  assert.equal(mod.trustedMobilePreflightClient(pre), null, 'iOS UA 不能借 Android Origin 通过预检');
  assert.equal(mod.isMobileClientId(mod.MOBILE_ANDROID_CLIENT_ID), true);
  assert.equal(mod.isMobileClientId('jh-mobile-android/0.0.0'), false);
});

test('proxy echoes the matched platform origin for CORS (not a fixed iOS origin)', async () => {
  const { readFileSync } = await import('node:fs');
  const proxy = readFileSync('src/proxy.ts', 'utf8');
  assert.match(proxy, /Access-Control-Allow-Origin', mobileClient\.origin/);
  assert.match(proxy, /Access-Control-Allow-Origin', preflightClient\.origin/);
  assert.doesNotMatch(proxy, /Access-Control-Allow-Origin', MOBILE_APP_ORIGIN/);
});

test('v2.1.38 最低兼容版本：设备恢复功能要求 App >= 2.1.38，过旧 App 升级提示且版本须与 UA 一致', async () => {
  const mod = await import('../src/lib/mobile-client');
  const ios = (version: string, uaVersion = version) => new Headers({
    origin: mod.MOBILE_IOS_ORIGIN,
    'x-jh-client': `jh-mobile-ios/${version}`,
    'user-agent': `Mozilla/5.0 JHERPMobile/${uaVersion} (iOS)`,
  });
  assert.equal(mod.MOBILE_APP_MIN_VERSION, '2.1.38');
  assert.equal(mod.isTrustedMobileRequest(ios('2.1.38')), true, '2.1.38 App 可连接 2.1.38 服务器');
  assert.equal(mod.isTrustedMobileRequest(ios(mod.MOBILE_APP_VERSION)), true);
  assert.equal(mod.isTrustedMobileRequest(ios('2.2.0')), true);
  assert.equal(mod.isTrustedMobileRequest(ios('2.1.37')), false);
  assert.equal(mod.isTrustedMobileRequest(ios('2.1.28')), false, '旧版没有管理员设备恢复界面');
  assert.equal(mod.outdatedMobileClient(ios('2.1.37'))?.version, '2.1.37');
  assert.equal(mod.outdatedMobileClient(ios('2.1.28'))?.version, '2.1.28');
  assert.equal(mod.outdatedMobileClient(ios('2.1.38')), null);
  assert.equal(mod.isTrustedMobileRequest(ios('2.1.39', '2.1.38')), false, 'X-JH-Client 与 UA 版本不一致拒绝');
  assert.equal(mod.isTrustedMobileRequest(ios('2.1.x')), false);
  assert.ok(mod.compareAppVersions('2.1.9', '2.1.15') < 0, '按数值而非字符串比较');
  assert.match(mod.mobileAppUpgradeMessage('2.1.37'), /请升级 App/);
  assert.equal(mod.isMobileClientId('jh-mobile-android/2.1.38'), true);
  assert.equal(mod.isMobileClientId('jh-mobile-android/2.1.37'), false);
  // 预检对过旧 App 也放行，实际请求才返回 426 升级提示
  const pre = new Headers({
    origin: mod.MOBILE_IOS_ORIGIN,
    'user-agent': 'Mozilla/5.0 JHERPMobile/2.1.14 (iOS)',
    'access-control-request-method': 'POST',
    'access-control-request-headers': 'content-type, x-jh-client',
  });
  assert.equal(mod.isTrustedMobilePreflight(pre), true);
});
