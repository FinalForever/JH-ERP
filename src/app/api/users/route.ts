import { NextRequest, NextResponse } from 'next/server';
import { hashPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { UserRole } from '@/generated/prisma/enums';
import { enterTenantSchema, prisma, publicPrisma } from '@/lib/prisma';
import { getClientIp, requireAuth, requireElevatedAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { dispatchTenantNotification } from '@/lib/notifications';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { readJsonBody } from '@/lib/request-json';

export async function GET(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const onlyOptions = req.nextUrl.searchParams.get('options') === '1';
  if (onlyOptions) {
    const users = await prisma.user.findMany({
      where: { isActive: true },
      select: { id: true, name: true, role: true },
      orderBy: { createdAt: 'asc' },
    });
    return NextResponse.json({ items: users });
  }

  const elevated = await requireElevatedAdmin();
  if (elevated.error) return elevated.error;
  enterTenantSchema(elevated.user.tenantSchema);

  const users = await prisma.user.findMany({
    select: {
      id: true,
      username: true,
      name: true,
      phone: true,
      email: true,
      role: true,
      roleLabel: true,
      customRoleId: true,
      isActive: true,
      totpEnabled: true,
      createdAt: true,
    },
    orderBy: { createdAt: 'asc' },
  });
  return NextResponse.json({ items: users });
}

const createUserSchema = z.object({
  username: z.string().trim().min(2, '登录用户名至少 2 个字符').max(32).regex(/^[a-zA-Z0-9_.-]+$/, '登录用户名仅支持字母、数字及 _.-'),
  name: z.string().trim().min(1, '请输入员工姓名').max(32),
  phone: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().max(80).optional().nullable(),
  password: z.string().min(8, '密码至少 8 位').max(64).refine(isValidAccountPassword, USER_PASSWORD_POLICY_ERROR),
  role: z.enum(['ADMIN', 'STAFF']).default('STAFF'),
  customRoleId: z.string().optional().nullable(),
});

export async function POST(req: NextRequest) {
  // 用户创建及管理员角色分配都必须先通过管理员二次验证。
  const auth = await requireElevatedAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = createUserSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数校验失败' }, { status: 400 });
  }

  const existing = await prisma.user.findUnique({ where: { username: parsed.data.username } });
  if (existing) {
    return NextResponse.json({ error: '该登录用户名已存在' }, { status: 409 });
  }

  let resolvedRole: UserRole = parsed.data.role;
  let resolvedRoleLabel: string | null = null;
  let resolvedCustomRoleId: string | null = null;

  if (parsed.data.customRoleId) {
    const roleDef = await prisma.roleDefinition.findUnique({ where: { id: parsed.data.customRoleId } });
    if (!roleDef) {
      return NextResponse.json({ error: '指定的角色不存在' }, { status: 400 });
    }
    resolvedRole = roleDef.baseRole;
    resolvedRoleLabel = roleDef.name;
    resolvedCustomRoleId = roleDef.id;
  }

  const passwordHash = await hashPassword(parsed.data.password);
  const created = await prisma.user.create({
    data: {
      username: parsed.data.username,
      name: parsed.data.name,
      phone: parsed.data.phone || null,
      email: parsed.data.email || null,
      passwordHash,
      role: resolvedRole,
      roleLabel: resolvedRoleLabel,
      customRoleId: resolvedCustomRoleId,
    },
    select: { id: true, username: true, name: true, phone: true, email: true, role: true, roleLabel: true, customRoleId: true, isActive: true, createdAt: true },
  });

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'PERMISSION_CHANGE',
    entityType: 'User',
    entityId: created.id,
    ipAddress: getClientIp(req),
    summary: `新增子用户 ${created.username} (${created.name})，角色: ${created.roleLabel || created.role}`,
  });

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `新增子用户 ${created.username}`, operator: auth.user.name,
  });
  return NextResponse.json({ user: created }, { status: 201 });
}

