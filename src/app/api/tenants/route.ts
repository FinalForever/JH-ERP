import { NextRequest } from 'next/server';
import { Prisma } from '@/generated/prisma/client';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { z } from 'zod';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { enterTenantSchema, getPrismaForSchema, publicPrisma } from '@/lib/prisma';
import { getClientIp, requireSuperAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';
import { createTenantBackup } from '@/lib/tenant-backup';
import { archiveTenantSchema, ensurePlatformBootstrap, provisionTenantAccount, publicTenantErrorMessage } from '@/lib/tenant';
import { publicTenantHttpStatus } from '@/lib/tenant-registration-errors';
import { readJsonBody } from '@/lib/request-json';

/**
 * 独立平台超级管理员专属：查看所有主账号、控制自主注册开关、手动开通/停用/删除主账号
 */
export async function GET() {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  const platformSetting = await ensurePlatformBootstrap();
  const tenants = await publicPrisma.tenant.findMany({
    orderBy: [{ isOwner: 'desc' }, { createdAt: 'asc' }],
  });

  // 统计各独立账套下的用户数（安全隔离读取，仅统计人数，不暴露任何业务单据）
  // v2.2.73：限制最大并发度为 4，避免多租户场景同时向数据库连接预算池突发申请连接
  const TENANT_COUNT_CONCURRENCY = 4;
  const enriched: Array<(typeof tenants)[number] & { userCount: number }> = new Array(tenants.length);
  let cursor = 0;
  const workers = Math.min(TENANT_COUNT_CONCURRENCY, tenants.length);
  await Promise.all(
    Array.from({ length: workers }, async () => {
      while (true) {
        const idx = cursor++;
        if (idx >= tenants.length) break;
        const t = tenants[idx];
        try {
          const tp = getPrismaForSchema(t.schemaName);
          const userCount = await tp.user.count();
          enriched[idx] = { ...t, userCount };
        } catch {
          enriched[idx] = { ...t, userCount: 0 };
        }
      }
    })
  );

  return noStoreJson({
    platformSetting: {
      allowPublicRegistration: platformSetting.allowPublicRegistration,
      requireInviteCode: platformSetting.requireInviteCode,
    },
    tenants: enriched,
  });
}

const createTenantSchema = z.object({
  accountCode: z.string().trim().min(3, '主账号至少 3 个字符').max(32),
  email: z.string().trim().max(80).optional().nullable(),
  shopName: z.string().trim().min(1, '请输入企业或店铺名称').max(60),
  adminUsername: z.string().trim().min(2, '管理员用户名至少 2 个字符').max(32).default('admin'),
  adminName: z.string().trim().min(1, '请输入管理员姓名').max(32).default('管理员'),
  adminPassword: z.string().refine(isValidAccountPassword, USER_PASSWORD_POLICY_ERROR),
});

export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  const parsed = createTenantSchema.safeParse(body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '参数校验失败' }, { status: 400 });
  }

  // v2.2.78（M2）：创建账套会拉起子进程 DDL，属于超管高危写操作，与删除/启停账套统一要求二次验证。
  const createReauthError = await verifySuperAdminReauth({
    userId: auth.user.userId,
    ip: getClientIp(req),
    password: (body as Record<string, unknown>).password,
    totpCode: (body as Record<string, unknown>).totpCode,
    actionLabel: '创建账套',
  });
  if (createReauthError) return withNoStore(createReauthError);

  try {
    const tenant = await provisionTenantAccount(parsed.data);
    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'TENANT_CREATE',
      entityType: 'Tenant',
      entityId: tenant.id,
      ipAddress: getClientIp(req),
      summary: `超级管理员开通新主账号 ${tenant.accountCode}（${tenant.shopName}），独立数据库空间: ${tenant.schemaName}`,
    });
    return noStoreJson({ tenant }, { status: 201 });
  } catch (err) {
    const status = publicTenantHttpStatus(err);
    return noStoreJson(
      { error: publicTenantErrorMessage(err, '创建主账号失败') },
      { status, ...(status === 503 ? { headers: { 'Retry-After': '5' } } : {}) }
    );
  }
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  await ensurePlatformBootstrap();
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;

  // 1. 更新平台注册开关与邀请码
  if (body.action === 'platform_settings') {
    // v2.2.78（M2）：修改平台注册开关/邀请码要求超管二次验证
    const settingsReauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip: getClientIp(req),
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: '修改平台设置',
    });
    if (settingsReauthError) return withNoStore(settingsReauthError);
    const allowPublicRegistration = Boolean(body.allowPublicRegistration);
    // v1.52：邀请码改为列表管理（有效期 + 次数），这里只保存「是否必须邀请码」
    const requireInviteCode = Boolean(body.requireInviteCode);

    // v2.1.90：只回传这两个开关。旧代码不带 select，把整行 PlatformSetting 解密后下发，
    // 通知 SMTP / Webhook / Telegram 凭据与秘钥字段一起进了响应体。
    const updated = await publicPrisma.platformSetting.upsert({
      where: { id: 1 },
      update: { allowPublicRegistration, requireInviteCode },
      create: { id: 1, allowPublicRegistration, requireInviteCode },
      select: { allowPublicRegistration: true, requireInviteCode: true },
    });

    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'SETTINGS_UPDATE',
      entityType: 'PlatformSetting',
      entityId: '1',
      ipAddress: getClientIp(req),
      summary: `超级管理员更新自主注册开关：${allowPublicRegistration ? '已开启' : '已关闭'}${requireInviteCode ? '（须使用邀请码）' : '（无需邀请码）'}`,
    });

    return noStoreJson({ platformSetting: updated });
  }

  // v1.52：修改账套备注（仅超管可见）
  if (body.action === 'remark') {
    // v2.2.78（M2）：修改账套备注要求超管二次验证
    const remarkReauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip: getClientIp(req),
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: '修改账套备注',
    });
    if (remarkReauthError) return withNoStore(remarkReauthError);
    const target = await publicPrisma.tenant.findUnique({ where: { id: String(body.id || '') } });
    if (!target) return noStoreJson({ error: '主账号不存在' }, { status: 404 });
    const remark = String(body.remark ?? '').trim().slice(0, 200);
    let updated;
    try {
      updated = await publicPrisma.tenant.update({ where: { id: target.id }, data: { remark } });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        return noStoreJson({ error: '主账号不存在' }, { status: 404 });
      }
      throw err;
    }
    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'TENANT_UPDATE',
      entityType: 'Tenant',
      entityId: target.id,
      ipAddress: getClientIp(req),
      summary: `超级管理员修改主账号 ${target.accountCode} 的备注：${remark || '（清空）'}`,
    });
    return noStoreJson({ tenant: updated });
  }

  // 2. 停用 / 启用指定主账号
  if (body.id && typeof body.isActive === 'boolean') {
    const target = await publicPrisma.tenant.findUnique({ where: { id: String(body.id) } });
    if (!target) {
      return noStoreJson({ error: '主账号不存在' }, { status: 404 });
    }
    if (target.isOwner && !body.isActive) {
      return noStoreJson({ error: '不能停用平台初始主账套' }, { status: 400 });
    }
    // v2.2.38：停用/启用整租户会让该账套所有人立即无法登录，属于超管高危操作，
    // 必须与删除账套一样验证超级管理员登录密码（已开启 2FA 时还需动态口令）。
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip: getClientIp(req),
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: body.isActive ? '启用账套' : '停用账套',
    });
    if (reauthError) return withNoStore(reauthError);
    let updated;
    try {
      updated = await publicPrisma.tenant.update({
        where: { id: target.id },
        data: { isActive: body.isActive },
      });
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2025') {
        return noStoreJson({ error: '主账号不存在' }, { status: 404 });
      }
      throw err;
    }

    enterTenantSchema('public');
    await writeAuditLog({
      username: auth.user.username,
      action: 'TENANT_UPDATE',
      entityType: 'Tenant',
      entityId: updated.id,
      ipAddress: getClientIp(req),
      summary: `超级管理员${body.isActive ? '启用' : '停用'}主账号 ${updated.accountCode}`,
    });

    return noStoreJson({ tenant: updated });
  }

  return noStoreJson({ error: '无效的操作请求' }, { status: 400 });
}

