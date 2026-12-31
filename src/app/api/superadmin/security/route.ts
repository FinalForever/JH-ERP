import { NextRequest, NextResponse } from 'next/server';
import { checkSensitiveCredentialLock, clearSensitiveCredentialFailures, recordSensitiveCredentialFailure, superAdminCredentialSubject } from '@/lib/sensitive-credential-guard';
import { hashPassword, verifyPassword } from '@/lib/password-hash';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import {
  clearElevatedCookie,
  clearSessionCookie,
  generateTotpSetup,
  generateTotpSetupForSecret,
  getClientIp,
  requireSuperAdmin,
  verifyTotpCode,
} from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { readJsonBody } from '@/lib/request-json';
import { clearTotpSetupTicketCookie, readTotpSetupTicketCookie, setTotpSetupTicketCookie } from '@/lib/totp-setup-ticket';

/**
 * 独立平台超级管理员自身安全中心：
 * - GET：获取超级管理员自身资料、2FA 状态（未开启时返回绑定二维码）以及最近平台管理审计日志
 * - PATCH：修改超级管理员自身密码或显示名称
 * - POST：开启/关闭超级管理员自身 2FA 双重验证
 *
 * v2.1.90 安全加固：
 *   1. 三个方法（含 401/423 等所有分支）的响应统一带 `Cache-Control: no-store`。
 *      GET 在 2FA 未开启时会返回 `totpSetup.secret` 与二维码 data URL——这是可以离线算出
 *      动态口令的密钥，绝不能落进浏览器/中间层缓存。
 *   2. 改密（PATCH）与关闭 2FA（POST disable）都在**同一个事务**里递增 `sessionVersion` 并
 *      把该超管所有未撤销的 `platform_admin_sessions` 标记撤销，随后清掉会话与二次验证 Cookie。
 *      旧实现只递增 `sessionVersion`、不撤销会话行也不清 Cookie：Cookie 还留在浏览器里，
 *      关闭 2FA 后同一页面继续用旧会话操作，等于「关了 2FA 但高强度操作仍由旧会话决定」。
 */

/** 安全中心的所有响应都不允许缓存（内含 2FA 密钥、二维码与会话状态） */
function jsonNoStore(body: unknown, status?: number): NextResponse {
  return NextResponse.json(body, status ? { status, headers: { 'Cache-Control': 'no-store' } } : { headers: { 'Cache-Control': 'no-store' } });
}

/** 复用 lib 里已经构造好的响应（鉴权失败、敏感凭据锁定）时补上 no-store */
function withNoStore(response: NextResponse): NextResponse {
  response.headers.set('Cache-Control', 'no-store');
  return response;
}

