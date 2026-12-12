import { createHash, timingSafeEqual } from 'node:crypto';

export const MIN_PROXY_SHARED_SECRET_LENGTH = 24;
export const MAX_PROXY_SHARED_SECRET_LENGTH = 512;

export function isValidProxySharedSecret(secret: string): boolean {
  return secret.length >= MIN_PROXY_SHARED_SECRET_LENGTH
    && secret.length <= MAX_PROXY_SHARED_SECRET_LENGTH
    && secret === secret.trim()
    && !/[\u0000-\u001f\u007f]/.test(secret);
}

export function hashProxySharedSecret(secret: string): string {
  return createHash('sha256').update(secret, 'utf8').digest('hex');
}

export function isProxySharedSecretHash(value: unknown): value is string {
  return typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
}

export function verifyProxySharedSecret(presented: string | null | undefined, storedHash: string | null | undefined): boolean {
  if (!presented || !isValidProxySharedSecret(presented) || !isProxySharedSecretHash(storedHash)) return false;
  const actual = Buffer.from(hashProxySharedSecret(presented), 'hex');
  const expected = Buffer.from(storedHash, 'hex');
  return timingSafeEqual(actual, expected);
}
