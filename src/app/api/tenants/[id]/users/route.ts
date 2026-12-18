import { NextRequest } from 'next/server';
import { Prisma } from '@/generated/prisma/client';
import { noStoreJson } from '@/lib/api-cache';
import { hashPassword } from '@/lib/password-hash';
import { enterTenantSchema, getPrismaForSchema, publicPrisma } from '@/lib/prisma';
import { getClientIp, requireSuperAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { readJsonBody } from '@/lib/request-json';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';

/**
 * 超级管理员跨租户账号管理：
 * - GET：查看指定主账号（独立 Schema）下的全部管理员与员工账号（不涉及任何业务单据数据）
 * - PATCH：强制修改/重置密码、强制解绑 2FA、解除登录爆破锁定、启用/停用子账号
 */
export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;

  const { id } = await context.params;
  const tenant = await publicPrisma.tenant.findUnique({ where: { id } });
  if (!tenant) {
    return noStoreJson({ error: '主账号不存在' }, { status: 404 });
  }

  const tp = getPrismaForSchema(tenant.schemaName);
  const users = await tp.user.findMany({
    orderBy: [{ role: 'asc' }, { createdAt: 'asc' }],
    select: {
      id: true,
      username: true,
      name: true,
      phone: true,
      email: true,
      role: true,
      roleLabel: true,
      isActive: true,
      totpEnabled: true,
      createdAt: true,
      customRole: { select: { name: true } },
    },
  });

  return noStoreJson({
    tenant: {
      id: tenant.id,
      accountCode: tenant.accountCode,
      email: tenant.email,
      shopName: tenant.shopName,
      schemaName: tenant.schemaName,
      isActive: tenant.isActive,
    },
    users: users.map((u) => ({
      id: u.id,
      username: u.username,
      name: u.name,
      phone: u.phone,
      email: u.email,
      role: u.role,
      roleLabel: u.customRole?.name || u.roleLabel || (u.role === 'ADMIN' ? '管理员' : '员工'),
      isActive: u.isActive,
      totpEnabled: u.totpEnabled,
      createdAt: u.createdAt,
    })),
  });
}

