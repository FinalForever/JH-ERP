const crypto = require('node:crypto');

const MIN_IDLE_MINUTES = 1;
const MAX_IDLE_MINUTES = 120;
const PIN_SALT_BYTES = 16;
const PIN_HASH_BYTES = 32;
const PIN_SCRYPT_OPTIONS = { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 };

function normalizeIdleMinutes(value, fallback = 5) {
  const n = Number(value);
  if (!Number.isInteger(n) || n < MIN_IDLE_MINUTES || n > MAX_IDLE_MINUTES) return fallback;
  return n;
}

function isValidPin(value) {
  return typeof value === 'string' && /^\d{4,12}$/.test(value);
}

function hashPin(pin, salt = crypto.randomBytes(PIN_SALT_BYTES)) {
  if (!isValidPin(pin)) throw new Error('PIN 必须为 4–12 位数字');
  const saltBuffer = Buffer.isBuffer(salt) ? salt : Buffer.from(salt);
  if (saltBuffer.length < 16 || saltBuffer.length > 64) throw new Error('PIN 盐值无效');
  const hash = crypto.scryptSync(pin, saltBuffer, PIN_HASH_BYTES, PIN_SCRYPT_OPTIONS);
  return { salt: saltBuffer.toString('base64url'), hash: hash.toString('base64url') };
}

