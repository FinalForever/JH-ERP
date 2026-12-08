import assert from 'node:assert/strict';
import test from 'node:test';
import { isTemporaryDatabaseUnavailable } from '../scripts/schema-provisioner-errors.mjs';

test('provisioner recognizes transient database-not-ready failures only', () => {
  assert.equal(isTemporaryDatabaseUnavailable({ code: 'ECONNREFUSED', message: 'connect ECONNREFUSED 127.0.0.1:5432' }), true);
  assert.equal(isTemporaryDatabaseUnavailable({ code: '57P03', message: 'cannot_connect_now' }), true);
  assert.equal(isTemporaryDatabaseUnavailable({ code: 'P1001', message: "Can't reach database server at db:5432" }), true);
  assert.equal(isTemporaryDatabaseUnavailable({ cause: { code: '08006', message: 'connection failure' } }), true);
  assert.equal(isTemporaryDatabaseUnavailable({ code: 'P1000', message: 'Authentication failed against database server' }), false);
  assert.equal(isTemporaryDatabaseUnavailable({ code: '3D000', message: 'database does not exist' }), false);
  assert.equal(isTemporaryDatabaseUnavailable({ message: 'Invalid URL' }), false);
  assert.equal(isTemporaryDatabaseUnavailable(new Error('unclassified schema error')), false);
});
