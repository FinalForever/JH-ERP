import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildContentSecurityPolicy,
  createCspNonce,
  isValidCspNonce,
} from '../src/lib/csp-policy';

function directive(policy: string, name: string): string {
  return policy.split('; ').find((part) => part.startsWith(`${name} `)) || '';
}

test('request nonces are valid and freshly generated', () => {
  const first = createCspNonce();
  const second = createCspNonce();
  assert.ok(isValidCspNonce(first));
  assert.ok(isValidCspNonce(second));
  assert.notEqual(first, second);
  assert.equal(isValidCspNonce("bad'; script-src *"), false);
});

test('production CSP authorizes scripts only by nonce or same origin', () => {
  const nonce = 'Y3VlLXNlY3VyZS1ub25jZS0xMjM0';
  const policy = buildContentSecurityPolicy(nonce);
  const scriptSrc = directive(policy, 'script-src');
  const styleSrc = directive(policy, 'style-src');

  // v1.52：nonce 是 base64，可能含 + / 等正则元字符，改为字面量包含判断（原写法约每几次随机失败一次）
  assert.ok(scriptSrc.includes(`'nonce-${nonce}'`));
  assert.doesNotMatch(scriptSrc, /unsafe-inline/);
  assert.doesNotMatch(styleSrc, /unsafe-inline/);
  assert.match(directive(policy, 'style-src-attr'), /'none'/);
  assert.doesNotMatch(policy, /style-src-attr[^;]*unsafe-inline/);
  assert.match(directive(policy, 'object-src'), /'none'/);
  assert.match(directive(policy, 'frame-ancestors'), /'none'/);
  assert.throws(() => buildContentSecurityPolicy('bad; script-src *'));
});

test('development CSP permits eval but still requires a nonce for inline scripts', () => {
  const nonce = createCspNonce();
  const scriptSrc = directive(buildContentSecurityPolicy(nonce, true), 'script-src');
  assert.match(scriptSrc, /'unsafe-eval'/);
  // v1.52：nonce 是 base64，可能含 + / 等正则元字符，改为字面量包含判断（原写法约每几次随机失败一次）
  assert.ok(scriptSrc.includes(`'nonce-${nonce}'`));
  assert.doesNotMatch(scriptSrc, /unsafe-inline/);
});
