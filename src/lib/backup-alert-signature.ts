const encoder = new TextEncoder();

function decodeHex(value: string): Uint8Array {
  const bytes = new Uint8Array(value.length / 2);
  for (let index = 0; index < bytes.length; index += 1) bytes[index] = Number.parseInt(value.slice(index * 2, index * 2 + 2), 16);
  return bytes;
}

/** Verify a short-lived HMAC-signed request from the backup container (also usable in the Edge proxy). */
export async function verifyBackupAlertSignature(input: {
  secret: string;
  timestamp: string | null;
  nonce: string | null;
  body: string;
  signature: string | null;
  nowSeconds?: number;
}): Promise<boolean> {
  const { secret, timestamp, nonce, body, signature } = input;
  if (secret.length < 32 || !timestamp || !nonce || !signature || body.length > 4096) return false;
  if (!/^\d{10}$/.test(timestamp) || !/^[a-f0-9]{32}$/.test(nonce) || !/^[a-f0-9]{64}$/.test(signature)) return false;
  const signedAt = Number(timestamp);
  const now = input.nowSeconds ?? Math.floor(Date.now() / 1000);
  if (!Number.isSafeInteger(signedAt) || Math.abs(now - signedAt) > 60) return false;
  try {
    const key = await crypto.subtle.importKey('raw', encoder.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['verify']);
    const signatureBytes = decodeHex(signature);
    const messageBytes = encoder.encode(`${timestamp}.${nonce}.${body}`);
    return await crypto.subtle.verify('HMAC', key, signatureBytes.buffer as ArrayBuffer, messageBytes.buffer as ArrayBuffer);
  } catch {
    return false;
  }
}
