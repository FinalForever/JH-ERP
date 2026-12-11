import { NextRequest, NextResponse } from 'next/server';
import { z } from 'zod';
import { isPasswordWithinBcryptLimit, PASSWORD_TOO_MANY_BYTES_ERROR } from '@/lib/password-policy';
import { getClientIp } from '@/lib/auth';
import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { checkInviteLockout, consumeInviteCode, maskInviteCode, recordInviteFailure, releaseInviteCode } from '@/lib/registration-invite';
import { ensurePlatformBootstrap, provisionTenantAccount, publicTenantErrorMessage } from '@/lib/tenant';
import { publicTenantHttpStatus } from '@/lib/tenant-registration-errors';
import { publicPrisma } from '@/lib/prisma';
import { readJsonBody } from '@/lib/request-json';
import { isLoginAttemptBusyError, loginAttemptBusyResponse } from '@/lib/login-attempts';

/**
 * 公开接口：查询当前是否允许自主注册新主账号（由超级管理员随时开启或关闭）
 */
export async function GET() {
  const setting = await ensurePlatformBootstrap();
  return NextResponse.json(
    {
      allowPublicRegistration: setting.allowPublicRegistration,
      requireInviteCode: Boolean(setting.requireInviteCode),
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

const registerSchema = z.object({
  accountCode: z.string().trim().min(3, '主账号至少 3 个字符').max(32),
  email: z.string().trim().max(80).optional().nullable(),
  shopName: z.string().trim().min(1, '请输入企业或店铺名称').max(60),
  adminUsername: z.string().trim().min(2, '管理员用户名至少 2 个字符').max(32).default('admin'),
  adminName: z.string().trim().min(1, '请输入管理员姓名').max(32).default('管理员'),
  adminPassword: z.string().min(8, '登录密码至少 8 位').max(64).refine(isPasswordWithinBcryptLimit, PASSWORD_TOO_MANY_BYTES_ERROR),
  inviteCode: z.string().trim().max(40).optional(),
});

/**
 * 公开接口：当且仅当超级管理员开启「允许自主注册」时，允许注册新主账号并分配独立隔离数据库
 */
export async function POST(req: NextRequest) {
  // v2.1.23：与登录 / 超管初始化共用按 IP 的全局限流（PostgreSQL 共享计数）
  const limited = await enforceAuthRateLimit(getClientIp(req));
  if (limited) return limited;
  const setting = await ensurePlatformBootstrap();
  if (!setting.allowPublicRegistration) {
    return NextResponse.json(
      { error: '当前系统已关闭自主注册，请联系平台管理员开通主账号' },
      { status: 403 }
    );
  }

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = registerSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '注册信息有误' }, { status: 400 });
  }

  // v1.52：邀请码有有效期与次数限制；错误邀请码计入防暴力破解锁定
  let inviteId: string | null = null;
  let inviteCodeUsed = '';
  const ip = getClientIp(req);
  if (setting.requireInviteCode) {
    const lock = await checkInviteLockout(ip);
    if (lock.locked) {
      return NextResponse.json({ error: `邀请码错误次数过多，请 ${lock.remainingMin} 分钟后再试` }, { status: 429 });
    }
    const consumed = await consumeInviteCode(parsed.data.inviteCode || '');
    if (!consumed.ok) {
      // 只有「不存在的邀请码」计入猜测防护；过期/用完/停用说明对方拿到的是真码，不锁人
      if (consumed.unknownCode) {
        try {
          await recordInviteFailure(ip);
        } catch (error) {
          if (isLoginAttemptBusyError(error)) return loginAttemptBusyResponse();
          throw error;
        }
      }
      return NextResponse.json({ error: consumed.error }, { status: 403 });
    }
    inviteId = consumed.id;
    // v2.1.54：审计只记邀请码记录 ID 与掩码，不保留可再次使用的邀请码明文
    inviteCodeUsed = `${maskInviteCode(parsed.data.inviteCode || '')}（记录 ${consumed.id}）`;
  }

  try {
    const tenant = await provisionTenantAccount(parsed.data);
    await publicPrisma.auditLog.create({
      data: {
        username: `register:${tenant.accountCode}`,
        action: 'TENANT_REGISTER',
        entityType: 'Tenant',
        entityId: tenant.id,
        ipAddress: ip,
        summary: `自助注册新主账号 ${tenant.accountCode}（${tenant.shopName}），独立数据库空间: ${tenant.schemaName}${inviteCodeUsed ? `，使用邀请码 ${inviteCodeUsed}` : ''}`,
      },
    });
    return NextResponse.json(
      {
        ok: true,
        accountCode: tenant.accountCode,
        adminUsername: parsed.data.adminUsername,
        message: '主账号注册成功，已为您分配独立数据库空间！',
      },
      { status: 201 }
    );
  } catch (err) {
    if (inviteId) await releaseInviteCode(inviteId).catch(() => {});
    const status = publicTenantHttpStatus(err);
    return NextResponse.json(
      { error: publicTenantErrorMessage(err, '注册主账号失败') },
      { status, ...(status === 503 ? { headers: { 'Retry-After': '5' } } : {}) }
    );
  }
}
