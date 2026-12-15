import assert from 'node:assert/strict';
import test from 'node:test';
import type { Prisma } from '../src/generated/prisma/client';

/**
 * v2.1.85 真库集成（PGlite / PostgreSQL）：
 *
 *  1. 客户软删除：`PATCH {isActive:false}` 与 `DELETE /api/customers/[id]` 现在的顺序是
 *     「事务 → `lockCustomers`（`ORDER BY id FOR UPDATE`）→ 持锁重读 → 判余额 → 写 `is_active=false`」。
 *     真库上验证正欠款/负欠款/默认客户被拒且行原样、|余额| <= 0.005 放行、以及最关键的**过期快照对照**：
 *     事务外先读到 debt=0，随后另一个人把欠款写成 100，用旧快照判定会放行删除，持锁重读会拦下。
 *  2. 供应商软删除：旧代码只拦 `payable > 0`，负应付（预付/多付）直接放行；现在正负都拦。
 *  3. 角色 ADMIN→STAFF：真库上跑路由里那段 SQL（`roles` 行锁 + `users WHERE role='ADMIN' AND is_active=true
 *     ORDER BY id FOR UPDATE` + 计数排除本角色成员），验证「降级自己」与「降级最后一个管理员」被拒、
 *     还有别的管理员时放行并把成员批量改成 STAFF。
 *
 * 说明：路由带登录态与二次验证，这里按路由内的同一顺序、同一组 helper 与同一段 SQL 在真实引擎上跑；
 * 路由源码契约由 `tests/v2.1.85-hardening.test.ts` 钉住。
 */

