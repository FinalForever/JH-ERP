import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { encryptField } from '../src/lib/crypto-field';
import {
  assertSeedEncryptionKeyBinding,
  ensureAppEncryptionKeyBinding,
} from '../src/lib/encryption-key-binding';

type Env = { DATA_ENCRYPTION_KEY: string };
type Binding = { fingerprint: string; fingerprint_version: number };

const KEY_A: Env = { DATA_ENCRYPTION_KEY: 'key-a-valid-length-for-binding-tests-0123456789' };
const KEY_B: Env = { DATA_ENCRYPTION_KEY: 'key-b-valid-length-for-binding-tests-0123456789' };

class FakeBindingClient {
  binding: Binding | null = null;
  columns: Array<{ table_name: string; column_name: string }> = [];
  probes: Array<{ model: string; field: string; id: string; ciphertext: string }> = [];
  writes: string[] = [];
  queries: string[] = [];

  async $queryRawUnsafe<T = unknown>(query: string, ..._values: unknown[]): Promise<T> {
    this.queries.push(query);
    if (query.includes('information_schema.columns')) return this.columns as T;
    if (query.includes('"encryption_key_bindings"')) return (this.binding ? [this.binding] : []) as T;
    if (query.includes('AS ciphertext')) return this.probes as T;
    return [] as T;
  }

  async $executeRawUnsafe(query: string, ...values: unknown[]): Promise<number> {
    this.writes.push(query);
    if (query.includes('INSERT INTO') && !this.binding) {
      this.binding = { fingerprint: String(values[0]), fingerprint_version: 1 };
    }
    return 1;
  }
}

function encryptWithKey(plain: string, key: Env): string {
  const previousDataKey = process.env.DATA_ENCRYPTION_KEY;
  const previousJwtSecret = process.env.JWT_SECRET;
  process.env.DATA_ENCRYPTION_KEY = key.DATA_ENCRYPTION_KEY;
  delete process.env.JWT_SECRET;
  try {
    return encryptField(plain) as string;
  } finally {
    if (previousDataKey === undefined) delete process.env.DATA_ENCRYPTION_KEY;
    else process.env.DATA_ENCRYPTION_KEY = previousDataKey;
    if (previousJwtSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousJwtSecret;
  }
}

test('fresh empty schema receives an app-created one-way binding and the correct key verifies', async () => {
  const client = new FakeBindingClient();
  const result = await ensureAppEncryptionKeyBinding(client, 'public', KEY_A);

  assert.equal(result.initialized, true);
  assert.equal(result.checkedCiphertextCount, 0);
  assert.equal(result.fingerprintVersion, 1);
  assert.ok(client.binding);
  assert.match(client.binding!.fingerprint, /^[a-f0-9]{64}$/);
  assert.equal(client.binding!.fingerprint.includes(KEY_A.DATA_ENCRYPTION_KEY), false);
  assert.deepEqual(await assertSeedEncryptionKeyBinding(client, 'public', KEY_A), { fingerprintVersion: 1 });
  assert.equal(client.writes.length, 1);
});

test('seed rejects a different valid-length key before any business write and never creates a binding', async () => {
  const empty = new FakeBindingClient();
  await assert.rejects(assertSeedEncryptionKeyBinding(empty, 'public', KEY_A), /尚未建立应用加密密钥绑定/);
  assert.equal(empty.writes.length, 0);

  const client = new FakeBindingClient();
  await ensureAppEncryptionKeyBinding(client, 'public', KEY_A);
  const businessRows: string[] = [];
  await assert.rejects(
    (async () => {
      await assertSeedEncryptionKeyBinding(client, 'public', KEY_B);
      businessRows.push('would-be-seed-row');
    })(),
    /已绑定到另一把字段加密密钥/,
  );
  assert.deepEqual(businessRows, []);
  assert.equal(client.writes.length, 1, 'only app startup created the original binding');
});

test('legacy ciphertext is verified with the candidate key before binding; a wrong key leaves the schema untouched', async () => {
  const ciphertext = encryptWithKey('synthetic legacy value', KEY_A);
  const correctClient = new FakeBindingClient();
  correctClient.columns = [{ table_name: 'customers', column_name: 'phone' }];
  correctClient.probes = [{ model: 'Customer', field: 'phone', id: 'customer-1', ciphertext }];

  const result = await ensureAppEncryptionKeyBinding(correctClient, 'public', KEY_A);
  assert.equal(result.initialized, true);
  assert.equal(result.checkedCiphertextCount, 1);
  assert.ok(correctClient.binding);
  assert.equal(correctClient.writes.length, 1);

  const wrongKeyClient = new FakeBindingClient();
  wrongKeyClient.columns = [{ table_name: 'customers', column_name: 'phone' }];
  wrongKeyClient.probes = [{ model: 'Customer', field: 'phone', id: 'customer-1', ciphertext }];
  await assert.rejects(
    ensureAppEncryptionKeyBinding(wrongKeyClient, 'public', KEY_B),
    /Customer\.phone.*未创建绑定记录、未写入业务数据/,
  );
  assert.equal(wrongKeyClient.binding, null);
  assert.equal(wrongKeyClient.writes.length, 0);
});

test('seed source verifies its binding before the first business-table write', () => {
  const source = readFileSync(join(process.cwd(), 'prisma/seed.ts'), 'utf8');
  const guard = source.indexOf('await assertSeedEncryptionKeyCompatible(prisma)');
  const firstWrite = source.indexOf('await prisma.systemSetting.upsert');
  assert.ok(guard >= 0, 'seed must call the binding guard');
  assert.ok(firstWrite >= 0, 'seed must contain its business initialization write');
  assert.ok(guard < firstWrite, 'binding validation must precede all business writes');
});

test('Next.js src/app runtime hook binds public and every registered tenant schema before serving', () => {
  const hook = readFileSync(join(process.cwd(), 'src/instrumentation.ts'), 'utf8');
  const nodeHook = readFileSync(join(process.cwd(), 'src/instrumentation-node.ts'), 'utf8');
  assert.match(hook, /export async function register\(\)/);
  assert.match(hook, /NEXT_RUNTIME === 'nodejs'/);
  assert.match(hook, /await import\('\.\/instrumentation-node'\)/);
  assert.match(nodeHook, /ensureAppEncryptionKeyBinding\(publicPrisma, 'public'\)/);
  assert.match(nodeHook, /ensureAppEncryptionKeyBinding\(getPrismaForSchema\(schemaName\), schemaName\)/);
});
