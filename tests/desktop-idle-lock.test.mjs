import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import test from 'node:test';
import {
  accountKey,
  hashPin,
  isValidPin,
  normalizeIdleMinutes,
  normalizeIdleLockConfig,
  verifyHelloAssertion,
  verifyHelloRegistration,
  verifyPin,
} from '../desktop/idle-lock.js';

const origin = 'https://erp.example.test';
const rpId = 'erp.example.test';
const challenge = crypto.randomBytes(32).toString('base64url');
const credentialId = crypto.randomBytes(24);
const pair = crypto.generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
const publicKey = pair.publicKey.export({ type: 'spki', format: 'der' });
const publicKeyB64 = publicKey.toString('base64url');
const hash = (value) => crypto.createHash('sha256').update(value).digest();

function clientData(type, challengeValue = challenge, originValue = origin) {
  return Buffer.from(JSON.stringify({ type, challenge: challengeValue, origin: originValue, crossOrigin: false })).toString('base64url');
}
// v2.1.93：注册认证数据尾部附带 COSE 公钥（attestedCredentialData），verifyHelloRegistration 会直接解析并核对。
function cborHead(major, value) {
  if (value < 24) return Buffer.from([(major << 5) | value]);
  if (value < 256) return Buffer.from([(major << 5) | 24, value]);
  const b = Buffer.alloc(3);
  b[0] = (major << 5) | 25;
  b.writeUInt16BE(value, 1);
  return b;
}
function cborInt(value) {
  return value >= 0 ? cborHead(0, value) : cborHead(1, -1 - value);
}
function cborBytes(buf) {
  return Buffer.concat([cborHead(2, buf.length), buf]);
}
function registrationCoseKey() {
  const jwk = pair.publicKey.export({ format: 'jwk' });
  const x = Buffer.from(jwk.x, 'base64url');
  const y = Buffer.from(jwk.y, 'base64url');
  return Buffer.concat([
    cborHead(5, 5),
    cborInt(1), cborInt(2),
    cborInt(3), cborInt(-7),
    cborInt(-1), cborInt(1),
    cborInt(-2), cborBytes(x),
    cborInt(-3), cborBytes(y),
  ]);
}
function registrationAuthenticatorData(coseKey = registrationCoseKey()) {
  const auth = Buffer.alloc(55 + credentialId.length + coseKey.length);
  hash(rpId).copy(auth, 0);
  auth[32] = 0x45; // UP + UV + AT
  auth.writeUInt32BE(0, 33);
  auth.writeUInt16BE(credentialId.length, 53);
  credentialId.copy(auth, 55);
  coseKey.copy(auth, 55 + credentialId.length);
  return auth.toString('base64url');
}
function assertionFor(nextCount = 1, overrides = {}) {
  const auth = Buffer.alloc(37);
  hash(rpId).copy(auth, 0);
  auth[32] = 0x05; // UP + UV
  auth.writeUInt32BE(nextCount, 33);
  const client = Buffer.from(JSON.stringify({
    type: 'webauthn.get',
    challenge: overrides.challenge || challenge,
    origin: overrides.origin || origin,
    crossOrigin: overrides.crossOrigin === true,
  }));
  const signedData = Buffer.concat([auth, hash(client)]);
  const signature = crypto.sign('sha256', signedData, pair.privateKey);
  return {
    rawId: credentialId.toString('base64url'),
    clientDataJSON: client.toString('base64url'),
    authenticatorData: auth.toString('base64url'),
    signature: signature.toString('base64url'),
  };
}

const registered = verifyHelloRegistration({
  rawId: credentialId.toString('base64url'),
  clientDataJSON: clientData('webauthn.create'),
  authenticatorData: registrationAuthenticatorData(),
  publicKey: publicKeyB64,
}, { challenge, origin, rpId });


test('idle-lock config bounds minutes and preserves no plaintext PIN', () => {
  assert.equal(normalizeIdleMinutes(1), 1);
  assert.equal(normalizeIdleMinutes(120), 120);
  assert.equal(normalizeIdleMinutes(0), 5);
  assert.equal(normalizeIdleMinutes(121), 5);
  assert.equal(isValidPin('1234'), true);
  assert.equal(isValidPin('123456789012'), true);
  assert.equal(isValidPin('123'), false);
  assert.equal(isValidPin('12a4'), false);
  const pin = hashPin('123456');
  assert.equal(verifyPin('123456', pin), true);
  assert.equal(verifyPin('000000', pin), false);
  assert.equal(verifyPin('123456', { ...pin, salt: 'broken' }), false);
  const config = normalizeIdleLockConfig({ enabled: true, idleMinutes: 10, pin, account: ' ACCT ', username: ' Alice ' });
  assert.equal(config.enabled, true);
  assert.equal(config.idleMinutes, 10);
  assert.equal(config.pin.hash, pin.hash);
  assert.equal('plaintext' in config.pin, false);
  assert.equal(config.account, 'ACCT');
  assert.equal(accountKey(' ACCT ', 'Alice'), 'acct:alice');
});

test('Windows Hello registration requires the expected origin, RP ID, UV and matching credential ID', () => {
  assert.equal(registered.credentialId, credentialId.toString('base64url'));
  assert.equal(registered.rpId, rpId);
  assert.equal(registered.origin, origin);
  assert.throws(() => verifyHelloRegistration({
    rawId: credentialId.toString('base64url'),
    clientDataJSON: clientData('webauthn.create', challenge, 'https://attacker.example'),
    authenticatorData: registrationAuthenticatorData(),
    publicKey: publicKeyB64,
  }, { challenge, origin, rpId }), /来源或挑战/);
  assert.throws(() => verifyHelloRegistration({
    rawId: crypto.randomBytes(24).toString('base64url'),
    clientDataJSON: clientData('webauthn.create'),
    authenticatorData: registrationAuthenticatorData(),
    publicKey: publicKeyB64,
  }, { challenge, origin, rpId }), /凭据 ID 不匹配/);
});

