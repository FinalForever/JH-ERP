import assert from 'node:assert/strict';
import test from 'node:test';
import { evaluateAccess, ipInCidrs, normalizeIp, parseCidrList, resolveCookieSecure } from '../src/lib/access-guard';
import { customerPriceVariantKey, toBaseUnitPrice } from '../src/lib/customer-price';
import { isInternalError, safeErrorMessage } from '../src/lib/api-error';

const SECRET = 'x'.repeat(30);
const env = { NODE_ENV: 'production', HTTP_ALLOWED_CIDRS: '192.168.1.0/24,100.64.0.0/10,fd00::/8' };
const h = (o: Record<string, string>) => new Headers(o);

test('v1.37 CIDR 解析与匹配：IPv4、IPv4-mapped IPv6、IPv6 ULA', () => {
  const cidrs = parseCidrList(env.HTTP_ALLOWED_CIDRS);
  assert.equal(ipInCidrs('192.168.1.20', cidrs), true);
  assert.equal(ipInCidrs('::ffff:192.168.1.20', cidrs), true);
  assert.equal(ipInCidrs('192.168.2.20', cidrs), false);
  assert.equal(ipInCidrs('100.101.1.2', cidrs), true);
  assert.equal(ipInCidrs('fd7a:115c:a1e0::1', cidrs), true);
  assert.equal(ipInCidrs('2001:db8::1', cidrs), false);
  assert.equal(ipInCidrs('127.0.0.1', parseCidrList(undefined)), false, '默认白名单不含本机');
  assert.equal(ipInCidrs('172.17.0.1', parseCidrList(undefined)), false, '默认白名单不含 Docker 网段');
  assert.equal(normalizeIp('[::1]'), '::1');
});

test('v1.37 来源守卫：白名单内网 http 放行，公网 http 拒绝，伪造转发头无效', () => {
  assert.equal(evaluateAccess(h({ 'x-jh-peer': '192.168.1.8' }), env).allowed, true);
  const pub = evaluateAccess(h({ 'x-jh-peer': '203.0.113.9', 'x-forwarded-for': '192.168.1.8', 'x-real-ip': '192.168.1.8' }), env);
  assert.equal(pub.allowed, false);
  assert.equal(pub.https, false);
  // frp 误配成明文转发：来源是本机/Docker 网关，同样拒绝
  assert.equal(evaluateAccess(h({ 'x-jh-peer': '127.0.0.1' }), env).allowed, false);
  assert.equal(evaluateAccess(h({ 'x-jh-peer': '172.17.0.1' }), env).allowed, false);
  // 生产环境缺少 peer（未经 peer-stamp 启动）拒绝
  assert.equal(evaluateAccess(h({}), env).allowed, false);
});

test('v1.37 来源守卫：携带正确共享密钥的 frpc 转发视为 HTTPS；错误或过短密钥无效', () => {
  const ok = evaluateAccess(h({ 'x-jh-peer': '172.17.0.1', 'x-jh-proxy-secret': SECRET, 'x-forwarded-for': '1.2.3.4, 198.51.100.7' }), env, true);
  assert.deepEqual([ok.allowed, ok.https, ok.clientIp], [true, true, '198.51.100.7']);
  const spoofedRealIp = evaluateAccess(h({
    'x-jh-peer': '172.17.0.1',
    'x-jh-proxy-secret': SECRET,
    'x-forwarded-for': '192.168.1.8, 198.51.100.7',
    'x-real-ip': '192.168.1.8',
  }), env, true);
  assert.equal(spoofedRealIp.clientIp, '198.51.100.7', '只取可信代理链最右侧地址');
  const onlyRealIp = evaluateAccess(h({ 'x-jh-peer': '172.17.0.1', 'x-jh-proxy-secret': SECRET, 'x-real-ip': '192.168.1.8' }), env, true);
  assert.equal(onlyRealIp.clientIp, 'untrusted-peer', '不能在没有X-Forwarded-For时回退到X-Real-IP');
  assert.equal(evaluateAccess(h({ 'x-jh-peer': '172.17.0.1', 'x-jh-proxy-secret': SECRET + 'y' }), env).allowed, false);
  assert.equal(evaluateAccess(h({ 'x-jh-peer': '172.17.0.1', 'x-jh-proxy-secret': 'short' }), env).allowed, false);
});

test('未认证的转发头不能进入信任链，只有已验证的共享密钥结果可认证代理', () => {
  const noSecret = { ...env };
  const first = evaluateAccess(h({ 'x-jh-peer': '172.17.0.1', 'x-forwarded-for': '198.51.100.10' }), noSecret);
  const second = evaluateAccess(h({ 'x-jh-peer': '172.17.0.1', 'x-forwarded-for': '198.51.100.11', 'x-real-ip': '203.0.113.11' }), noSecret);
  assert.equal(first.clientIp, '172.17.0.1');
  assert.equal(second.clientIp, first.clientIp, '伪造 XFF/X-Real-IP 必须落到同一个真实 peer 桶');

  const headerAloneIsNotAuthentication = evaluateAccess(
    h({ 'x-jh-peer': '172.17.0.1', 'x-jh-proxy-secret': SECRET, 'x-forwarded-for': '198.51.100.12' }), noSecret,
  );
  assert.equal(headerAloneIsNotAuthentication.allowed, false, '仅有请求头但未验证摘要时不能放行');
  const authenticated = evaluateAccess(
    h({ 'x-jh-peer': '172.17.0.1', 'x-jh-proxy-secret': SECRET, 'x-forwarded-for': '198.51.100.12' }), noSecret, true,
  );
  assert.equal(authenticated.clientIp, '198.51.100.12');
});

test('v1.37 COOKIE_SECURE：auto 跟随 HTTPS，true/false 强制', () => {
  assert.equal(resolveCookieSecure('1', 'auto'), true);
  assert.equal(resolveCookieSecure('0', 'auto'), false);
  assert.equal(resolveCookieSecure('0', undefined), false);
  assert.equal(resolveCookieSecure('0', 'true'), true);
  assert.equal(resolveCookieSecure('1', 'false'), false);
});

test('v1.37 客户历史价：按规格分键，价格折算为每基本单位', () => {
  assert.equal(customerPriceVariantKey(null), '');
  assert.equal(customerPriceVariantKey('v1'), 'v1');
  assert.equal(toBaseUnitPrice(120, 12), 10);
  assert.equal(toBaseUnitPrice(100, 12), 8.3333);
  assert.equal(Math.round(toBaseUnitPrice(100, 12) * 12 * 100) / 100, 100);
  assert.equal(toBaseUnitPrice(5, 0), 5);
});

test('v1.37 接口错误：业务提示原样返回，Prisma/命令输出只给通用文案', () => {
  assert.equal(safeErrorMessage(new Error('商品库存不足'), '失败'), '商品库存不足');
  assert.equal(isInternalError(new Error('Command failed: node prisma db push')), true);
  assert.equal(isInternalError(new Error('Invalid `prisma.customer.create()` invocation')), true);
  assert.equal(isInternalError('oops'), true);
  const origError = console.error;
  console.error = () => {};
  try {
    assert.equal(safeErrorMessage(new Error('duplicate key value violates unique constraint "x"'), '保存失败'), '保存失败');
  } finally {
    console.error = origError;
  }
});
