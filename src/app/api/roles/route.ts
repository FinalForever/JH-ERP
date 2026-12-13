import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireElevatedAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { PRESET_ROLES, buildPermissionMap } from '@/lib/permissions';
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
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  await ensurePresetRoles();

  const roles = await prisma.roleDefinition.findMany({
    include: {
      _count: { select: { users: true } },
    },
    orderBy: [{ isSystem: 'desc' }, { createdAt: 'asc' }],
  });

  return NextResponse.json({
    items: roles.map((r) => ({
      id: r.id,
      name: r.name,
      description: r.description || '',
      isSystem: r.isSystem,
      baseRole: r.baseRole,
      permissions: (r.permissions as Record<string, boolean>) || {},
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
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  await ensurePresetRoles();

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createRoleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });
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
          permissions: parsed.data.permissions || buildPermissionMap(false),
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
      return NextResponse.json({ error: '该角色名称已存在，不能重复创建' }, { status: 409 });
    }
    throw err;
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `新增角色「${created.name}」`, operator: auth.user.name,
  });
  return NextResponse.json({ role: created }, { status: 201 });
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
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateRoleSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });
  }

  const target = await prisma.roleDefinition.findUnique({ where: { id: parsed.data.id } });
  if (!target) {
    return NextResponse.json({ error: '角色不存在' }, { status: 404 });
  }

  const isBuiltInAdmin = target.isSystem && target.baseRole === 'ADMIN';
  const nextName = isBuiltInAdmin ? target.name : (parsed.data.name ?? target.name);
  const nextBaseRole = isBuiltInAdmin ? 'ADMIN' : (parsed.data.baseRole ?? target.baseRole);
  const nextPerms = isBuiltInAdmin
    ? buildPermissionMap(true)
    : (parsed.data.permissions ?? (target.permissions as Record<string, boolean>));
  const accessChanged = parsed.data.baseRole !== undefined || parsed.data.permissions !== undefined;

  let updated: Awaited<ReturnType<typeof prisma.roleDefinition.update>>;
  try {
    updated = await prisma.$transaction(async (tx) => {
      const lockName = 'jh-erp:role-name-unique';
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockName})) IS NULL AS locked`;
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
      return NextResponse.json({ error: '该角色名称已被使用，不能重复保存' }, { status: 409 });
    }
    throw err;
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `更新角色「${updated.name}」的权限配置`, operator: auth.user.name,
  });
  return NextResponse.json({ role: updated });
}

export async function DELETE(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) {
    return NextResponse.json({ error: '缺少角色 ID' }, { status: 400 });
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

  if (deletion.state === 'missing') return NextResponse.json({ error: '角色不存在' }, { status: 404 });
  if (deletion.state === 'system') return NextResponse.json({ error: '系统内置角色不可删除，但可编辑权限' }, { status: 400 });
  if (deletion.state === 'bound') {
    return NextResponse.json({
      error: `角色「${deletion.roleName}」仍绑定 ${deletion.boundUserCount} 个用户，请先迁移成员后再删除`,
      boundUserCount: deletion.boundUserCount,
    }, { status: 409 });
  }

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `删除自定义角色「${deletion.roleName}」`, operator: auth.user.name,
  });
  return NextResponse.json({ ok: true });
}