const updateUserSchema = z.object({
  id: z.string().min(1),
  isActive: z.boolean().optional(),
  role: z.enum(['ADMIN', 'STAFF']).optional(),
  name: z.string().trim().min(1).max(32).optional(),
  phone: z.string().trim().max(30).optional().nullable(),
  email: z.string().trim().max(80).optional().nullable(),
  roleLabel: z.string().trim().max(20).optional().nullable(),
  customRoleId: z.string().optional().nullable(),
  newPassword: z.string().min(8).max(64).refine(isValidAccountPassword, USER_PASSWORD_POLICY_ERROR).optional(),
});

export async function PATCH(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  if (body && typeof body === 'object' && !Array.isArray(body) && Object.prototype.hasOwnProperty.call(body, 'password')) {
    return NextResponse.json({ error: '不支持 password 字段；管理员重设员工密码请使用 newPassword。' }, { status: 400 });
  }
  enterTenantSchema(auth.user.tenantSchema);
  const parsed = updateUserSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数错误' }, { status: 400 });
  }

  const { id, isActive, role, name, phone, email, roleLabel, customRoleId, newPassword } = parsed.data;
  const targetUser = await prisma.user.findUnique({
    where: { id },
    select: { id: true, username: true, role: true },
  });
  if (!targetUser) return NextResponse.json({ error: '用户不存在' }, { status: 404 });

  let customRoleDefinition: { id: string; baseRole: UserRole; name: string } | null = null;
  if (customRoleId) {
    customRoleDefinition = await prisma.roleDefinition.findUnique({
      where: { id: customRoleId },
      select: { id: true, baseRole: true, name: true },
    });
    if (!customRoleDefinition) return NextResponse.json({ error: '指定的角色不存在' }, { status: 400 });
  }
  const resultingRole = customRoleDefinition?.baseRole || role || targetUser.role;
  // v2.1.85：管理员不能把自己降级。直接改 `role: 'STAFF'`、或通过 `customRoleId` 绑到一个 baseRole 为 STAFF 的
  // 自定义角色，最终生效的都是 `resultingRole`；只要它不再是 ADMIN 就拦下。否则改完的瞬间这个账号就失去管理员权限，
  // 而「管理员不能管理其他管理员」的规则又让其他管理员无法把它改回来，账套可能永久没有管理员。
  if (id === auth.user.userId && resultingRole !== 'ADMIN') {
    return NextResponse.json({ error: '不能降级当前正在使用的管理员账号' }, { status: 400 });
  }
  if (id !== auth.user.userId && targetUser.role === 'ADMIN') {
    return NextResponse.json({ error: '账套管理员不能管理其他管理员账号' }, { status: 403 });
  }
  if (newPassword && (id === auth.user.userId || targetUser.role !== 'STAFF' || resultingRole !== 'STAFF')) {
    return NextResponse.json({ error: '强制重设密码仅适用于当前账套内的员工账号；本人请使用「密码与安全」' }, { status: 403 });
  }
  if (isActive !== undefined && id !== auth.user.userId && (targetUser.role !== 'STAFF' || resultingRole !== 'STAFF')) {
    return NextResponse.json({ error: '停用或启用操作仅适用于当前账套内的员工账号' }, { status: 403 });
  }
  if (id === auth.user.userId && isActive === false) {
    return NextResponse.json({ error: '不能停用当前正在使用的管理员账号' }, { status: 400 });
  }

  const data: Record<string, unknown> = {};
  const accessChanged = isActive !== undefined || role !== undefined || customRoleId !== undefined;
  if (isActive !== undefined) data.isActive = isActive;
  if (role !== undefined) data.role = role;
  if (name !== undefined) data.name = name;
  if (phone !== undefined) data.phone = phone || null;
  if (email !== undefined) data.email = email || null;
  if (roleLabel !== undefined) data.roleLabel = roleLabel || null;
  if (customRoleId !== undefined) {
    if (customRoleId) {
      data.customRoleId = customRoleDefinition!.id;
      data.role = customRoleDefinition!.baseRole;
      data.roleLabel = customRoleDefinition!.name;
    } else {
      data.customRoleId = null;
    }
  }
  if (newPassword) data.passwordHash = await hashPassword(newPassword);
  if (newPassword || accessChanged) data.sessionVersion = { increment: 1 };

  const updated = await prisma.$transaction(async (tx) => {
    const saved = await tx.user.update({
      where: { id },
      data,
      select: { id: true, username: true, name: true, phone: true, email: true, role: true, roleLabel: true, customRoleId: true, isActive: true, totpEnabled: true },
    });
      if (typeof name === 'string' && name.trim()) {
      const cleanName = name.trim();
      await Promise.all([
        tx.salesOrder.updateMany({ where: { salespersonId: id }, data: { salespersonName: cleanName } }),
        tx.salesOrder.updateMany({ where: { creatorId: id }, data: { creatorName: cleanName } }),
        tx.purchaseOrder.updateMany({ where: { creatorId: id }, data: { creatorName: cleanName } }),
        tx.fundFlow.updateMany({ where: { salespersonId: id }, data: { salespersonName: cleanName } }),
        tx.fundFlow.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } }),
        tx.inventoryLog.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } }),
        tx.stocktakeOrder.updateMany({ where: { operatorId: id }, data: { operatorName: cleanName } }),
      ]);
    }
    if (newPassword || accessChanged) {
      await tx.deviceSession.updateMany({
        where: { userId: id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return saved;
  });

  if (newPassword && auth.user.tenantId) {
    try {
      const tenant = await publicPrisma.tenant.findUnique({
        where: { id: auth.user.tenantId },
        select: { accountCode: true, email: true },
      });
      if (tenant) {
        const lockKeys = [
          `user:${tenant.accountCode.toLowerCase()}:${targetUser.username.toLowerCase()}`,
          ...(tenant.email ? [`user:${tenant.email.toLowerCase()}:${targetUser.username.toLowerCase()}`] : []),
        ];
        await publicPrisma.loginAttempt.deleteMany({ where: { key: { in: lockKeys } } }).catch(() => {});
      }
    } catch {
      // Password/session changes have already committed; a public lockout cleanup failure must not undo them.
    }
  }

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'PERMISSION_CHANGE',
    entityType: 'User',
    entityId: updated.id,
    ipAddress: getClientIp(req),
    summary: `修改用户 ${updated.username} (启用=${updated.isActive}, 角色=${updated.roleLabel || updated.role}${newPassword ? ', 已重置密码' : ''})`,
  });

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `修改用户 ${updated.username}${newPassword ? '并重置密码' : ''}`, operator: auth.user.name,
  });
  return NextResponse.json({ user: updated });
}

