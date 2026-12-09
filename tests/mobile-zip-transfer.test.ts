import assert from 'node:assert/strict';
import test from 'node:test';
import {
  MAX_LEGACY_MOBILE_FILE_BYTES,
  MAX_MOBILE_ZIP_CHUNK_BYTES,
  shareZipBlobWithMobileBridge,
  type ErpMobileBridge,
} from '../src/lib/mobile-bridge';

type BeginZipPayload = Parameters<NonNullable<ErpMobileBridge['beginShareZipTransfer']>>[0];
type AppendZipPayload = Parameters<NonNullable<ErpMobileBridge['appendShareZipChunk']>>[0];
type CompleteZipPayload = Parameters<NonNullable<ErpMobileBridge['completeShareZipTransfer']>>[0];
type CancelZipPayload = Parameters<NonNullable<ErpMobileBridge['cancelShareZipTransfer']>>[0];
type ShareFilePayload = Parameters<ErpMobileBridge['shareFile']>[0];

function fakeLargeBlob(size: number): Blob & { ranges: Array<[number, number]> } {
  const ranges: Array<[number, number]> = [];
  const blob = {
    size,
    ranges,
    slice(start: number, end: number) {
      ranges.push([start, end]);
      const length = end - start;
      const bytes = new Uint8Array(length);
      bytes.fill(Math.floor(start / MAX_MOBILE_ZIP_CHUNK_BYTES) + 1);
      return { size: length, arrayBuffer: async () => bytes.buffer };
    },
  };
  return blob as unknown as Blob & { ranges: Array<[number, number]> };
}

test('mobile ZIP >64 MiB transfers sequential 1 MiB Base64 chunks and preserves final boundary', async () => {
  const size = MAX_LEGACY_MOBILE_FILE_BYTES + 5;
  const blob = fakeLargeBlob(size);
  const sequences: number[] = [];
  const decodedLengths: number[] = [];
  const decodedFirstBytes: number[] = [];
  const completeCalls: Array<{ totalBytes: number; chunkCount: number }> = [];
  const bridge = {
    beginShareZipTransfer: async (payload: BeginZipPayload) => ({ ok: true, transferId: `transfer-${payload.expectedBytes}` }),
    appendShareZipChunk: async (payload: AppendZipPayload) => {
      sequences.push(payload.sequence);
      const bytes = Buffer.from(payload.base64, 'base64');
      decodedLengths.push(bytes.length);
      decodedFirstBytes.push(bytes[0]);
      return { ok: true };
    },
    completeShareZipTransfer: async (payload: CompleteZipPayload) => { completeCalls.push(payload); return { ok: true }; },
    cancelShareZipTransfer: async () => ({ ok: true }),
  } as unknown as ErpMobileBridge;

  const result = await shareZipBlobWithMobileBridge(blob, 'sales.zip', 'sales.zip', bridge);
  const chunkCount = Math.ceil(size / MAX_MOBILE_ZIP_CHUNK_BYTES);
  assert.deepEqual(result, { ok: true });
  assert.equal(blob.ranges.length, chunkCount);
  assert.deepEqual(blob.ranges[0], [0, MAX_MOBILE_ZIP_CHUNK_BYTES]);
  assert.deepEqual(blob.ranges.at(-1), [MAX_MOBILE_ZIP_CHUNK_BYTES * (chunkCount - 1), size]);
  assert.deepEqual(sequences, Array.from({ length: chunkCount }, (_, index) => index));
  assert.equal(decodedLengths.reduce((sum, length) => sum + length, 0), size);
  assert.equal(decodedLengths.at(-1), 5);
  assert.equal(decodedFirstBytes[0], 1);
  assert.equal(decodedFirstBytes.at(-1), chunkCount);
  assert.deepEqual(completeCalls, [{ transferId: `transfer-${size}`, totalBytes: size, chunkCount }]);
});

test('mobile ZIP append and completion failures cancel the native temp session', async () => {
  const size = MAX_LEGACY_MOBILE_FILE_BYTES + 5;
  const blob = fakeLargeBlob(size);
  const cancelled: string[] = [];
  const bridge = {
    beginShareZipTransfer: async () => ({ ok: true, transferId: 'append-failed' }),
    appendShareZipChunk: async (payload: AppendZipPayload) => payload.sequence === 0 ? { ok: true } : { ok: false, error: 'write failed' },
    completeShareZipTransfer: async () => ({ ok: true }),
    cancelShareZipTransfer: async (payload: CancelZipPayload) => { cancelled.push(payload.transferId); return { ok: true }; },
  } as unknown as ErpMobileBridge;
  const result = await shareZipBlobWithMobileBridge(blob, 'sales.zip', 'sales.zip', bridge);
  assert.deepEqual(result, { ok: false, error: 'write failed' });
  assert.deepEqual(cancelled, ['append-failed']);

  cancelled.length = 0;
  const completeFailureBridge = {
    beginShareZipTransfer: async () => ({ ok: true, transferId: 'complete-failed' }),
    appendShareZipChunk: async () => ({ ok: true }),
    completeShareZipTransfer: async () => ({ ok: false, error: 'archive validation failed' }),
    cancelShareZipTransfer: async (payload: CancelZipPayload) => { cancelled.push(payload.transferId); return { ok: true }; },
  } as unknown as ErpMobileBridge;
  const completeResult = await shareZipBlobWithMobileBridge(blob, 'sales.zip', 'sales.zip', completeFailureBridge);
  assert.deepEqual(completeResult, { ok: false, error: 'archive validation failed' });
  assert.deepEqual(cancelled, ['complete-failed']);
});

test('keeps the legacy <=64 MiB whole-file bridge and clearly rejects oversized ZIPs from old clients', async () => {
  const shared: unknown[] = [];
  const bridge = {
    shareFile: async (payload: ShareFilePayload) => { shared.push(payload); return { ok: true }; },
  } as unknown as ErpMobileBridge;
  const legacyBlob = {
    size: MAX_LEGACY_MOBILE_FILE_BYTES,
    arrayBuffer: async () => Uint8Array.from([0x50, 0x4b, 0x03, 0x04]).buffer,
  } as unknown as Blob;
  assert.deepEqual(await shareZipBlobWithMobileBridge(legacyBlob, 'old.zip', 'old.zip', bridge), { ok: true });
  assert.equal(shared.length, 1);
  assert.equal((shared[0] as { mimeType: string }).mimeType, 'application/zip');

  const oversized = fakeLargeBlob(MAX_LEGACY_MOBILE_FILE_BYTES + 1);
  const result = await shareZipBlobWithMobileBridge(oversized, 'large.zip', 'large.zip', bridge);
  assert.equal(result.ok, false);
  assert.match(result.error || '', /升级到 v2\.1\.52/);
});
