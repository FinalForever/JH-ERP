import assert from 'node:assert/strict';
import test from 'node:test';
import { canAccessHistoricalExport } from '../src/lib/export-access';

const metadata = { ownerId: 'user-a', sensitivePermissions: ['sensitive.unpaidAmount'] };

test('historical export access is limited to the owner and currently granted sensitive permissions', () => {
  assert.equal(canAccessHistoricalExport({ role: 'STAFF', userId: 'user-a', permissions: { 'sensitive.unpaidAmount': true }, metadata }), true);
  assert.equal(canAccessHistoricalExport({ role: 'STAFF', userId: 'user-a', permissions: {}, metadata }), false);
  assert.equal(canAccessHistoricalExport({ role: 'STAFF', userId: 'user-b', permissions: { 'sensitive.unpaidAmount': true }, metadata }), false);
  assert.equal(canAccessHistoricalExport({ role: 'STAFF', userId: 'user-a', permissions: { 'sensitive.unpaidAmount': true }, metadata: null }), false);
  assert.equal(canAccessHistoricalExport({ role: 'ADMIN', userId: 'admin', permissions: {}, metadata: null }), true);
});
