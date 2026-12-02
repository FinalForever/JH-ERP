import {
  assertSeedEncryptionKeyBinding,
  type EncryptionKeyBindingResult,
} from './encryption-key-binding';
import type { EncryptionKeyEnvironment } from './crypto-field';

type RawQueryClient = {
  $queryRawUnsafe<T = unknown>(query: string, ...values: unknown[]): Promise<T>;
};

/**
 * Seed bootstrap must only verify the app-established public-schema binding.
 * It must never create or replace the expected key binding itself.
 */
export async function assertSeedEncryptionKeyCompatible(
  client: RawQueryClient,
  env: EncryptionKeyEnvironment = {
    DATA_ENCRYPTION_KEY: process.env.DATA_ENCRYPTION_KEY,
    JWT_SECRET: process.env.JWT_SECRET,
  },
): Promise<EncryptionKeyBindingResult> {
  const binding = await assertSeedEncryptionKeyBinding(client, 'public', env);
  return { initialized: false, checkedCiphertextCount: 0, fingerprintVersion: binding.fingerprintVersion };
}
