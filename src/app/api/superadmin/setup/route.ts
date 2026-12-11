import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { NextRequest, NextResponse } from 'next/server';
import { hashPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { isPasswordWithinBcryptLimit, PASSWORD_TOO_MANY_BYTES_ERROR } from '@/lib/password-policy';
import { UserRole } from '@/generated/prisma/enums';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import {
  createPlatformAdminSession,
  generateTotpSetup,
  getClientIp,
  setElevatedCookie,
  setSessionCookie,
  signElevatedToken,
  signSessionToken,
  verifyTotpCode,
} from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { isBootstrapContention } from '@/lib/superadmin-bootstrap';
import { readJsonBody } from '@/lib/request-json';

/**
 * 独立平台超级管理员一次性首次引导初始化接口：
 * - 不在 .env 中存放任何超级管理员账号或明文密码；
 * - 仅当数据库 platform_admins 表为空（首次部署或刚升级）时可用；
 * - 一旦创建首位超级管理员，本接口永久锁死返回 403，禁止重复调用。
 */
export async function GET() {
  const count = await publicPrisma.platformAdmin.count();
  if (count > 0) {
    return NextResponse.json({ initialized: true }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const setup = await generateTotpSetup('platform-admin', '嘉恒进销存·超级管理台');
  return NextResponse.json(
    {
      initialized: false,
      totpSetup: {
        secret: setup.secret,
        qrCodeDataUrl: setup.qrCodeDataUrl,
      },
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

const setupSchema = z.object({
  username: z
    .string()
    .trim()
    .min(3, '超管用户名至少 3 位')
    .max(32, '超管用户名最多 32 位')
    .regex(/^[a-zA-Z0-9_.-]+$/, '超管用户名仅支持字母、数字及 _.-'),
  name: z.string().trim().min(1).max(32).default('超级管理员'),
  password: z
    .string()
    .min(10, '为保障平台安全，超级管理员密码至少 10 位')
    .max(64)
    .refine((v) => /[a-zA-Z]/.test(v) && /\d/.test(v), '密码须同时包含字母与数字')
    .refine(isPasswordWithinBcryptLimit, PASSWORD_TOO_MANY_BYTES_ERROR),
  enableTotp: z.boolean().optional().default(false),
  totpSecret: z.string().optional(),
  totpCode: z.string().trim().optional(),
});

export async function POST(req: NextRequest) {
  // v2.1.23：与登录 / 注册共用按 IP 的全局限流（PostgreSQL 共享计数）
  const limited = await enforceAuthRateLimit(getClientIp(req));
  if (limited) return limited;
  // 严格检查：仅当尚无超级管理员时允许一次性初始化
  const existingCount = await publicPrisma.platformAdmin.count();
  if (existingCount > 0) {
    return NextResponse.json(
      { error: '平台超级管理员已完成初始化，禁止重复创建' },
      { status: 403 }
    );
  }

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = setupSchema.safeParse(body);
  if (!parsed.success) {
    return NextResponse.json({ error: parsed.error.issues[0]?.message || '参数校验失败' }, { status: 400 });
  }

  const { username, name, password, enableTotp, totpSecret, totpCode } = parsed.data;

  let finalTotpEnabled = false;
  let finalTotpSecret: string | null = null;
  if (enableTotp) {
    if (!totpSecret || !totpCode || !verifyTotpCode(totpCode, totpSecret)) {
      return NextResponse.json(
        { error: '2FA 动态口令校验失败，请核对手机验证器 6 位数字后重试' },
        { status: 400 }
      );
    }
    finalTotpEnabled = true;
    finalTotpSecret = totpSecret;
  }

  const passwordHash = await hashPassword(password);

  // Transaction-scoped advisory lock makes the one-time bootstrap atomic across workers.
  let created;
  try {
    created = await publicPrisma.$transaction(async (tx) => {
      // The PostgreSQL lock function returns void; expose a boolean so Prisma can deserialize the result.
      // v2.1.25（N6）：改用 try-lock。并发初始化时只有拿到锁的请求继续，其余立即返回 409，
      // 不再排队等锁直到 Prisma 交互式事务超时（P2028 → 500）。
      const [lock] = await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_try_advisory_xact_lock(7812345601) AS locked`;
      if (!lock?.locked) throw new Error('BOOTSTRAP_IN_PROGRESS');
      const count = await tx.platformAdmin.count();
      if (count > 0) throw new Error('BOOTSTRAP_ALREADY_DONE');
      // Keep this first-deployment default under the same lock to avoid concurrent upsert races.
      await tx.platformSetting.upsert({
        where: { id: 1 },
        update: {},
        create: { id: 1, allowPublicRegistration: false, registrationInviteCode: '' },
      });
      return tx.platformAdmin.create({
        data: { username, passwordHash, name, isActive: true, totpEnabled: finalTotpEnabled, totpSecret: finalTotpSecret, sessionVersion: 0 },
      });
    }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 15_000 });
  } catch (error) {
    if (error instanceof Error && error.message === 'BOOTSTRAP_ALREADY_DONE') {
      return NextResponse.json({ error: '平台超级管理员已完成初始化，禁止重复创建' }, { status: 403 });
    }
    if (isBootstrapContention(error)) {
      return NextResponse.json(
        { error: '另一个超级管理员初始化请求正在处理，请稍后刷新页面查看结果' },
        { status: 409, headers: { 'Retry-After': '3' } },
      );
    }
    throw error;
  }
  enterTenantSchema('public');
    await writeAuditLog({
    username: created.username,
    action: 'SUPERADMIN_INIT',
    entityType: 'PlatformAdmin',
    entityId: created.id,
    ipAddress: getClientIp(req),
    summary: `完成平台超级管理员首次一次性初始化（账号：${created.username}，2FA：${finalTotpEnabled ? '已绑定' : '未开启'}）`,
  });

  const token = await signSessionToken({
    userId: created.id,
    username: created.username,
    name: created.name,
    role: UserRole.ADMIN,
    tenantSchema: 'public',
    isSuperAdmin: true,
    sessionVersion: created.sessionVersion,
    sessionId: await createPlatformAdminSession(created.id),
  });
  const elevatedToken = await signElevatedToken({ userId: created.id, tenantSchema: 'public', sessionVersion: created.sessionVersion });

  const res = NextResponse.json(
    {
      ok: true,
      admin: {
        id: created.id,
        username: created.username,
        name: created.name,
        totpEnabled: created.totpEnabled,
      },
    },
    { status: 201 }
  );
  await setSessionCookie(res, token, { sessionOnly: true });
  await setElevatedCookie(res, elevatedToken, { sessionOnly: true });
  return res;
}
