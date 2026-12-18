import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const require = createRequire(import.meta.url);
const { transferZipBytesInChunks } = require('../desktop/zip-transfer.js');

test('Electron package includes the preload ZIP transfer helper', () => {
  const manifest = require('../desktop/package.json');
  const preload = readFileSync(new URL('../desktop/preload.js', import.meta.url), 'utf8');
  assert.ok(manifest.build.files.includes('zip-transfer.js'));
  assert.doesNotMatch(preload, /require\(['"]\.\//, 'sandbox: true preload must not require relative local modules');
  assert.match(preload, /async function transferZipBytesInChunks\(/);
  assert.match(preload, /saveImageZipBytesChunked:/);
});

test('sends a ZIP as sequential chunks with exact first, middle, and final boundaries', async () => {
  const source = Uint8Array.from({ length: 11 }, (_, index) => index + 1);
  const events = [];
  const transport = {
    async begin(payload) { events.push(['begin', payload]); return { ok: true, transferId: 'test-transfer' }; },
    async append(payload) { events.push(['append', payload]); return { ok: true }; },
    async finish(payload) { events.push(['finish', payload]); return { ok: true, filePath: '/tmp/test.zip' }; },
    async abort(payload) { events.push(['abort', payload]); return { ok: true }; },
  };

  const result = await transferZipBytesInChunks({ filename: 'sales.zip', bytes: source }, transport, 4);
  assert.deepEqual(result, { ok: true, filePath: '/tmp/test.zip' });
  assert.deepEqual(events.map(([name]) => name), ['begin', 'append', 'append', 'append', 'finish']);
  assert.deepEqual(events[0][1], { filename: 'sales.zip', totalBytes: 11 });
  assert.deepEqual(events.slice(1, 4).map(([, payload]) => [payload.sequence, [...payload.bytes]]), [
    [0, [1, 2, 3, 4]],
    [1, [5, 6, 7, 8]],
    [2, [9, 10, 11]],
  ]);
  assert.deepEqual(events[4][1], { transferId: 'test-transfer', totalBytes: 11, chunkCount: 3 });
});

test('aborts and removes the temp session after a middle chunk write fails', async () => {
  const events = [];
  const transport = {
    async begin() { return { ok: true, transferId: 'broken-transfer' }; },
    async append(payload) {
      events.push(['append', payload.sequence]);
      return payload.sequence === 1 ? { ok: false, error: 'disk write failed' } : { ok: true };
    },
    async finish() { assert.fail('must not finish an incomplete ZIP'); },
    async abort(payload) { events.push(['abort', payload.transferId]); return { ok: true }; },
  };

  const result = await transferZipBytesInChunks({ filename: 'sales.zip', bytes: new Uint8Array(10) }, transport, 4);
  assert.deepEqual(result, { ok: false, error: 'disk write failed' });
  assert.deepEqual(events, [['append', 0], ['append', 1], ['abort', 'broken-transfer']]);
});

test('aborts after a failed finish and rejects invalid payloads without starting a session', async () => {
  const events = [];
  const transport = {
    async begin() { return { ok: true, transferId: 'finish-failed' }; },
    async append() { return { ok: true }; },
    async finish() { return { ok: false, error: 'archive validation failed' }; },
    async abort(payload) { events.push(payload.transferId); return { ok: true }; },
  };
  const result = await transferZipBytesInChunks({ filename: 'sales.zip', bytes: new Uint8Array(6) }, transport, 4);
  assert.deepEqual(result, { ok: false, error: 'archive validation failed' });
  assert.deepEqual(events, ['finish-failed']);

  let beginCalled = false;
  const invalidTransport = { ...transport, async begin() { beginCalled = true; return { ok: true, transferId: 'unused' }; } };
  const invalid = await transferZipBytesInChunks({ filename: 'sales.zip', bytes: new Uint8Array(3) }, invalidTransport, 4);
  assert.deepEqual(invalid, { ok: false, error: 'ZIP 数据或分块配置无效' });
  assert.equal(beginCalled, false);
});
