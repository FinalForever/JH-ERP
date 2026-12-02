import assert from 'node:assert/strict';
import test from 'node:test';
import { getEncryptionKeyFingerprint } from '../src/lib/crypto-field';
import { assertSeedEncryptionKeyCompatible } from '../src/lib/seed-encryption-check';

const VALID_KEY_ENV = { DATA_ENCRYPTION_KEY: 'unit-test-encryption-key-0123456789abcdef' };

function clientWithBinding(fingerprint: string | null) {
  const queries: string[] = [];
  return {
    queries,
    async $queryRawUnsafe<T = unknown>(query: string): Promise<T> {
      queries.push(query);
      if (!query.includes('"encryption_key_bindings"')) return [] as T;
      return (fingerprint ? [{ fingerprint, fingerprint_version: 1 }] : []) as T;
    },
  };
}

test('seed encryption preflight: refuses an unbound database and performs no writes', async () => {
  const client = clientWithBinding(null);
  await assert.rejects(
    assertSeedEncryptionKeyCompatible(client, VALID_KEY_ENV),
    /尚未建立应用加密密钥绑定/,
  );
  assert.equal(client.queries.length, 1);
  assert.equal(client.queries[0].includes('INSERT'), false);
});

test('seed encryption preflight: accepts the key that matches the app-established fingerprint', async () => {
  const fingerprint = getEncryptionKeyFingerprint(VALID_KEY_ENV);
  const client = clientWithBinding(fingerprint);
  assert.deepEqual(await assertSeedEncryptionKeyCompatible(client, VALID_KEY_ENV), {
    initialized: false,
    checkedCiphertextCount: 0,
    fingerprintVersion: 1,
  });
  assert.equal(client.queries.length, 1);
});

test('seed encryption preflight: rejects a different but valid-length key before any seed write', async () => {
  const client = clientWithBinding(getEncryptionKeyFingerprint(VALID_KEY_ENV));
  await assert.rejects(
    assertSeedEncryptionKeyCompatible(client, {
      DATA_ENCRYPTION_KEY: 'different-valid-length-key-for-seed-test-0123456789',
    }),
    /已绑定到另一把字段加密密钥/,
  );
  assert.equal(client.queries.length, 1);
});

test('seed encryption preflight: rejects a missing key before querying the database', async () => {
  const client = clientWithBinding(null);
  await assert.rejects(assertSeedEncryptionKeyCompatible(client, {}), /有效的字段加密密钥/);
  assert.equal(client.queries.length, 0);
});