export async function GET() {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  const sa = await publicPrisma.platformAdmin.findUnique({
    where: { id: auth.user.userId },
    select: { id: true, username: true, name: true, totpEnabled: true, createdAt: true },
  });
  if (!sa) {
    return jsonNoStore({ error: '超级管理员账号不存在' }, 404);
  }

  let totpSetup: { secret: string; qrCodeDataUrl: string } | null = null;
  if (!sa.totpEnabled) {
    // v2.2.78 L-4：secret 与服务端短时票据 Cookie 绑定（仅当前超管、仅本接口、10 分钟有效）
    // v2.2.78 R-3：已有有效未过期且同身份的票据时复用其 secret（不重新生成/覆盖旧票据）；
    // 缺失/过期/身份不符才生成新 secret 并下发新票据。
    const issuer = '嘉恒进销存·超级管理台';
    const existingTicket = await readTotpSetupTicketCookie('superadmin', sa.id, sa.id);
    const setup = existingTicket
      ? await generateTotpSetupForSecret(sa.username, issuer, existingTicket.secret)
      : await generateTotpSetup(sa.username, issuer);
    if (!existingTicket) {
      await setTotpSetupTicketCookie({ kind: 'superadmin', userId: sa.id, scopeKey: sa.id, secret: setup.secret });
    }
    totpSetup = { secret: setup.secret, qrCodeDataUrl: setup.qrCodeDataUrl };
  }

  const auditLogs = await publicPrisma.auditLog.findMany({
    where: {
      // v2.2.10：`SETTINGS_UPDATE` 是平台与账套共用的动作名（账套改系统设置也用它），
      // 只按动作名过滤会把各账套的设置变更也捞进平台控制台的「最近操作」。
      // 拆出来单独限定 `entityType: 'PlatformSetting'`（平台设置写入时落的实体类型）。
      OR: [
        {
          action: {
            in: [
              'SUPERADMIN_INIT',
              'SUPERADMIN_LOGIN',
              'SUPERADMIN_LOGIN_FAILED',
              'SUPERADMIN_RESET_PASSWORD',
              'SUPERADMIN_RESET_2FA',
              'SUPERADMIN_UNLOCK_LOGIN',
              'SUPERADMIN_UPDATE_PASSWORD',
              'SUPERADMIN_UPDATE_2FA',
              'TENANT_CREATE',
              'TENANT_UPDATE',
              'TENANT_DELETE',
              'SUPERADMIN_REAUTH_SUCCESS',
              'SUPERADMIN_REAUTH_FAILED',
              'INVITE_CREATE',
              'INVITE_UPDATE',
              'INVITE_DELETE',
              'TENANT_BACKUP_POLICY',
              'TENANT_BACKUP_CREATE',
              'TENANT_BACKUP_DELETE',
              'TENANT_BACKUP_RESTORE',
              'TENANT_REGISTER',
              'PLATFORM_RUNTIME_SETTINGS_UPDATE',
              'PLATFORM_NOTIFICATION_SETTINGS_UPDATE',
              'IP_DB_UPLOAD',
              'IP_DB_ORDER',
              'IP_DB_DELETE',
            ],
          },
        },
        { action: 'SETTINGS_UPDATE', entityType: 'PlatformSetting' },
      ],
    },
    orderBy: { createdAt: 'desc' },
    take: 30,
  });

  return jsonNoStore({
    admin: sa,
    totpSetup,
    auditLogs,
  });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  const currentPassword = String(body.currentPassword || '');
  const newPassword = String(body.newPassword || '');
  const totpCode = typeof body.totpCode === 'string' ? body.totpCode.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';
  if (name.length > 32) {
    return jsonNoStore({ error: '管理员名称不能超过 32 个字符' }, 400);
  }

  const sa = await publicPrisma.platformAdmin.findUnique({
    where: { id: auth.user.userId },
  });
  if (!sa) {
    return jsonNoStore({ error: '超级管理员账号不存在' }, 404);
  }

  const data: { passwordHash?: string; name?: string; sessionVersion?: { increment: number } } = {};
  if (name) data.name = name;

  if (newPassword) {
    if (!currentPassword) {
      return jsonNoStore({ error: '修改密码需先验证当前密码' }, 400);
    }
    const ip = getClientIp(req);
    const credentialSubject = superAdminCredentialSubject(sa.username);
    const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
    if (lockedResponse) return withNoStore(lockedResponse);
    const ok = await verifyPassword(currentPassword, sa.passwordHash);
    if (!ok) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return withNoStore(nowLocked);
      return jsonNoStore({ error: '当前密码不正确' }, 401);
    }
    if (sa.totpEnabled && (!/^\d{6}$/.test(totpCode) || !sa.totpSecret || !verifyTotpCode(totpCode, sa.totpSecret))) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return withNoStore(nowLocked);
      return jsonNoStore({ error: '动态口令校验失败，请确认手机时间准确后重试' }, 400);
    }
    await clearSensitiveCredentialFailures(ip, credentialSubject);
    if (!isValidAccountPassword(newPassword)) {
      return jsonNoStore({ error: USER_PASSWORD_POLICY_ERROR }, 400);
    }
    data.passwordHash = await hashPassword(newPassword);
    data.sessionVersion = { increment: 1 };
  }

  if (Object.keys(data).length === 0) {
    return jsonNoStore({ error: '没有需要更新的内容' }, 400);
  }

  // 改密：递增 sessionVersion 与撤销全部平台会话必须在同一个事务里完成，
  // 否则「版本号已变、会话行未撤销」的中间态会让旧会话在另一个连接上继续可用。
  const updated = await publicPrisma.$transaction(async (tx) => {
    const saved = await tx.platformAdmin.update({
      where: { id: sa.id },
      data,
      select: { id: true, username: true, name: true, totpEnabled: true },
    });
    if (data.sessionVersion) {
      await tx.platformAdminSession.updateMany({
        where: { platformAdminId: sa.id, revokedAt: null },
        data: { revokedAt: new Date() },
      });
    }
    return saved;
  });

  if (data.passwordHash) {
    enterTenantSchema('public');
    await writeAuditLog({
      username: sa.username,
      action: 'SUPERADMIN_UPDATE_PASSWORD',
      entityType: 'PlatformAdmin',
      entityId: sa.id,
      ipAddress: getClientIp(req),
      summary: `超级管理员 ${sa.username} 修改了自身登录密码，全部平台会话已撤销`,
    });
    const response = jsonNoStore({ admin: updated, requireRelogin: true, message: '密码已修改，全部会话已失效，请使用新密码重新登录' });
    await clearSessionCookie(response);
    await clearElevatedCookie(response);
    return response;
  }

  return jsonNoStore({ admin: updated, message: '超级管理员安全设置已更新' });
}

