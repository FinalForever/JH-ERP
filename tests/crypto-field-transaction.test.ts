import assert from 'node:assert/strict';
import test from 'node:test';

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('encrypted-filter fallback scans through the active interactive transaction client', { skip: !canRunIntegration }, async () => {
  const originalDatabaseUrl = process.env.DATABASE_URL;
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const prisma = getPrismaForSchema('public');
  const token = `txn_cipher_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  const productName = `Transaction visibility ${token}`;

  try {
    await prisma.$transaction(async (tx) => {
      const created = await tx.product.create({ data: { name: productName, pinyin: 'txnreg' } });
      const matches = await tx.product.findMany({
        where: {
          id: created.id,
          name: { contains: token, mode: 'insensitive' },
        },
        select: { id: true, name: true },
      });

      assert.equal(matches.length, 1, 'the fallback scan must see a row created but not yet committed in this transaction');
      assert.equal(matches[0]?.id, created.id);
      assert.equal(matches[0]?.name, productName, 'the selected encrypted field must be returned decrypted');
      await tx.product.delete({ where: { id: created.id } });
    });
  } finally {
    await prisma.$disconnect();
    if (originalDatabaseUrl === undefined) delete process.env.DATABASE_URL;
    else process.env.DATABASE_URL = originalDatabaseUrl;
  }
});