export async function DELETE(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  const id = String(body.id || req.nextUrl.searchParams.get('id') || '').trim();
  if (!id) {
    return noStoreJson({ error: '缺少主账号 ID' }, { status: 400 });
  }

  const target = await publicPrisma.tenant.findUnique({ where: { id } });
  if (!target) {
    return noStoreJson({ error: '主账号不存在' }, { status: 404 });
  }
  if (target.isOwner || target.schemaName === 'public') {
    return noStoreJson({ error: '禁止删除平台初始主账套（public）' }, { status: 400 });
  }
  if (String(body.confirmAccountCode || '').trim() !== target.accountCode) {
    return noStoreJson({ error: '请输入要删除的主账号标识以确认' }, { status: 400 });
  }

  // v1.52：删除账套必须验证超级管理员密码，已开启 2FA 时还要动态口令
  const ip = getClientIp(req);
  const reauthError = await verifySuperAdminReauth({
    userId: auth.user.userId,
    ip,
    password: body.password,
    totpCode: body.totpCode,
    actionLabel: '删除账套',
  });
  if (reauthError) return withNoStore(reauthError);

  // 默认在删除前保留一份最终备份（超级管理员可在「账套备份」里恢复到新账套或删除）
  const keepFinalBackup = body.keepFinalBackup !== false;
  let finalBackupId: string | null = null;
  if (keepFinalBackup) {
    try {
      const b = await createTenantBackup(
        { id: target.id, schemaName: target.schemaName, accountCode: target.accountCode, shopName: target.shopName },
        { kind: 'PRE_DELETE', createdBy: auth.user.username, note: '删除账套前的最终备份' },
      );
      finalBackupId = b.id;
    } catch (err) {
      console.error('[ERP][TENANT-BACKUP] 删除前最终备份失败：', err instanceof Error ? err.message : err);
      return noStoreJson({ error: '删除前的最终备份失败，已取消删除。可取消勾选「保留最终备份」后再删除。' }, { status: 500 });
    }
  }

  // Provisioner commits schema rename, archive snapshot and tenant-row removal atomically.
  await archiveTenantSchema(target.schemaName);
  await publicPrisma.tenantBackupPolicy.deleteMany({ where: { tenantId: target.id } });

  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'TENANT_DELETE',
    entityType: 'Tenant',
    entityId: target.id,
    ipAddress: ip,
    summary: `超级管理员（已验证密码${body.totpCode ? '与 2FA' : ''}）删除主账号 ${target.accountCode} 并归档其独立数据库空间 ${target.schemaName}（数据保留，物理删除需维护人员处理）${finalBackupId ? '，已保留最终备份' : '，未保留备份'}`,
  });

  return noStoreJson({ ok: true, finalBackupId });
}
