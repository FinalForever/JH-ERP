import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { noStoreJson } from '@/lib/api-cache';
import { NextRequest } from 'next/server';
import { hashPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { isPasswordWithinBcryptLimit, PASSWORD_TOO_MANY_BYTES_ERROR } from '@/lib/password-policy';
import { UserRole } from '@/generated/prisma/enums';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import {
  clearElevatedCookie,
  createPlatformAdminSession,
  generateTotpSetup,
  getClientIp,
  setSessionCookie,
  signSessionToken,
  verifyTotpCode,
} from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { isBootstrapContention } from '@/lib/superadmin-bootstrap';
import { readJsonBody } from '@/lib/request-json';
import {
  clearSetupState,
  ensureSetupTokenLogged,
  getPendingTotpSecret,
  persistSetupState,
  setPendingTotpSecret,
  verifySetupToken,
} from '@/lib/superadmin-setup-token';

/**
 * 独立平台超级管理员一次性首次引导初始化接口：
 * - 不在 .env 中存放任何超级管理员账号或明文密码；
 * - 仅当数据库 platform_admins 表为空（首次部署或刚升级）时可用；
 * - v2.2.78（H1）：必须提交一次性 bootstrap 初始化令牌（环境变量 SUPERADMIN_SETUP_TOKEN 或服务端日志打印的随机令牌），
 *   强制绑定 2FA；GET 不再下发 TOTP 密钥与二维码（改为 POST action=init-totp 一次性生成并回显）；
 * - 一旦创建首位超级管理员，本接口永久锁死返回 403，禁止重复调用。
 */
export async function GET() {
  const count = await publicPrisma.platformAdmin.count();
  if (count > 0) {
    return noStoreJson({ initialized: true }, { headers: { 'Cache-Control': 'no-store' } });
  }

  const { source } = await ensureSetupTokenLogged();
  return noStoreJson(
    {
      initialized: false,
      setupTokenRequired: true,
      setupTokenSource: source,
    },
    { headers: { 'Cache-Control': 'no-store' } }
  );
}

const initTotpSchema = z.object({
  action: z.literal('init-totp'),
  setupToken: z.string().trim().min(1, '请输入首次初始化令牌'),
});

const setupSchema = z.object({
  setupToken: z.string().trim().min(1, '请输入首次初始化令牌（见服务端日志或 SUPERADMIN_SETUP_TOKEN 环境变量）'),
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
  enableTotp: z.boolean().optional(),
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
    return noStoreJson(
      { error: '平台超级管理员已完成初始化，禁止重复创建' },
      { status: 403 }
    );
  }

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return noStoreJson({ error: '请求格式错误' }, { status: 400 });
  }

  const { source } = await ensureSetupTokenLogged();

  // v2.2.78（H1）：2FA 绑定密钥改为 POST 一次性生成（同样校验初始化令牌），GET 不再泄露 secret/二维码
  if ((body as { action?: unknown }).action === 'init-totp') {
    const parsedTotpInit = initTotpSchema.safeParse(body);
    if (!parsedTotpInit.success) {
      return noStoreJson({ error: parsedTotpInit.error.issues[0]?.message || '参数校验失败' }, { status: 400 });
    }
    if (!verifySetupToken(parsedTotpInit.data.setupToken)) {
      return noStoreJson(
        { error: source === 'env' ? '初始化令牌不正确，请核对 SUPERADMIN_SETUP_TOKEN 环境变量' : '初始化令牌不正确，请查看服务端日志中的 [ERP][SUPERADMIN-SETUP] 令牌' },
        { status: 403 }
      );
    }
    const setup = await generateTotpSetup('platform-admin', '嘉恒进销存·超级管理台');
    setPendingTotpSecret(setup.secret);
    // v2.2.78（P2）：待绑定 2FA 密钥加密落库，重启/多实例后仍可完成提交
    await persistSetupState();
    return noStoreJson(
      {
        ok: true,
        totpSetup: {
          secret: setup.secret,
          qrCodeDataUrl: setup.qrCodeDataUrl,
        },
      },
      { headers: { 'Cache-Control': 'no-store' } }
    );
  }

  const parsed = setupSchema.safeParse(body);
  if (!parsed.success) {
    return noStoreJson({ error: parsed.error.issues[0]?.message || '参数校验失败' }, { status: 400 });
  }
  if (!verifySetupToken(parsed.data.setupToken)) {
    return noStoreJson(
      { error: source === 'env' ? '初始化令牌不正确，请核对 SUPERADMIN_SETUP_TOKEN 环境变量' : '初始化令牌不正确，请查看服务端日志中的 [ERP][SUPERADMIN-SETUP] 令牌' },
      { status: 403 }
    );
  }

  const { username, name, password, enableTotp, totpSecret, totpCode } = parsed.data;

  // v2.2.78（H1）：首次初始化强制绑定 2FA，不允许仅凭密码创建平台超管
  if (enableTotp !== true) {
    return noStoreJson(
      { error: '首次初始化必须绑定 2FA 双重验证（enableTotp 必须为 true）' },
      { status: 400 }
    );
  }
  const pendingTotp = getPendingTotpSecret();
  if (!pendingTotp) {
    return noStoreJson(
      { error: '请先使用初始化令牌生成 2FA 绑定密钥（action: init-totp）后再提交初始化' },
      { status: 400 }
    );
  }
  if (typeof totpSecret === 'string' && totpSecret.trim() && totpSecret.trim() !== pendingTotp.secret) {
    return noStoreJson(
      { error: '2FA 绑定密钥与本次初始化生成的密钥不匹配，请重新生成 2FA 绑定二维码' },
      { status: 400 }
    );
  }
  if (!totpCode || !verifyTotpCode(totpCode, pendingTotp.secret)) {
    return noStoreJson(
      { error: '2FA 动态口令校验失败，请核对手机验证器 6 位数字后重试' },
      { status: 400 }
    );
  }
  const finalTotpEnabled = true;
  const finalTotpSecret: string | null = pendingTotp.secret;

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
      // v2.2.78（P2）：初始化与清理一次性令牌摘要/待绑定 2FA 密钥在同一事务内原子完成
      await tx.platformSetting.update({
        where: { id: 1 },
        data: { superadminSetupState: null },
      });
      return tx.platformAdmin.create({
        data: { username, passwordHash, name, isActive: true, totpEnabled: finalTotpEnabled, totpSecret: finalTotpSecret, sessionVersion: 0 },
      });
    }, { isolationLevel: 'ReadCommitted', maxWait: 10_000, timeout: 15_000 });
  } catch (error) {
    if (error instanceof Error && error.message === 'BOOTSTRAP_ALREADY_DONE') {
      return noStoreJson({ error: '平台超级管理员已完成初始化，禁止重复创建' }, { status: 403 });
    }
    if (isBootstrapContention(error)) {
      return noStoreJson(
        { error: '另一个超级管理员初始化请求正在处理，请稍后刷新页面查看结果' },
        { status: 409, headers: { 'Retry-After': '3' } },
      );
    }
    throw error;
  }
  // v2.2.78（H1）：初始化成功后消费并清空内存中的一次性令牌与待绑定 2FA 密钥
  clearSetupState();
  enterTenantSchema('public');
    await writeAuditLog({
    username: created.username,
    action: 'SUPERADMIN_INIT',
    entityType: 'PlatformAdmin',
    entityId: created.id,
    ipAddress: getClientIp(req),
    summary: `完成平台超级管理员首次一次性初始化（账号：${created.username}，2FA：已绑定）`,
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
  // F3：初始化同样只给普通会话令牌；提权令牌只能由重认证接口在验证密码（+ TOTP）后下发。

  const res = noStoreJson(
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
  await clearElevatedCookie(res);
  return res;
}
