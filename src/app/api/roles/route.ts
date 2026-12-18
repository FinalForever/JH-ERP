import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireElevatedAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { PRESET_ROLES, buildPermissionMap, sanitizeRolePermissions } from '@/lib/permissions';
import { hasNameConflict } from '@/lib/name-identity';
import { dispatchTenantNotification } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';

async function ensurePresetRoles() {
  for (const r of PRESET_ROLES) {
    const existing = await prisma.roleDefinition.findUnique({ where: { name: r.name } });
    if (!existing) {
      await prisma.roleDefinition.upsert({
        where: { name: r.name },
        update: {},
        create: {
          name: r.name,
          description: r.description,
          isSystem: r.isSystem,
          baseRole: r.baseRole,
          permissions: r.permissions,
        },
      });
      continue;
    }

    if (existing.isSystem) {
      const current = (existing.permissions as Record<string, boolean>) || {};
      const merged = { ...current };
      let changed = false;
      for (const [key, value] of Object.entries(r.permissions)) {
        if (!(key in merged)) {
          merged[key] = value;
          changed = true;
        }
      }
      if (changed) {
        await prisma.roleDefinition.update({ where: { id: existing.id }, data: { permissions: merged } });
      }
    }
  }
}

export async function GET() {
  const auth = await requireElevatedAdmin();
  if (auth.error) return withNoStore(auth.error);
  enterTenantSchema(auth.user.tenantSchema);

  await ensurePresetRoles();

  const roles = await prisma.roleDefinition.findMany({
    include: {
      _count: { select: { users: true } },
    },
    orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }],
  });

  return noStoreJson({
    items: roles.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      isSystem: r.isSystem,
      baseRole: r.baseRole,
      permissions: sanitizeRolePermissions(
        r.permissions as Record<string, boolean> | null | undefined,
        r.baseRole
      ),
      userCount: r._count.users,
    })),
  });
}

const createRoleSchema = z.object({
  name: z.string().trim().min(1, '请输入角色名称').max(30),
  description: z.string().trim().max(200).optional(),
  baseRole: z.enum(['ADMIN', 'STAFF']).default('STAFF'),
  permissions: z.record(z.string(), z.boolean()).optional(),
});

export async function POST(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return withNoStore(auth.error);
  enterTenantSchema(auth.user.tenantSchema);

  await ensurePresetRoles();

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createRoleSchema.safeParse(body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });
  }

  let created: Awaited<ReturnType<typeof prisma.roleDefinition.create>>;
  try {
    created = await prisma.$transaction(async (tx) => {
      const lockName = 'jh-erp:role-name-unique';
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
      const names = await tx.roleDefinition.findMany({ select: { name: true } });
      if (hasNameConflict(parsed.data.name, names.map((item) => item.name))) throw new Error('ROLE_NAME_DUPLICATE');
      const role = await tx.roleDefinition.create({
        data: {
          name: parsed.data.name,
          description: parsed.data.description || '',
          isSystem: false,
          baseRole: parsed.data.baseRole,
          permissions: sanitizeRolePermissions(parsed.data.permissions, parsed.data.baseRole),
        },
      });
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PERMISSION_CHANGE',
        entityType: 'RoleDefinition',
        entityId: role.id,
        ipAddress: getClientIp(req),
        summary: `新增角色「${role.name}」`,
      }, tx);
      return role;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'ROLE_NAME_DUPLICATE') {
      return noStoreJson({ error: '该角色名称已存在，不能重复创建' }, { status: 409 });
    }
    throw err;
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `新增角色「${created.name}」`, operator: auth.user.name,
  });
  return noStoreJson({ role: created }, { status: 201 });
}

const updateRoleSchema = z.object({
  id: z.string().min(1),
  name: z.string().trim().min(1, '角色名称不能为空').max(30).optional(),
  description: z.string().trim().max(200).optional(),
  baseRole: z.enum(['ADMIN', 'STAFF']).optional(),
  permissions: z.record(z.string(), z.boolean()).optional(),
});