export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  const action = String(body.action || '');
  const submittedSecret = String(body.secret || '');
  const code = String(body.code || '').trim();
  // v2.1.55：开启与关闭超管 2FA 都必须同时校验当前登录密码与动态口令（与 /api/auth/2fa 一致），
  // 防止被盗会话直接给超管账号绑定攻击者的验证器。兼容 password 字段名。
  const currentPassword = String(body.currentPassword ?? body.password ?? '');

  if (action !== 'enable' && action !== 'disable') {
    return jsonNoStore({ error: '无效的 2FA 操作' }, 400);
  }
  if (!currentPassword || currentPassword.length > 128) {
    return jsonNoStore({ error: '请输入当前登录密码' }, 400);
  }
  if (!/^\d{6}$/.test(code)) {
    return jsonNoStore({ error: '请输入 6 位动态口令' }, 400);
  }

  const sa = await publicPrisma.platformAdmin.findUnique({ where: { id: auth.user.userId } });
  if (!sa) return jsonNoStore({ error: '超级管理员不存在' }, 404);
  const ip = getClientIp(req);
  const credentialSubject = superAdminCredentialSubject(sa.username);
  const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
  if (lockedResponse) return withNoStore(lockedResponse);

  if (!(await verifyPassword(currentPassword, sa.passwordHash))) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return withNoStore(nowLocked);
    return jsonNoStore({ error: '当前密码不正确' }, 401);
  }

  if (action === 'enable') {
    if (sa.totpEnabled) return jsonNoStore({ error: '2FA 已经开启' }, 409);
    // v2.2.78 L-4：只采信服务端 GET 下发的短时票据里的 secret；缺票据/过期/跨账号/自造 secret 一律 400
    const setupTicket = await readTotpSetupTicketCookie('superadmin', sa.id, sa.id);
    if (!setupTicket) {
      return jsonNoStore({ error: '2FA 绑定二维码已过期或未由本页面获取，请刷新页面后重新获取二维码再试' }, 400);
    }
    const secret = setupTicket.secret;
    if (submittedSecret && submittedSecret !== secret) {
      return jsonNoStore({ error: '提交的 2FA 密钥与服务器下发的不一致，请刷新页面后重新获取二维码再试' }, 400);
    }
    if (!verifyTotpCode(code, secret)) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return withNoStore(nowLocked);
      return jsonNoStore({ error: '动态口令校验失败，请确认手机时间准确后重试' }, 400);
    }
    let alreadyEnabled = false;
    await publicPrisma.$transaction(async (tx) => {
      const lockedRows = await tx.$queryRaw<Array<{ totp_enabled: boolean }>>`SELECT totp_enabled FROM platform_admins WHERE id = ${sa.id} FOR UPDATE`;
      if (lockedRows[0]?.totp_enabled) {
        alreadyEnabled = true;
        return;
      }
      await tx.platformAdmin.update({
        where: { id: sa.id },
        data: { totpEnabled: true, totpSecret: secret },
      });
      await tx.platformAdminSession.updateMany({
        where: {
          platformAdminId: sa.id,
          revokedAt: null,
          ...(auth.user.sessionId ? { id: { not: auth.user.sessionId } } : {}),
        },
        data: { revokedAt: new Date() },
      });
    });
    if (alreadyEnabled) return jsonNoStore({ error: '2FA 已经开启' }, 409);
    await clearSensitiveCredentialFailures(ip, credentialSubject);
    await clearTotpSetupTicketCookie('superadmin');
    enterTenantSchema('public');
    await writeAuditLog({
      username: sa.username,
      action: 'SUPERADMIN_UPDATE_2FA',
      entityType: 'PlatformAdmin',
      entityId: sa.id,
      ipAddress: ip,
      summary: `超级管理员 ${sa.username} 为自身开启了 2FA 双重验证`,
    });
    return jsonNoStore({ totpEnabled: true });
  }

  if (!sa.totpEnabled || !sa.totpSecret || !verifyTotpCode(code, sa.totpSecret)) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return withNoStore(nowLocked);
    return jsonNoStore({ error: '动态口令不正确，无法关闭 2FA' }, 400);
  }
  // 关闭 2FA 会降低账号强度：失效所有旧会话（含 Cookie），要求用密码重新登录。
  await publicPrisma.$transaction(async (tx) => {
    await tx.platformAdmin.update({
      where: { id: sa.id },
      data: { totpEnabled: false, totpSecret: null, sessionVersion: { increment: 1 } },
    });
    await tx.platformAdminSession.updateMany({
      where: { platformAdminId: sa.id, revokedAt: null },
      data: { revokedAt: new Date() },
    });
  });
  await clearSensitiveCredentialFailures(ip, credentialSubject);
  enterTenantSchema('public');
  await writeAuditLog({
    username: sa.username,
    action: 'SUPERADMIN_UPDATE_2FA',
    entityType: 'PlatformAdmin',
    entityId: sa.id,
    ipAddress: ip,
    summary: `超级管理员 ${sa.username} 关闭了自身 2FA 双重验证，全部平台会话已撤销`,
  });
  const response = jsonNoStore({ totpEnabled: false, requireRelogin: true });
  await clearSessionCookie(response);
  await clearElevatedCookie(response);
  return response;
}