function verifyPin(pin, stored) {
  if (!isValidPin(pin) || !stored || typeof stored.salt !== 'string' || typeof stored.hash !== 'string') return false;
  try {
    const salt = decodeBase64Url(stored.salt, 64);
    const expected = decodeBase64Url(stored.hash, PIN_HASH_BYTES);
    if (salt.length < 16 || expected.length !== PIN_HASH_BYTES) return false;
    const actual = crypto.scryptSync(pin, salt, PIN_HASH_BYTES, PIN_SCRYPT_OPTIONS);
    return crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

function decodeBase64Url(value, maxBytes = 4096) {
  if (typeof value !== 'string' || value.length === 0 || value.length > Math.ceil(maxBytes * 4 / 3) + 4 || !/^[A-Za-z0-9_-]+$/.test(value)) {
    throw new Error('WebAuthn 数据格式无效');
  }
  const decoded = Buffer.from(value, 'base64url');
  if (decoded.length === 0 || decoded.length > maxBytes || decoded.toString('base64url') !== value) throw new Error('WebAuthn 数据格式无效');
  return decoded;
}

function encodeBase64Url(value) {
  return Buffer.from(value).toString('base64url');
}

function checkClientData(value, expected) {
  const clientDataBytes = decodeBase64Url(value, 16 * 1024);
  let clientData;
  try { clientData = JSON.parse(clientDataBytes.toString('utf8')); }
  catch { throw new Error('Windows Hello 响应数据无效'); }
  if (clientData.type !== expected.type || clientData.challenge !== expected.challenge || clientData.origin !== expected.origin || clientData.crossOrigin === true) {
    throw new Error('Windows Hello 来源或挑战验证失败');
  }
  return clientDataBytes;
}

function requireUserPresenceAndVerification(authenticatorData) {
  if (authenticatorData.length < 37) throw new Error('Windows Hello 验证数据不完整');
  const flags = authenticatorData[32];
  if ((flags & 0x01) === 0 || (flags & 0x04) === 0) throw new Error('Windows Hello 未完成用户验证');
  return authenticatorData.readUInt32BE(33);
}

function checkRpIdHash(authenticatorData, rpId) {
  const expected = crypto.createHash('sha256').update(rpId).digest();
  if (authenticatorData.length < 32 || !crypto.timingSafeEqual(authenticatorData.subarray(0, 32), expected)) {
    throw new Error('Windows Hello RP ID 不匹配');
  }
}

function importPublicKey(spkiBytes) {
  const key = crypto.createPublicKey({ key: spkiBytes, format: 'der', type: 'spki' });
  if (key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve !== 'prime256v1') throw new Error('Windows Hello 椭圆曲线不受支持');
  if (key.asymmetricKeyType === 'rsa' && Number(key.asymmetricKeyDetails?.modulusLength || 0) < 2048) throw new Error('Windows Hello RSA 密钥强度不足');
  if (!['ec', 'rsa'].includes(key.asymmetricKeyType)) throw new Error('Windows Hello 公钥类型不受支持');
  return key;
}

/**
 * Register the platform credential as a device-local unlock factor.
 * The Electron main process is the relying party for this local privacy lock:
 * it generates a one-time challenge and validates the exact trusted server
 * origin/RP ID before storing only the public key in DPAPI-protected config.
 */
function verifyHelloRegistration(input, expected) {
  const clientDataBytes = checkClientData(input?.clientDataJSON, {
    type: 'webauthn.create', challenge: expected.challenge, origin: expected.origin,
  });
  const authenticatorData = decodeBase64Url(input.authenticatorData, 16 * 1024);
  const rawId = decodeBase64Url(input.rawId, 2048);
  const spkiBytes = decodeBase64Url(input.publicKey, 4096);
  checkRpIdHash(authenticatorData, expected.rpId);
  const signCount = requireUserPresenceAndVerification(authenticatorData);
  if ((authenticatorData[32] & 0x40) === 0 || authenticatorData.length < 55) throw new Error('Windows Hello 未返回平台凭据注册数据');
  const credentialLength = authenticatorData.readUInt16BE(53);
  if (credentialLength < 16 || credentialLength > 1024 || 55 + credentialLength > authenticatorData.length) throw new Error('Windows Hello 凭据 ID 无效');
  const attestedCredentialId = authenticatorData.subarray(55, 55 + credentialLength);
  if (rawId.length !== credentialLength || !crypto.timingSafeEqual(rawId, attestedCredentialId)) throw new Error('Windows Hello 凭据 ID 不匹配');
  const key = importPublicKey(spkiBytes);
  const publicKey = key.export({ format: 'der', type: 'spki' });
  // Keep this field available to make the consumed registration context explicit;
  // the authenticator's public key is independently checked on every assertion.
  void clientDataBytes;
  return {
    credentialId: encodeBase64Url(rawId),
    publicKey: encodeBase64Url(publicKey),
    rpId: expected.rpId,
    origin: expected.origin,
    signCount,
    algorithm: key.asymmetricKeyType === 'ec' ? -7 : -257,
  };
}

function verifyHelloAssertion(input, credential, expected) {
  const clientDataBytes = checkClientData(input?.clientDataJSON, {
    type: 'webauthn.get', challenge: expected.challenge, origin: credential.origin,
  });
  const rawId = decodeBase64Url(input.rawId, 2048);
  if (encodeBase64Url(rawId) !== credential.credentialId) throw new Error('Windows Hello 凭据不匹配');
  if (credential.origin !== expected.origin || credential.rpId !== expected.rpId) throw new Error('Windows Hello 已绑定到其他服务器，请重新设置');
  const authenticatorData = decodeBase64Url(input.authenticatorData, 16 * 1024);
  const signature = decodeBase64Url(input.signature, 4096);
  checkRpIdHash(authenticatorData, credential.rpId);
  const signCount = requireUserPresenceAndVerification(authenticatorData);
  if (credential.signCount > 0 && signCount > 0 && signCount <= credential.signCount) throw new Error('Windows Hello 凭据计数异常');
  const clientDataHash = crypto.createHash('sha256').update(clientDataBytes).digest();
  const signedData = Buffer.concat([authenticatorData, clientDataHash]);
  const publicKey = importPublicKey(decodeBase64Url(credential.publicKey, 4096));
  if (!crypto.verify('sha256', signedData, publicKey, signature)) throw new Error('Windows Hello 签名验证失败');
  return { signCount };
}

function normalizeIdleLockConfig(value) {
  const input = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
  const config = {
    enabled: input.enabled === true,
    idleMinutes: normalizeIdleMinutes(input.idleMinutes, 5),
    pin: null,
    helloCredential: null,
    account: typeof input.account === 'string' ? input.account.trim().slice(0, 80) : '',
    username: typeof input.username === 'string' ? input.username.trim().slice(0, 50) : '',
    // v2.1.93：锁定态与 PIN 失败计数原本明文存在 electron-store 里，改目录下的 JSON 就能把
    // 「已锁定」改回 false、把失败次数清零。现在它们随配置一起进 safeStorage 加密区。
    // 数值超出合理范围（被篡改/损坏）时按「没锁、没失败」处理，但锁定字段本身只认 true。
    locked: input.locked === true,
    pinFailures: Number.isInteger(input.pinFailures) && input.pinFailures >= 0 && input.pinFailures < 100 ? input.pinFailures : 0,
    pinLockUntil: Number.isFinite(Number(input.pinLockUntil)) && Number(input.pinLockUntil) > 0 && Number(input.pinLockUntil) < Date.now() + 24 * 3600_000
      ? Math.floor(Number(input.pinLockUntil))
      : 0,
  };
  if (input.pin && typeof input.pin.salt === 'string' && typeof input.pin.hash === 'string') {
    try {
      const salt = decodeBase64Url(input.pin.salt, 64);
      const hash = decodeBase64Url(input.pin.hash, PIN_HASH_BYTES);
      if (salt.length >= 16 && hash.length === PIN_HASH_BYTES) config.pin = { salt: encodeBase64Url(salt), hash: encodeBase64Url(hash) };
    } catch { /* Corrupt PIN material is discarded rather than trusted. */ }
  }
  if (input.helloCredential && typeof input.helloCredential === 'object') {
    const c = input.helloCredential;
    try {
      if (typeof c.credentialId === 'string' && typeof c.publicKey === 'string' && typeof c.rpId === 'string' && typeof c.origin === 'string') {
        decodeBase64Url(c.credentialId, 2048);
        importPublicKey(decodeBase64Url(c.publicKey, 4096));
        const origin = new URL(c.origin);
        if (origin.origin === c.origin && /^[A-Za-z0-9.-]{1,253}$/.test(c.rpId)) {
          config.helloCredential = {
            credentialId: c.credentialId,
            publicKey: c.publicKey,
            rpId: c.rpId,
            origin: c.origin,
            signCount: Number.isInteger(c.signCount) && c.signCount >= 0 ? c.signCount : 0,
            algorithm: c.algorithm === -257 ? -257 : -7,
            accountKey: typeof c.accountKey === 'string' ? c.accountKey.slice(0, 140) : '',
          };
        }
      }
    } catch { /* Corrupt or unsupported credentials are discarded. */ }
  }
  return config;
}

function accountKey(account, username) {
  return `${String(account || '').trim().toLowerCase()}:${String(username || '').trim().toLowerCase()}`;
}

module.exports = {
  MIN_IDLE_MINUTES,
  MAX_IDLE_MINUTES,
  normalizeIdleMinutes,
  normalizeIdleLockConfig,
  isValidPin,
  hashPin,
  verifyPin,
  decodeBase64Url,
  encodeBase64Url,
  verifyHelloRegistration,
  verifyHelloAssertion,
  accountKey,
};
