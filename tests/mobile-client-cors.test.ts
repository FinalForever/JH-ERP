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
