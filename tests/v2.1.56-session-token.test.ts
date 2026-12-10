import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import test from 'node:test';
import { SignJWT } from 'jose';
import { getJwtSecret, verifySessionToken } from '../src/lib/auth';

const baseClaims = {
  userId: 'user-test-1',
  username: 'test-user',
  name: 'Test User',
  role: 'ADMIN',
};

async function withTestJwtSecret<T>(run: () => Promise<T>): Promise<T> {
  const previousSecret = process.env.JWT_SECRET;
  process.env.JWT_SECRET = randomBytes(32).toString('hex');
  try {
    return await run();
  } finally {
    if (previousSecret === undefined) delete process.env.JWT_SECRET;
    else process.env.JWT_SECRET = previousSecret;
  }
}

async function signClaims(claims: Record<string, unknown>): Promise<string> {
  return new SignJWT(claims)
    .setProtectedHeader({ alg: 'HS256' })
    .setIssuedAt()
    .setExpirationTime('5m')
    .sign(getJwtSecret());
}

test('verifySessionToken 保留合法 tenantSchema claim', async () => {
  await withTestJwtSecret(async () => {
    for (const tenantSchema of ['public', 'jh_t_shop_abc123']) {
      const token = await signClaims({ ...baseClaims, tenantSchema });
      const session = await verifySessionToken(token);
      assert.equal(session?.tenantSchema, tenantSchema);
    }
  });
});

test('verifySessionToken 仅对完全缺失的旧 tenantSchema claim 兼容回退 public', async () => {
  await withTestJwtSecret(async () => {
    const token = await signClaims(baseClaims);
    const session = await verifySessionToken(token);
    assert.equal(session?.tenantSchema, 'public');
  });
});

test('verifySessionToken 对存在但无效的 tenantSchema claim 一律拒绝', async () => {
  await withTestJwtSecret(async () => {
    const invalidClaims: unknown[] = ['', 'bad schema', 'jh_t_x', 7, {}, null];
    for (const tenantSchema of invalidClaims) {
      const token = await signClaims({ ...baseClaims, tenantSchema });
      assert.equal(
        await verifySessionToken(token),
        null,
        `应拒绝 tenantSchema=${JSON.stringify(tenantSchema)}`,
      );
    }
  });
});