export async function PATCH(
  req: NextRequest,
  context: { params: Promise<{ id: string }> }
) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;

  const { id } = await context.params;
  const tenant = await publicPrisma.tenant.findUnique({ where: { id } });
  if (!tenant) {
    return noStoreJson({ error: '主账号不存在' }, { status: 404 });
  }

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const action = String(body.action || '');
  const userId = String(body.userId || '');

  if (!userId) {
    return noStoreJson({ error: '缺少目标用户 ID' }, { status: 400 });
  }

  const tp = getPrismaForSchema(tenant.schemaName);
  const targetUser = await tp.user.findUnique({
    where: { id: userId },
    select: { id: true, username: true, name: true, role: true, isActive: true },
  });
  if (!targetUser) {
    return noStoreJson({ error: '目标用户不存在' }, { status: 404 });
  }

  const ip = getClientIp(req);

  // v2.2.38：强制重置密码、解绑 2FA、启用/停用子账号都是超管高危操作，必须验证超级管理员登录密码
  // （已开启 2FA 时还需动态口令），与删除账套保持同一安全边界。
  const highRiskActionLabels: Record<string, string> = {
    reset_password: '重置用户密码',
    reset_2fa: '解绑用户 2FA',
    toggle_active: '启用/停用用户账号',
  };
  const reauthLabel = highRiskActionLabels[action];
  if (reauthLabel) {
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip,
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: reauthLabel,
    });
    if (reauthError) return reauthError;
  }

  // 1. 强制修改/重置密码（同时清除该账号的登录锁定记录）
  if (action === 'reset_password') {
    const newPassword = String(body.newPassword || '');
    if (!isValidAccountPassword(newPassword)) {
      return noStoreJson({ error: USER_PASSWORD_POLICY_ERROR }, { status: 400 });
    }
    const passwordHash = await hashPassword(newPassword);
    try {
      await tp.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: targetUser.id },
          data: { passwordHash, sessionVersion: { increment: 1 } },
        });
        await tx.deviceSession.updateMany({
          where: { userId: targetUser.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        return noStoreJson({ error: '目标用户不存在' }, { status: 404 });
      }
      throw err;
    }

    // 自动清除可能存在的登录爆破锁定记录，确保重置后可立即登录
    const lockKeys = [
      `user:${tenant.accountCode.toLowerCase()}:${targetUser.username.toLowerCase()}`,
      ...(tenant.email ? [`user:${tenant.email.toLowerCase()}:${targetUser.username.toLowerCase()}`] : []),
    ];
    await publicPrisma.loginAttempt.deleteMany({ where: { key: { in: lockKeys } } }).catch(() => {});

    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'SUPERADMIN_RESET_PASSWORD',
      entityType: 'User',
      entityId: targetUser.id,
      ipAddress: ip,
      summary: `超级管理员强制重置主账号 ${tenant.accountCode} 下用户 ${targetUser.username}（${targetUser.name}）的登录密码`,
    });

    return noStoreJson({ ok: true, message: `已强制修改 ${targetUser.username} 的密码并解除登录锁定` });
  }

  // 2. 强制关闭/解绑 2FA 双重验证（找回丢失验证器的账号）
  if (action === 'reset_2fa') {
    try {
      await tp.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: targetUser.id },
          data: { totpEnabled: false, totpSecret: null, sessionVersion: { increment: 1 } },
        });
        await tx.deviceSession.updateMany({
          where: { userId: targetUser.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        return noStoreJson({ error: '目标用户不存在' }, { status: 404 });
      }
      throw err;
    }

    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'SUPERADMIN_RESET_2FA',
      entityType: 'User',
      entityId: targetUser.id,
      ipAddress: ip,
      summary: `超级管理员强制解绑主账号 ${tenant.accountCode} 下用户 ${targetUser.username} 的 2FA 双重验证`,
    });

    return noStoreJson({ ok: true, message: `已强制解绑 ${targetUser.username} 的 2FA 双重验证` });
  }

  // 3. 解除登录锁定
  if (action === 'unlock_login') {
    const lockKeys = [
      `user:${tenant.accountCode.toLowerCase()}:${targetUser.username.toLowerCase()}`,
      ...(tenant.email ? [`user:${tenant.email.toLowerCase()}:${targetUser.username.toLowerCase()}`] : []),
    ];
    await publicPrisma.loginAttempt.deleteMany({ where: { key: { in: lockKeys } } });

    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'SUPERADMIN_UNLOCK_LOGIN',
      entityType: 'User',
      entityId: targetUser.id,
      ipAddress: ip,
      summary: `超级管理员解除主账号 ${tenant.accountCode} 下用户 ${targetUser.username} 的登录锁定`,
    });

    return noStoreJson({ ok: true, message: `已解除 ${targetUser.username} 的登录锁定状态` });
  }

  // 4. 启用 / 停用子账号
  if (action === 'toggle_active' && typeof body.isActive === 'boolean') {
    try {
      await tp.$transaction(async (tx) => {
        await tx.user.update({
          where: { id: targetUser.id },
          data: { isActive: body.isActive, sessionVersion: { increment: 1 } },
        });
        await tx.deviceSession.updateMany({
          where: { userId: targetUser.id, revokedAt: null },
          data: { revokedAt: new Date() },
        });
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        return noStoreJson({ error: '目标用户不存在' }, { status: 404 });
      }
      throw err;
    }

    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'TENANT_UPDATE',
      entityType: 'User',
      entityId: targetUser.id,
      ipAddress: ip,
      summary: `超级管理员${body.isActive ? '启用' : '停用'}主账号 ${tenant.accountCode} 下用户 ${targetUser.username}`,
    });

    return noStoreJson({ ok: true, message: `已${body.isActive ? '启用' : '停用'}账号 ${targetUser.username}` });
  }

  return noStoreJson({ error: '无效的操作类型' }, { status: 400 });
}