export async function PATCH(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return withNoStore(auth.error);
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateRoleSchema.safeParse(body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });
  }

  // v2.1.91：**所有**读取与字段计算都放进事务、在 `roles ... FOR UPDATE` 之后做。
  // 旧代码先在事务外读一遍 `roleDefinition` 再算 `nextName` / `nextBaseRole` / `nextPerms` / `description`：
  // 两个管理员同时改同一个角色时，后提交的那笔会用「改前快照」覆盖前一笔刚改的字段（部分更新互相覆盖），
  // 而且 `target` 可能已被并发删除，事务里还在用它的旧值。
  const isBuiltInAdminOf = (role: { isSystem: boolean; baseRole: 'ADMIN' | 'STAFF' }) => role.isSystem && role.baseRole === 'ADMIN';

  let updated: Awaited<ReturnType<typeof prisma.roleDefinition.update>>;
  try {
    updated = await prisma.$transaction(async (tx) => {
      const lockName = 'jh-erp:role-name-unique';
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
      /**
       * v2.1.85：角色的 `baseRole` 会批量下发给成员（`role: saved.baseRole`），把 ADMIN 改成 STAFF 等于
       * 把该角色上所有管理员降成员工。所以在事务内按全库锁序（咨询锁 → `roles` 行锁 → `users` 行锁）
       * 把要判定的行锁齐，再拒掉两种情形：
       *   ① 当前操作人自己绑着这个角色（自己把自己降级，改完就再也改不回来）；
       *   ② 改完账套里没有启用中的 ADMIN 用户（账套永久失去管理员，只能改库恢复）。
       * 启用中的管理员行要显式锁：两笔「不同角色各自 ADMIN→STAFF」并发时，后一笔会在这里排队，
       * 拿到锁后重新数，不会两边都以为「还剩别人」而把管理员清成 0。
       */
      const lockedRoleRow = await tx.$queryRaw<Array<{ id: string }>>`SELECT id FROM roles WHERE id = ${parsed.data.id} FOR UPDATE`;
      if (lockedRoleRow.length === 0) throw new Error('ROLE_NOT_FOUND');
      // 锁后重读整行：后续判定与写入只用这份最新数据
      const target = await tx.roleDefinition.findUnique({ where: { id: parsed.data.id } });
      if (!target) throw new Error('ROLE_NOT_FOUND');
      const isBuiltInAdmin = isBuiltInAdminOf(target as { isSystem: boolean; baseRole: 'ADMIN' | 'STAFF' });
      // v2.2.38：账套管理员不能管理其他管理员账号（users 路由已有同一规则）。
      // 旧代码只拦了用户管理，管理员 A 仍可修改管理员 B 绑定的自定义角色（改权限/基础角色/名称），
      // 变相降权或洗澡其他管理员。这里把“角色已被其他启用中的管理员占用”的情况一并拦下。
      if (!isBuiltInAdmin) {
        const otherBoundAdmin = await tx.user.findFirst({
          where: { customRoleId: target.id, role: 'ADMIN', isActive: true, id: { not: auth.user.userId } },
          select: { id: true },
        });
        if (otherBoundAdmin) throw new Error('ROLE_BOUND_OTHER_ADMIN');
      }
      const nextName = isBuiltInAdmin ? target.name : (parsed.data.name ?? target.name);
      const nextBaseRole = isBuiltInAdmin ? 'ADMIN' : (parsed.data.baseRole ?? target.baseRole);
      const nextPerms = isBuiltInAdmin
        ? buildPermissionMap(true)
        : sanitizeRolePermissions(
            parsed.data.permissions ?? (target.permissions as Record<string, boolean> | undefined),
            nextBaseRole,
          );
      const prevPerms = isBuiltInAdmin
        ? buildPermissionMap(true)
        : sanitizeRolePermissions(
            target.permissions as Record<string, boolean> | undefined,
            target.baseRole,
          );
      const permsChanged = Object.keys(nextPerms).some(
        (k) => Boolean(nextPerms[k]) !== Boolean(prevPerms[k])
      );
      const accessChanged = !isBuiltInAdmin && (nextBaseRole !== target.baseRole || permsChanged);
      const lockedBaseRole = target.baseRole;
      if (lockedBaseRole === 'ADMIN' && nextBaseRole !== 'ADMIN') {
        const operator = await tx.user.findUnique({ where: { id: auth.user.userId }, select: { customRoleId: true } });
        if (operator?.customRoleId === target.id) throw new Error('ROLE_SELF_DEMOTION');
        const activeAdminRows = await tx.$queryRaw<Array<{ id: string }>>`
          SELECT id FROM users WHERE role = 'ADMIN' AND is_active = true ORDER BY id FOR UPDATE
        `;
        const boundUserIds = new Set(
          (await tx.user.findMany({ where: { customRoleId: target.id }, select: { id: true } })).map((user) => user.id)
        );
        const remainingAdmins = activeAdminRows.filter((row) => !boundUserIds.has(row.id)).length;
        if (remainingAdmins < 1) throw new Error('ROLE_LAST_ADMIN');
      }
      const names = await tx.roleDefinition.findMany({ where: { id: { not: target.id } }, select: { name: true } });
      if (hasNameConflict(nextName, names.map((item) => item.name))) throw new Error('ROLE_NAME_DUPLICATE');
      const saved = await tx.roleDefinition.update({
        where: { id: target.id },
        data: {
          name: nextName,
          description: parsed.data.description !== undefined ? parsed.data.description : target.description,
          baseRole: nextBaseRole,
          permissions: nextPerms,
        },
      });
      const affectedUsers = accessChanged
        ? await tx.user.findMany({ where: { customRoleId: saved.id }, select: { id: true } })
        : [];
      // 同步更新已绑定该角色的用户角色标签与基础角色类型
      await tx.user.updateMany({
        where: { customRoleId: saved.id },
        data: {
          roleLabel: saved.name,
          role: saved.baseRole,
          ...(accessChanged ? { sessionVersion: { increment: 1 } } : {}),
        },
      });
      if (affectedUsers.length > 0) {
        await tx.deviceSession.updateMany({
          where: { userId: { in: affectedUsers.map((user) => user.id) }, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      }
      await writeAuditLog({
        userId: auth.user.userId,
        username: auth.user.username,
        action: 'PERMISSION_CHANGE',
        entityType: 'RoleDefinition',
        entityId: saved.id,
        ipAddress: getClientIp(req),
        summary: `更新角色「${saved.name}」的权限配置`,
      }, tx);
      return saved;
    });
  } catch (err) {
    if (err instanceof Error && err.message === 'ROLE_NAME_DUPLICATE') {
      return noStoreJson({ error: '该角色名称已被使用，不能重复保存' }, { status: 409 });
    }
    if (err instanceof Error && err.message === 'ROLE_NOT_FOUND') {
      return noStoreJson({ error: '角色不存在' }, { status: 404 });
    }
    if (err instanceof Error && err.message === 'ROLE_SELF_DEMOTION') {
      return noStoreJson({ error: '不能把当前正在使用的管理员角色降级为普通员工' }, { status: 400 });
    }
    if (err instanceof Error && err.message === 'ROLE_LAST_ADMIN') {
      return noStoreJson(
        { error: '该角色关联着账套里最后一个启用中的管理员，降级后账套将没有管理员；请先指定其他管理员' },
        { status: 400 }
      );
    }
    if (err instanceof Error && err.message === 'ROLE_BOUND_OTHER_ADMIN') {
      return noStoreJson({ error: '账套管理员不能修改其他管理员正在使用的角色' }, { status: 403 });
    }
    throw err;
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `更新角色「${updated.name}」的权限配置`, operator: auth.user.name,
  });
  return noStoreJson({ role: updated });
}

export async function DELETE(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return withNoStore(auth.error);
  enterTenantSchema(auth.user.tenantSchema);

  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) {
    return noStoreJson({ error: '缺少角色 ID' }, { status: 400 });
  }

  const deletion = await prisma.$transaction(async (tx) => {
    // 锁定角色行，避免删除检查与并发分配 customRoleId 之间出现竞态。
    const locked = await tx.$queryRaw<Array<{ id: string }>>`SELECT "id" FROM "roles" WHERE "id" = ${id} FOR UPDATE`;
    if (locked.length === 0) return { state: 'missing' as const };
    const target = await tx.roleDefinition.findUnique({ where: { id } });
    if (!target) return { state: 'missing' as const };
    if (target.isSystem) return { state: 'system' as const };
    const boundUserCount = await tx.user.count({ where: { customRoleId: id } });
    if (boundUserCount > 0) return { state: 'bound' as const, boundUserCount, roleName: target.name };

    await tx.roleDefinition.delete({ where: { id } });
    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PERMISSION_CHANGE',
      entityType: 'RoleDefinition',
      entityId: id,
      ipAddress: getClientIp(req),
      summary: `删除自定义角色「${target.name}」`,
    }, tx);
    return { state: 'deleted' as const, roleName: target.name };
  });

  if (deletion.state === 'missing') return noStoreJson({ error: '角色不存在' }, { status: 404 });
  if (deletion.state === 'system') return noStoreJson({ error: '系统内置角色不可删除，但可编辑权限' }, { status: 400 });
  if (deletion.state === 'bound') {
    return noStoreJson({
      error: `角色「${deletion.roleName}」仍绑定 ${deletion.boundUserCount} 个用户，请先迁移成员后再删除`,
      boundUserCount: deletion.boundUserCount,
    }, { status: 409 });
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `删除自定义角色「${deletion.roleName}」`, operator: auth.user.name,
  });
  return noStoreJson({ ok: true });
}
