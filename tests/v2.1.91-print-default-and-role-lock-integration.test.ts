import assert from 'node:assert/strict';
import test from 'node:test';

/**
 * v2.1.91 真库集成（PGlite / PostgreSQL WASM）：第 33、34 项
 *
 *  1. 打印模板默认锁：按 `DELETE /api/print-templates/[id]` 与 `PATCH /api/print-templates/[id]`
 *     （取消默认）的新顺序在真库上复现——`docType` 咨询锁 → 锁后重读 `is_default` → 判定 → 写入；
 *     默认模板删不掉、唯一的默认模板也取消不掉，同一 docType 始终恰好一个默认。
 *  2. `PATCH /api/roles`：`SELECT id FROM roles WHERE id = $1 FOR UPDATE` 之后重读整行再算新字段，
 *     真库上能正常更新名称/基础角色/权限，且「降级最后一个 ADMIN」被拒。
 */

const databaseUrl = process.env.TEST_DATABASE_URL;
const encryptionKey = process.env.DATA_ENCRYPTION_KEY;
const canRunIntegration = Boolean(databaseUrl && encryptionKey && encryptionKey.trim().length >= 32);

test('打印模板默认锁与角色 PATCH 锁后重读（真库）', { skip: !canRunIntegration }, async () => {
  process.env.DATABASE_URL = databaseUrl;
  process.env.DATA_ENCRYPTION_KEY = encryptionKey;

  const { getPrismaForSchema } = await import('../src/lib/prisma');
  const db = getPrismaForSchema('public');
  const suffix = `v2191r${Date.now().toString(36)}`;
  const templateIds: string[] = [];
  const roleIds: string[] = [];
  const userIds: string[] = [];

  const createTemplate = async (name: string, isDefault: boolean) => {
    const row = await db.printTemplate.create({
      data: {
        name: `${name}-${suffix}`, docType: 'SALES_ORDER', isDefault, paperType: 'HALF',
        widthMm: 241, heightMm: 140, marginTop: 5, marginBottom: 6, marginLeft: 5, marginRight: 5,
        layoutJson: { elements: [] },
      },
    });
    templateIds.push(row.id);
    return row;
  };

  /** 与 DELETE /api/print-templates/[id] 同序：读 docType → 咨询锁 → 锁后重读 → 判定 → 删除 */
  const deleteTemplate = (id: string) =>
    db.$transaction(async (tx) => {
      const snapshot = await tx.printTemplate.findUnique({ where: { id }, select: { docType: true, name: true } });
      if (!snapshot) throw new Error('PRINT_TEMPLATE_NOT_FOUND');
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`jh-erp:print-template-default:${snapshot.docType}`})) IS NULL AS locked`;
      const locked = await tx.printTemplate.findUnique({ where: { id }, select: { isDefault: true, name: true } });
      if (!locked) throw new Error('PRINT_TEMPLATE_NOT_FOUND');
      if (locked.isDefault) throw new Error('PRINT_TEMPLATE_DELETE_DEFAULT');
      await tx.printTemplate.delete({ where: { id } });
      return locked.name;
    });

  /** 与 PATCH（取消默认）同序：咨询锁 → 锁后重读 → 仍是默认则拒绝 → 写入 */
  const clearDefault = (id: string, docType: string) =>
    db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`jh-erp:print-template-default:${docType}`})) IS NULL AS locked`;
      const locked = await tx.printTemplate.findUnique({ where: { id }, select: { isDefault: true } });
      if (!locked) throw new Error('PRINT_TEMPLATE_NOT_FOUND');
      if (locked.isDefault) throw new Error('PRINT_TEMPLATE_DEFAULT_KEEP');
      return tx.printTemplate.update({ where: { id }, data: { isDefault: false } });
    });

  const originalDefaultTemplateIds = (
    await db.printTemplate.findMany({
      where: { docType: 'SALES_ORDER', isDefault: true },
      select: { id: true },
    })
  ).map((row) => row.id);

  try {
    // ================================================================ 1. 打印模板默认锁
    const defaultTemplate = await createTemplate('验收默认模板', true);
    const otherTemplate = await createTemplate('验收普通模板', false);

    await assert.rejects(deleteTemplate(defaultTemplate.id), /PRINT_TEMPLATE_DELETE_DEFAULT/);
    assert.equal((await db.printTemplate.findUniqueOrThrow({ where: { id: defaultTemplate.id } })).isDefault, true, '默认模板删不掉');
    assert.equal(await deleteTemplate(otherTemplate.id).then(() => true), true, '非默认模板可删除');
    templateIds.splice(templateIds.indexOf(otherTemplate.id), 1);

    await assert.rejects(clearDefault(defaultTemplate.id, 'SALES_ORDER'), /PRINT_TEMPLATE_DEFAULT_KEEP/);
    assert.equal(await db.printTemplate.count({ where: { docType: 'SALES_ORDER', isDefault: true } }), 1, '同一 docType 始终恰好一个默认');

    // 新模板设为默认后，旧默认可取消（锁后重读看到的是最新值）
    const newDefault = await createTemplate('验收新默认模板', false);
    await db.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT pg_advisory_xact_lock(hashtext(${`jh-erp:print-template-default:SALES_ORDER`})) IS NULL AS locked`;
      await tx.printTemplate.updateMany({ where: { docType: 'SALES_ORDER', isDefault: true, id: { not: newDefault.id } }, data: { isDefault: false } });
      await tx.printTemplate.update({ where: { id: newDefault.id }, data: { isDefault: true } });
    });
    assert.equal(await db.printTemplate.count({ where: { docType: 'SALES_ORDER', isDefault: true } }), 1);
    await clearDefault(defaultTemplate.id, 'SALES_ORDER');
    assert.equal((await db.printTemplate.findUniqueOrThrow({ where: { id: defaultTemplate.id } })).isDefault, false, '非默认模板可以取消默认（幂等）');

    // ================================================================ 2. 角色 PATCH 锁后重读
    const role = await db.roleDefinition.create({
      data: { name: `验收角色-${suffix}`, description: '初始', baseRole: 'STAFF', isSystem: false, permissions: { 'sales.view': true } },
    });
    roleIds.push(role.id);

    const patchRole = (input: { name?: string; baseRole?: 'ADMIN' | 'STAFF'; permissions?: Record<string, boolean>; description?: string }) =>
      db.$transaction(async (tx) => {
        const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM roles WHERE id = ${role.id} FOR UPDATE`;
        if (locked.length === 0) throw new Error('ROLE_NOT_FOUND');
        // 锁后重读整行，再基于最新值计算
        const target = await tx.roleDefinition.findUnique({ where: { id: role.id } });
        if (!target) throw new Error('ROLE_NOT_FOUND');
        const isBuiltInAdmin = target.isSystem && target.baseRole === 'ADMIN';
        const nextName = isBuiltInAdmin ? target.name : (input.name ?? target.name);
        const nextBaseRole = isBuiltInAdmin ? 'ADMIN' : (input.baseRole ?? target.baseRole);
        const nextPerms = isBuiltInAdmin ? {} : (input.permissions ?? (target.permissions as Record<string, boolean>));
        if (target.baseRole === 'ADMIN' && nextBaseRole !== 'ADMIN') {
          const activeAdmins = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true ORDER BY id FOR UPDATE`;
          const bound = new Set((await tx.user.findMany({ where: { customRoleId: role.id }, select: { id: true } })).map((row) => row.id));
          if (activeAdmins.filter((row) => !bound.has(row.id)).length < 1) throw new Error('ROLE_LAST_ADMIN');
        }
        return tx.roleDefinition.update({
          where: { id: role.id },
          data: { name: nextName, baseRole: nextBaseRole, permissions: nextPerms, description: input.description ?? target.description },
        });
      });

    const renamed = await patchRole({ name: `验收角色B-${suffix}`, permissions: { 'sales.view': true, 'purchases.view': true } });
    assert.equal(renamed.name, `验收角色B-${suffix}`);
    assert.deepEqual(renamed.permissions, { 'sales.view': true, 'purchases.view': true });
    // 只改描述时不清掉上一笔刚写的名称与权限（锁后重读的语义）
    const described = await patchRole({ description: '第二次修改' });
    assert.equal(described.name, `验收角色B-${suffix}`, '未给出的字段沿用锁定行现值');
    assert.deepEqual(described.permissions, { 'sales.view': true, 'purchases.view': true });
    assert.equal(described.description, '第二次修改');

    // 最后一个 ADMIN 角色不能降成 STAFF
    const adminRole = await db.roleDefinition.create({
      data: { name: `验收管理员角色-${suffix}`, baseRole: 'ADMIN', isSystem: false, permissions: {} },
    });
    roleIds.push(adminRole.id);
    const adminUser = await db.user.create({
      data: { username: `role-admin-${suffix}`, name: '验收管理员', passwordHash: 'not-a-real-hash', role: 'ADMIN', isActive: true, customRoleId: adminRole.id },
    });
    userIds.push(adminUser.id);
    const demoteAdminRole = () =>
      db.$transaction(async (tx) => {
        await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM roles WHERE id = ${adminRole.id} FOR UPDATE`;
        const target = await tx.roleDefinition.findUnique({ where: { id: adminRole.id } });
        if (!target) throw new Error('ROLE_NOT_FOUND');
        const nextBaseRole = 'STAFF' as 'ADMIN' | 'STAFF';
        if (target.baseRole === 'ADMIN' && nextBaseRole !== 'ADMIN') {
          const activeAdmins = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true ORDER BY id FOR UPDATE`;
          const bound = new Set((await tx.user.findMany({ where: { customRoleId: adminRole.id }, select: { id: true } })).map((row) => row.id));
          if (activeAdmins.filter((row) => !bound.has(row.id)).length < 1) throw new Error('ROLE_LAST_ADMIN');
        }
        return tx.roleDefinition.update({ where: { id: adminRole.id }, data: { baseRole: nextBaseRole } });
      });
    await assert.rejects(demoteAdminRole(), /ROLE_LAST_ADMIN/);
    assert.equal((await db.roleDefinition.findUniqueOrThrow({ where: { id: adminRole.id } })).baseRole, 'ADMIN');
  } finally {
    if (userIds.length) await db.user.deleteMany({ where: { id: { in: userIds } } }).catch(() => {});
    if (roleIds.length) await db.roleDefinition.deleteMany({ where: { id: { in: roleIds } } }).catch(() => {});
    if (templateIds.length) await db.printTemplate.deleteMany({ where: { id: { in: templateIds } } }).catch(() => {});
    if (originalDefaultTemplateIds.length) {
      await db.printTemplate.updateMany({ where: { id: { in: originalDefaultTemplateIds } }, data: { isDefault: true } }).catch(() => {});
    }

    assert.deepEqual(
      { printTemplates: await db.printTemplate.count(), roles: await db.roleDefinition.count(), users: await db.user.count() },
      { printTemplates: 0, roles: 0, users: 0 },
      '验收数据必须清理干净',
    );
  }
});