test('Windows Hello assertion verifies signature, one-time challenge, origin, RP ID and counter', () => {
  const assertion = assertionFor(1);
  assert.deepEqual(verifyHelloAssertion(assertion, registered, { challenge, origin, rpId }), { signCount: 1 });
  assert.throws(() => verifyHelloAssertion(assertionFor(1, { origin: 'https://attacker.example' }), registered, { challenge, origin, rpId }), /来源或挑战/);
  assert.throws(() => verifyHelloAssertion(assertionFor(1, { challenge: crypto.randomBytes(32).toString('base64url') }), registered, { challenge, origin, rpId }), /来源或挑战/);
  assert.throws(() => verifyHelloAssertion(assertionFor(1), registered, { challenge, origin, rpId: 'other.example' }), /RP ID 不匹配|绑定到其他服务器/);
  const stale = { ...registered, signCount: 4 };
  assert.throws(() => verifyHelloAssertion(assertionFor(2), stale, { challenge, origin, rpId }), /计数异常/);
  const changedSignature = assertionFor(1);
  changedSignature.signature = crypto.randomBytes(64).toString('base64url');
  assert.throws(() => verifyHelloAssertion(changedSignature, registered, { challenge, origin, rpId }), /签名验证失败/);
});

test('Windows idle-lock IPC stays behind trusted sender checks and DPAPI-encrypted storage', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const main = readFileSync(path.join(root, 'desktop/main.js'), 'utf8');
  const preload = readFileSync(path.join(root, 'desktop/preload.js'), 'utf8');
  const packageJson = readFileSync(path.join(root, 'desktop/package.json'), 'utf8');
  assert.match(main, /function persistIdleLockConfig\(next\)[\s\S]{0,500}safeStorage\.encryptString/);
  assert.match(main, /function verifyDesktopAccountPassword\(password\)[\s\S]{0,700}\/api\/auth\/desktop-unlock/);
  assert.match(main, /ipcMain\.handle\('desktop-idle-lock-unlock-password', async \(event, password\) => \{\s*assertTrusted\(event\)/);
  assert.match(main, /ipcMain\.handle\('desktop-idle-lock-unlock-pin', \(event, pin\) => \{\s*assertTrusted\(event\)/);
  assert.match(main, /ipcMain\.handle\('desktop-idle-lock-unlock-hello', \(event, input\) => \{\s*const details = trustedServerDetails\(event\)/);
  assert.match(main, /ipcMain\.handle\('desktop-idle-lock-register-hello', async \(event, input\) => \{\s*const details = trustedServerDetails\(event\)/);
  assert.match(preload, /desktop-idle-activity/);
  assert.match(packageJson, /"idle-lock\.js"/);
});

test('desktop unlock rejects missing sessions and binds password checks to the authenticated tenant/user', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const route = readFileSync(path.join(root, 'src/app/api/auth/desktop-unlock/route.ts'), 'utf8');
  // v2.1.94：鉴权失败响应也走 withNoStore
  assert.match(route, /const auth = await requireAuth\(\);\s*if \(auth\.error\) return withNoStore\(auth\.error\);/);
  const postBody = route.slice(route.indexOf('export async function POST'));
  assert.ok(postBody.indexOf('if (auth.error) return withNoStore(auth.error);') < postBody.indexOf('enforceAuthRateLimit'));
  const mismatchAt = route.indexOf('auth.user.tenantSchema !== tenant.schemaName');
  const lockoutAt = route.indexOf('checkLoginLockout(ip, lockKey)');
  const passwordAt = route.indexOf('verifyPassword(password, user.passwordHash)');
  assert.ok(mismatchAt >= 0 && mismatchAt < lockoutAt && lockoutAt < passwordAt);
  assert.match(route, /auth\.user\.username\.toLowerCase\(\) !== username\.toLowerCase\(\)/);
  assert.match(route, /if \(auth\.user\.isSuperAdmin \|\| !tenant \|\| !tenant\.isActive/);
  assert.match(route, /findTenantByAccount\(account\)/);
  assert.match(route, /if \(user\?\.isActive\) validPassword = await verifyPassword\(password, user\.passwordHash\)/);
  assert.match(route, /else await verifyPasswordForUnknownAccount\(password\)/);
  // v2.1.91：所有返回统一走 noStoreJson（禁缓存）
  assert.match(route, /return noStoreJson\(\{ verified: true \}\)/);
  assert.doesNotMatch(route, /NextResponse\.cookies|deviceSession\.create|new SignJWT/);
});

test('desktop unlock sends only the Electron session erp_session cookie to the validated same-origin server', () => {
  const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
  const main = readFileSync(path.join(root, 'desktop/main.js'), 'utf8');
  const fn = main.slice(main.indexOf('async function verifyDesktopAccountPassword'), main.indexOf('function startIdleLockTimer'));
  assert.match(fn, /server\.origin !== trustedOrigin/);
  assert.match(fn, /new URL\('\/api\/auth\/desktop-unlock', server\)/);
  assert.match(fn, /mainWindow\?\.webContents\?\.session/);
  assert.match(fn, /session\.cookies\.get\(\{ url: server\.origin, name: 'erp_session' \}\)/);
  assert.match(fn, /Origin: server\.origin/);
  assert.match(fn, /Cookie: `erp_session=\$\{sessionCookie\.value\}`/);
  assert.doesNotMatch(fn, /console\.(?:log|error|warn).*sessionCookie|console\.(?:log|error|warn).*Cookie/i);
});