export async function DELETE(req: NextRequest) {
  const auth = await requireElevatedAdmin();
  if (auth.error) return auth.error;
  enterTenantSchema(auth.user.tenantSchema);

  const id = (req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) {
    return NextResponse.json({ error: '缺少用户 ID' }, { status: 400 });
  }
  if (id === auth.user.userId) {
    return NextResponse.json({ error: '不能删除当前正在登录的管理员账号' }, { status: 400 });
  }

  const target = await prisma.user.findUnique({ where: { id }, select: { id: true, username: true, name: true, role: true } });
  if (!target) {
    return NextResponse.json({ error: '用户不存在' }, { status: 404 });
  }
  if (target.role !== 'STAFF') {
    return NextResponse.json({ error: '账套管理员只能删除本账套员工账号，不能管理其他管理员账号' }, { status: 403 });
  }

  await prisma.user.delete({ where: { id } });

  await writeAuditLog({
    userId: auth.user.userId,
    username: auth.user.username,
    action: 'PERMISSION_CHANGE',
    entityType: 'User',
    entityId: id,
    ipAddress: getClientIp(req),
    summary: `删除用户账号 ${target.username} (${target.name})`,
  });

  void dispatchTenantNotification(auth.user.tenantSchema, 'user_changed', {
    detail: `删除用户账号 ${target.username}`, operator: auth.user.name,
  });
  return NextResponse.json({ ok: true });
}
