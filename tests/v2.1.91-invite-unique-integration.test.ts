import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 87 项
 *
 * 邀请码并发冲突的错误映射依赖 `error instanceof Prisma.PrismaClientKnownRequestError`
 * 且 `code === 'P2002' / 'P2025'`。这里在真库上触发一次唯一键冲突与一次不存在删除，
 * 确认运行时抛出的确实是这两个码——否则线上仍然会冒 500 而不是 409/404。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('邀请码唯一键冲突与缺失删除的错误码映射（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { Prisma } = await import('../src/generated/prisma/client');
  const db = getPrismaForSchema('public');
  const code = `V2191INV${Date.now().toString(36).toUpperCase()}`;
  let createdId = '';

  try {
    const created = await db.registrationInvite.create({ data: { code, note: '验收', createdBy: 'acceptance' } });
    createdId = created.id;

    let duplicateError: unknown = null;
    try {
      await db.registrationInvite.create({ data: { code, note: '验收重复', createdBy: 'acceptance' } });
    } catch (error) {
      duplicateError = error;
    }
    assert.ok(duplicateError instanceof Prisma.PrismaClientKnownRequestError, '唯一键冲突必须是 PrismaClientKnownRequestError');
    assert.equal((duplicateError as { code?: string }).code, 'P2002');

    let missingError: unknown = null;
    try {
      await db.registrationInvite.delete({ where: { id: `missing-${code}` } });
    } catch (error) {
      missingError = error;
    }
    assert.ok(missingError instanceof Prisma.PrismaClientKnownRequestError, '删除不存在记录必须是 PrismaClientKnownRequestError');
    assert.equal((missingError as { code?: string }).code, 'P2025');
  } finally {
    if (createdId) await db.registrationInvite.deleteMany({ where: { id: createdId } }).catch(() => {});
    assert.equal(await db.registrationInvite.count(), 0, '验收数据必须清理干净');
  }
});
