import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { verifyBackupAlertSignature } from '../src/lib/backup-alert-signature';

const secret = 'a'.repeat(64);
const timestamp = '1764576000';
const nonce = '0123456789abcdef0123456789abcdef';
const body = JSON.stringify({ event: 'backup_failed', detail: 'disk full', runId: 'test-1' });
function sign(text: string, ts = timestamp, n = nonce) {
  return createHmac('sha256', secret).update(`${ts}.${n}.${text}`).digest('hex');
}

test('backup alert signature accepts a valid short-lived HMAC and rejects expiry, tampering and malformed headers', async () => {
  const now = Number(timestamp);
  const signature = sign(body);
  assert.equal(await verifyBackupAlertSignature({ secret, timestamp, nonce, body, signature, nowSeconds: now }), true);
  assert.equal(await verifyBackupAlertSignature({ secret, timestamp, nonce, body, signature, nowSeconds: now + 61 }), false);
  assert.equal(await verifyBackupAlertSignature({ secret, timestamp, nonce, body: `${body} `, signature, nowSeconds: now }), false);
  assert.equal(await verifyBackupAlertSignature({ secret, timestamp, nonce: 'bad', body, signature, nowSeconds: now }), false);
  assert.equal(await verifyBackupAlertSignature({ secret, timestamp, nonce, body, signature: '0'.repeat(64), nowSeconds: now }), false);
  assert.equal(await verifyBackupAlertSignature({ secret: 'short', timestamp, nonce, body, signature, nowSeconds: now }), false);
  assert.equal(await verifyBackupAlertSignature({ secret, timestamp, nonce, body: 'x'.repeat(4097), signature, nowSeconds: now }), false);
});

test('backup alert endpoint uses a unique database nonce rather than process-local replay memory', () => {
  const route = readFileSync('src/app/api/internal/backup-alert/route.ts', 'utf8');
  const schema = readFileSync('prisma/schema.prisma', 'utf8');
  assert.match(route, /publicPrisma\.backupAlertNonce\.create/);
  assert.match(route, /expiresAt: \{ lte: now \}/);
  assert.doesNotMatch(route, /consumedNonces/);
  assert.match(schema, /model BackupAlertNonce[\s\S]*?nonce\s+String\s+@id[\s\S]*?@@map\("backup_alert_nonces"\)/);
});

test('backup alert endpoint accepts disk_low only with bounded metrics after signature verification', () => {
  const route = readFileSync('src/app/api/internal/backup-alert/route.ts', 'utf8');
  assert.match(route, /data\.event !== 'backup_failed' && data\.event !== 'backup_sync_failed' && data\.event !== 'disk_low'/);
  assert.match(route, /Number\.isSafeInteger\(data\.availableKb\)/);
  assert.match(route, /Number\.isInteger\(data\.usedPercent\)/);
  assert.match(route, /Number\.isInteger\(data\.thresholdPercent\)/);
  assert.match(route, /Number\(data\.usedPercent\) < Number\(data\.thresholdPercent\)/);
  assert.match(route, /verifyBackupAlertSignature/);
});
