import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  TenantIdentityConflictError,
  TenantIdentityInputError,
  buildTenantRegistryPatch,
  revertTenantRegistryIdentity,
  syncTenantRegistryIdentity,
  type TenantRegistryDb,
  type TenantRegistryIdentity,
  type TenantRegistryPatch,
  type TenantRegistryTx,
} from '../src/lib/tenant-registry-sync';

const settingsRoute = readFileSync('src/app/api/settings/route.ts', 'utf8');

interface FakeState {
  row: TenantRegistryIdentity | null;
  others: Array<{ id: string; accountCode: string; email: string | null }>;
  updates: Array<{ where: unknown; data: TenantRegistryPatch }>;
  failUpdate: Error | null;
}

function fakeRegistry(state: FakeState): TenantRegistryDb {
  return {
    async $transaction(fn) {
      const tx: TenantRegistryTx = {
        async $queryRaw() {
          return [{ lock_acquired: true }] as never;
        },
        tenant: {
          async findFirst() {
            return state.row;
          },
          async findMany(args) {
            const where = (args as { where: Record<string, { equals?: string }> }).where;
            return state.others
              .filter((other) => {
                if (where.accountCode) return other.accountCode.toLowerCase() === String(where.accountCode.equals).toLowerCase();
                if (where.email) return (other.email || '').toLowerCase() === String(where.email.equals).toLowerCase();
                return false;
              })
              .map((other) => ({ id: other.id }));
          },
          async updateMany(args) {
            if (state.failUpdate) throw state.failUpdate;
            state.updates.push({ where: args.where, data: args.data as TenantRegistryPatch });
            if (state.row) state.row = { ...state.row, ...(args.data as TenantRegistryPatch) };
            return { count: 1 };
          },
        },
      };
      return fn(tx);
    },
  };
}

const currentIdentity: TenantRegistryIdentity = { accountCode: 'shop001', email: 'boss@example.com', shopName: '嘉恒商行' };

test('registry patch: only real changes are written, and identity values are normalized', () => {
  assert.deepEqual(buildTenantRegistryPatch(currentIdentity, {}), {});
  assert.deepEqual(
    buildTenantRegistryPatch(currentIdentity, { orgAccount: '  Shop001  ' }),
    {},
    '同一主账号标识（仅大小写/空白不同）不算修改',
  );
  assert.deepEqual(
    buildTenantRegistryPatch(currentIdentity, { orgAccount: ' Shop002 ', orgEmail: 'NEW@Example.com ', shopName: ' 新店名 ' }),
    { accountCode: 'shop002', email: 'new@example.com', shopName: '新店名' },
  );
  assert.deepEqual(
    buildTenantRegistryPatch(currentIdentity, { orgEmail: '   ' }),
    { email: null },
    '清空邮箱时注册表也应清空（登录不再按该邮箱命中）',
  );
  assert.deepEqual(
    buildTenantRegistryPatch(currentIdentity, { shopName: '   ' }),
    {},
    '空店铺名称不改写全局注册表',
  );
});

test('registry patch: a changed account code must satisfy the provisioning rule, an unchanged legacy code stays editable', () => {
  for (const invalid of ['ab', 'a'.repeat(33), '账单账号', 'shop 001', 'shop@001']) {
    assert.throws(
      () => buildTenantRegistryPatch(currentIdentity, { orgAccount: invalid }),
      TenantIdentityInputError,
      invalid,
    );
  }
  // 历史账套可能保留建账规则之外的标识：不改它时不能阻止用户保存其他设置
  assert.deepEqual(buildTenantRegistryPatch({ ...currentIdentity, accountCode: 'ab' }, { orgAccount: 'ab' }), {});
  assert.deepEqual(
    buildTenantRegistryPatch({ ...currentIdentity, accountCode: 'ab' }, { shopName: '改名后' }),
    { shopName: '改名后' },
  );
});

test('registry sync: a taken account code or email returns a conflict before anything is written', async () => {
  for (const conflict of [
    { id: 't2', accountCode: 'shop002', email: null },
    { id: 't3', accountCode: 'other', email: 'new@example.com' },
  ]) {
    const state: FakeState = { row: { ...currentIdentity }, others: [conflict], updates: [], failUpdate: null };
    await assert.rejects(
      syncTenantRegistryIdentity('jh_t_test', { orgAccount: 'shop002', orgEmail: 'new@example.com' }, fakeRegistry(state)),
      TenantIdentityConflictError,
    );
    assert.equal(state.updates.length, 0, '冲突时不得写 public.tenants');
    assert.deepEqual(state.row, currentIdentity);
  }
});