const databaseUrl = process.env.TEST_DATABASE_URL || process.env.DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('管理员防清空与往来方软删除持锁重读（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const { lockCustomers, lockSuppliers } = await import('../src/lib/row-locks');
  const { customerSoftDeleteBlockReason } = await import('../src/lib/customer-patch');
  const { supplierSoftDeleteBlockReason } = await import('../src/lib/supplier-soft-delete');
  const { round2 } = await import('../src/lib/money');

  const db = getPrismaForSchema('public');
  const suffix = `v2185${Date.now().toString(36)}`;
  const customerIds: string[] = [];
  const supplierIds: string[] = [];
  const userIds: string[] = [];
  const roleIds: string[] = [];

  try {
    // ================================================================ 1. 客户软删除
    /**
     * 与 `DELETE /api/customers/[id]`（以及 `PATCH {isActive:false}`）完全同序：
     * 事务 → lockCustomers → 持锁重读 → 闸门判定 → 写 is_active=false。
     */
    const attemptCustomerSoftDelete = (id: string) =>
      db.$transaction(async (tx) => {
        await lockCustomers(tx, [id]);
        const locked = await tx.customer.findUnique({ where: { id } });
        if (!locked) throw new Error('客户不存在或已被其他操作删除，请刷新后重试');
        const blockReason = customerSoftDeleteBlockReason(locked);
        if (blockReason) throw new Error(blockReason);
        await tx.customer.update({ where: { id }, data: { isActive: false } });
        return locked;
      });

    const makeCustomer = async (label: string, debtBalance: number, defaults: { walkIn?: boolean } = {}) => {
      const customer = await db.customer.create({
        data: {
          name: `软删客户-${label}-${suffix}`,
          pinyin: '',
          debtBalance,
          ...(defaults.walkIn ? { isDefaultWalkIn: true } : {}),
        },
      });
      customerIds.push(customer.id);
      return customer;
    };
    const isActiveOf = async (id: string) =>
      (await db.customer.findUnique({ where: { id }, select: { isActive: true } }))!.isActive;

    // 1.1 欠款 500：拦下，行原样
    const owing = await makeCustomer('owing', 500);
    await assert.rejects(attemptCustomerSoftDelete(owing.id), /未结清欠款 ¥500\.00/);
    assert.equal(await isActiveOf(owing.id), true, '有欠款的客户不能被软删除');

    // 1.2 负欠款（预付/多付）50：同样拦下（旧实现虽然也拦，但文案是「尚有欠款 -50.00」）
    const prepaid = await makeCustomer('prepaid', -50);
    await assert.rejects(attemptCustomerSoftDelete(prepaid.id), /账面欠款为 ¥-50\.00（预付\/多付余额）/);
    assert.equal(await isActiveOf(prepaid.id), true);

    // 1.3 分位尾差 0.004：视为结清，放行
    const penny = await makeCustomer('penny', 0.004);
    await attemptCustomerSoftDelete(penny.id);
    assert.equal(await isActiveOf(penny.id), false, '|余额| <= 0.005 视为已结清，可以删除');

    // 1.4 默认零售客户：拦下
    const walkIn = await makeCustomer('walkin', 0, { walkIn: true });
    await assert.rejects(attemptCustomerSoftDelete(walkIn.id), /系统默认零售客户\/批发客户不可删除/);
    assert.equal(await isActiveOf(walkIn.id), true);

    // 1.5 过期快照对照：路由在事务外先读到 debt=0，随后别人把欠款写成 100，然后才进事务加锁
    const racing = await makeCustomer('racing', 0);
    const staleSnapshot = await db.customer.findUnique({ where: { id: racing.id } });
    assert.ok(staleSnapshot);
    // 旧写法（事务外用 existing 判定）在这份快照上会直接放行——这就是本次要修的窗口
    assert.equal(customerSoftDeleteBlockReason(staleSnapshot), null);
    await db.customer.update({ where: { id: racing.id }, data: { debtBalance: 100 } });
    await assert.rejects(
      attemptCustomerSoftDelete(racing.id),
      /未结清欠款 ¥100\.00/,
      '加锁重读必须看到窗口里写入的 100，不能用事务外的 0 放行',
    );
    assert.equal(await isActiveOf(racing.id), true);
    assert.equal(round2(Number((await db.customer.findUnique({ where: { id: racing.id } }))!.debtBalance)), 100);

    // 1.6 lockCustomers 真的按 id 升序锁多行（传倒序，返回升序）
    const lockOrder = await db.$transaction(async (tx) => {
      const ids = [penny.id, owing.id, prepaid.id].sort().reverse();
      return lockCustomers(tx, ids);
    });
    assert.deepEqual(lockOrder, [penny.id, owing.id, prepaid.id].sort(), 'lockCustomers 去重后按 id 升序返回');

    // ================================================================ 2. 供应商软删除
    const attemptSupplierSoftDelete = (id: string) =>
      db.$transaction(async (tx) => {
        await lockSuppliers(tx, [id]);
        const locked = await tx.supplier.findUnique({ where: { id } });
        if (!locked) throw new Error('供应商不存在或已被其他操作删除，请刷新后重试');
        const blockReason = supplierSoftDeleteBlockReason(locked);
        if (blockReason) throw new Error(blockReason);
        await tx.supplier.update({ where: { id }, data: { isActive: false } });
        return locked;
      });
    const makeSupplier = async (label: string, payableBalance: number) => {
      const supplier = await db.supplier.create({
        data: { name: `软删供应商-${label}-${suffix}`, pinyin: '', payableBalance },
      });
      supplierIds.push(supplier.id);
      return supplier;
    };
    const supplierActive = async (id: string) =>
      (await db.supplier.findUnique({ where: { id }, select: { isActive: true } }))!.isActive;

    // 2.1 正应付 200：拦下（旧代码也拦）
    const payable = await makeSupplier('payable', 200);
    await assert.rejects(attemptSupplierSoftDelete(payable.id), /尚有 ¥200\.00 应付欠款/);
    assert.equal(await supplierActive(payable.id), true);

    // 2.2 负应付 -80：旧代码直接放行，现在必须拦下
    const overpaid = await makeSupplier('overpaid', -80);
    await assert.rejects(attemptSupplierSoftDelete(overpaid.id), /账面应付为 ¥-80\.00（预付\/多付余额）/);
    assert.equal(await supplierActive(overpaid.id), true, '预付/多付供应商不能被软删除');

    // 2.3 分位尾差 0.003：放行
    const dust = await makeSupplier('dust', 0.003);
    await attemptSupplierSoftDelete(dust.id);
    assert.equal(await supplierActive(dust.id), false);

    // ================================================================ 3. 角色 ADMIN→STAFF
    /** 与 `PATCH /api/roles` 同序：咨询锁 → roles 行锁 → users 行锁 → 计数 → 改角色与成员 */
    const demoteRole = (roleId: string, operatorUserId: string, boundOperatorIsSelf: boolean) =>
      db.$transaction(async (tx) => {
        const lockName = 'jh-erp:role-name-unique';
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
        const lockedRole = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM roles WHERE id = ${roleId} FOR UPDATE`;
        if (lockedRole.length === 0) throw new Error('ROLE_NOT_FOUND');
        const lockedBaseRole = (
          await tx.roleDefinition.findUnique({ where: { id: roleId }, select: { baseRole: true } })
        )?.baseRole;
        const nextBaseRole: 'ADMIN' | 'STAFF' = 'STAFF';
        // 本用例只演练 ADMIN→STAFF 这一条（nextBaseRole 恒为 STAFF）
        const demotingAdminRole = lockedBaseRole === ('ADMIN' as 'ADMIN' | 'STAFF') && nextBaseRole === 'STAFF';
        if (demotingAdminRole) {
          const operator = await tx.user.findUnique({ where: { id: operatorUserId }, select: { customRoleId: true } });
          if (boundOperatorIsSelf && operator?.customRoleId === roleId) throw new Error('ROLE_SELF_DEMOTION');
          const activeAdminRows = await tx.$queryRaw<Array<{ id: string }>>`
            SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true ORDER BY id FOR UPDATE
          `;
          const boundUserIds = new Set(
            (await tx.user.findMany({ where: { customRoleId: roleId }, select: { id: true } })).map((user) => user.id)
          );
          const remainingAdmins = activeAdminRows.filter((row) => !boundUserIds.has(row.id)).length;
          if (remainingAdmins < 1) throw new Error('ROLE_LAST_ADMIN');
        }
        const saved = await tx.roleDefinition.update({ where: { id: roleId }, data: { baseRole: nextBaseRole } });
        await tx.user.updateMany({ where: { customRoleId: saved.id }, data: { role: saved.baseRole } });
        return saved;
      });

    const makeRole = async (label: string, baseRole: 'ADMIN' | 'STAFF') => {
      const role = await db.roleDefinition.create({
        data: { name: `角色-${label}-${suffix}`, baseRole, permissions: {}, isSystem: false },
      });
      roleIds.push(role.id);
      return role;
    };
    const makeUser = async (label: string, role: 'ADMIN' | 'STAFF', customRoleId?: string, isActive = true) => {
      const user = await db.user.create({
        data: {
          username: `${label}-${suffix}`,
          name: `验收${label}`,
          passwordHash: 'not-a-real-hash',
          role,
          isActive,
          ...(customRoleId ? { customRoleId } : {}),
        },
      });
      userIds.push(user.id);
      return user;
    };

    const adminRole = await makeRole('管理员', 'ADMIN');
    const operatorBound = await makeUser('ops', 'ADMIN', adminRole.id);
    const demotedBound = await makeUser('demoted', 'ADMIN', adminRole.id);
    const otherAdmin = await makeUser('other', 'ADMIN');
    await makeUser('staff', 'STAFF', adminRole.id);
    // 停用的管理员不计入「启用中的 ADMIN」
    const inactiveAdmin = await makeUser('inactive', 'ADMIN', adminRole.id, false);

    // 3.1 操作人自己绑着这个角色 → 拒绝
    await assert.rejects(demoteRole(adminRole.id, operatorBound.id, true), /ROLE_SELF_DEMOTION/);
    assert.equal((await db.roleDefinition.findUnique({ where: { id: adminRole.id } }))!.baseRole, 'ADMIN');

    // 3.2 操作人是另一个管理员（不绑该角色）→ 放行：绑定成员批量变 STAFF，别的管理员不受影响
    await demoteRole(adminRole.id, otherAdmin.id, true);
    assert.equal((await db.roleDefinition.findUnique({ where: { id: adminRole.id } }))!.baseRole, 'STAFF');
    assert.equal((await db.user.findUnique({ where: { id: operatorBound.id } }))!.role, 'STAFF');
    assert.equal((await db.user.findUnique({ where: { id: demotedBound.id } }))!.role, 'STAFF');
    assert.equal((await db.user.findUnique({ where: { id: otherAdmin.id } }))!.role, 'ADMIN');
    assert.equal((await db.user.findUnique({ where: { id: inactiveAdmin.id } }))!.role, 'STAFF');

    // 3.3 只剩一个启用中的管理员，而它绑在要降级的角色上 → 拒绝（停用的那个不算数）
    const lastAdminRole = await makeRole('最后管理员', 'ADMIN');
    await db.user.update({ where: { id: otherAdmin.id }, data: { customRoleId: lastAdminRole.id } });
    const activeAdminsNow = await db.$queryRaw<Array<{ id: string }>>`
      SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true ORDER BY id FOR UPDATE
    `;
    assert.deepEqual(activeAdminsNow.map((row) => row.id), [otherAdmin.id], '真库里只剩这一个启用中的 ADMIN（枚举与字符串字面量可比较、行锁可执行）');
    await assert.rejects(
      demoteRole(lastAdminRole.id, otherAdmin.id, false),
      /ROLE_LAST_ADMIN/,
      '降级后账套将没有管理员，必须拒绝',
    );
    assert.equal((await db.roleDefinition.findUnique({ where: { id: lastAdminRole.id } }))!.baseRole, 'ADMIN');
    assert.equal((await db.user.findUnique({ where: { id: otherAdmin.id } }))!.role, 'ADMIN');
  } finally {
    // ---------------------------------------------------------------- 清理（按外键顺序）并复核 0 残留
    if (userIds.length) await db.user.deleteMany({ where: { id: { in: userIds } } });
    if (roleIds.length) await db.roleDefinition.deleteMany({ where: { id: { in: roleIds } } });
    if (customerIds.length) await db.customer.deleteMany({ where: { id: { in: customerIds } } });
    if (supplierIds.length) await db.supplier.deleteMany({ where: { id: { in: supplierIds } } });

    const leftovers = {
      customers: customerIds.length ? await db.customer.count({ where: { id: { in: customerIds } } }) : 0,
      suppliers: supplierIds.length ? await db.supplier.count({ where: { id: { in: supplierIds } } }) : 0,
      users: userIds.length ? await db.user.count({ where: { id: { in: userIds } } }) : 0,
      roles: roleIds.length ? await db.roleDefinition.count({ where: { id: { in: roleIds } } }) : 0,
      customersBySuffix: await db.customer.count({ where: { name: { contains: suffix } } }),
      suppliersBySuffix: await db.supplier.count({ where: { name: { contains: suffix } } }),
    };
    assert.deepEqual(
      leftovers,
      { customers: 0, suppliers: 0, users: 0, roles: 0, customersBySuffix: 0, suppliersBySuffix: 0 },
      '验收数据必须清理干净',
    );
    await db.$disconnect().catch(() => {});
  }
});

/** 让 `Prisma` 类型导入不被摇树掉（事务回调类型在各用例里只做推断） */
export type _Tx = Prisma.TransactionClient;