test('registry sync: writes the normalized patch and returns the previous identity for compensation', async () => {
  const state: FakeState = { row: { ...currentIdentity }, others: [], updates: [], failUpdate: null };
  const result = await syncTenantRegistryIdentity(
    'jh_t_test',
    { orgAccount: 'SHOP010', orgEmail: 'ops@example.com', shopName: '嘉恒商行（新）' },
    fakeRegistry(state),
  );
  assert.deepEqual(result?.previous, currentIdentity);
  assert.deepEqual(result?.applied, { accountCode: 'shop010', email: 'ops@example.com', shopName: '嘉恒商行（新）' });
  assert.deepEqual(state.updates, [{ where: { schemaName: 'jh_t_test' }, data: result?.applied }]);
  assert.deepEqual(state.row, { accountCode: 'shop010', email: 'ops@example.com', shopName: '嘉恒商行（新）' });
});

test('registry sync: no changes means no write and no compensation', async () => {
  const state: FakeState = { row: { ...currentIdentity }, others: [], updates: [], failUpdate: null };
  const result = await syncTenantRegistryIdentity('jh_t_test', { orgAccount: 'shop001', shopName: '嘉恒商行' }, fakeRegistry(state));
  assert.equal(result, null);
  assert.equal(state.updates.length, 0);
});

test('registry sync: a database unique violation still becomes a 409 conflict', async () => {
  const state: FakeState = {
    row: { ...currentIdentity },
    others: [],
    updates: [],
    failUpdate: new Error('duplicate key value violates unique constraint "tenants_account_code_key" (23505)'),
  };
  await assert.rejects(
    syncTenantRegistryIdentity('jh_t_test', { orgAccount: 'shop010' }, fakeRegistry(state)),
    TenantIdentityConflictError,
  );
});

test('registry sync: an unregistered tenant is not silently treated as success', async () => {
  const state: FakeState = { row: null, others: [], updates: [], failUpdate: null };
  await assert.rejects(
    syncTenantRegistryIdentity('jh_t_test', { orgAccount: 'shop010' }, fakeRegistry(state)),
    /未在全局主账号注册表中登记/,
  );
  assert.equal(state.updates.length, 0);
});

test('registry revert: only the fields this request changed are restored', async () => {
  const state: FakeState = {
    row: { accountCode: 'shop010', email: 'ops@example.com', shopName: '嘉恒商行（新）' },
    others: [],
    updates: [],
    failUpdate: null,
  };
  await revertTenantRegistryIdentity(
    'jh_t_test',
    { previous: currentIdentity, applied: { accountCode: 'shop010', shopName: '嘉恒商行（新）' } },
    fakeRegistry(state),
  );
  assert.deepEqual(state.updates, [{
    where: { schemaName: 'jh_t_test' },
    data: { accountCode: 'shop001', shopName: '嘉恒商行' },
  }]);
  assert.deepEqual(state.row, { accountCode: 'shop001', email: 'ops@example.com', shopName: '嘉恒商行' });
});

test('settings route: registry is written first, conflicts map to 409/400, and a failed tenant save is compensated', () => {
  // 旧实现：public.tenants 的唯一约束冲突被 .catch(() => {}) 静默吞掉
  assert.doesNotMatch(settingsRoute, /publicPrisma\.tenant[\s\S]{0,120}\.catch\(\(\) => \{\}\)/);
  assert.doesNotMatch(settingsRoute, /tenantPatch/);
  assert.match(settingsRoute, /registrySync = await syncTenantRegistryIdentity\(schemaName, \{/);
  assert.match(settingsRoute, /if \(err instanceof TenantIdentityConflictError\) return NextResponse\.json\(\{ error: err\.message \}, \{ status: 409 \}\)/);
  assert.match(settingsRoute, /if \(err instanceof TenantIdentityInputError\) return NextResponse\.json\(\{ error: err\.message \}, \{ status: 400 \}\)/);
  assert.match(settingsRoute, /if \(registrySync\) await revertTenantRegistryIdentity\(schemaName, registrySync\)/);
  // 注册表写入必须发生在账套内设置事务之前
  const registryAt = settingsRoute.indexOf('await syncTenantRegistryIdentity');
  const tenantTxAt = settingsRoute.indexOf('updated = await prisma.$transaction');
  assert.ok(registryAt > 0 && tenantTxAt > registryAt, 'sync must run before the tenant settings transaction');
});
