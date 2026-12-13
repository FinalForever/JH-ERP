import { NextRequest, NextResponse } from 'next/server';
import { checkSensitiveCredentialLock, clearSensitiveCredentialFailures, recordSensitiveCredentialFailure, superAdminCredentialSubject } from '@/lib/sensitive-credential-guard';
import { hashPassword, verifyPassword } from '@/lib/password-hash';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { generateTotpSetup, getClientIp, requireSuperAdmin, verifyTotpCode } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { isValidAccountPassword, USER_PASSWORD_POLICY_ERROR } from '@/lib/password-policy';
import { readJsonBody } from '@/lib/request-json';

/**
 * 独立平台超级管理员自身安全中心：
 * - GET：获取超级管理员自身资料、2FA 状态（未开启时返回绑定二维码）以及最近平台管理审计日志
 * - PATCH：修改超级管理员自身密码或显示名称
 * - POST：开启/关闭超级管理员自身 2FA 双重验证
 */
export async function GET() {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;

  const sa = await publicPrisma.platformAdmin.findUnique({
    where: { id: auth.user.userId },
    select: { id: true, username: true, name: true, totpEnabled: true, createdAt: true },
  });
  if (!sa) {
    return NextResponse.json({ error: '超级管理员账号不存在' }, { status: 404 });
  }

  let totpSetup: { secret: string; qrCodeDataUrl: string } | null = null;
  if (!sa.totpEnabled) {
    const setup = await generateTotpSetup(sa.username, '嘉恒进销存·超级管理台');
    totpSetup = { secret: setup.secret, qrCodeDataUrl: setup.qrCodeDataUrl };
  }

  const auditLogs = await publicPrisma.auditLog.findMany({
    where: {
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
          'SETTINGS_UPDATE',
          'SUPERADMIN_REAUTH_FAILED',
          'INVITE_CREATE',
          'INVITE_UPDATE',
          'INVITE_DELETE',
          'TENANT_BACKUP_POLICY',
          'TENANT_BACKUP_CREATE',
          'TENANT_BACKUP_DELETE',
          'TENANT_BACKUP_RESTORE',
        ],
      },
    },
    orderBy: { createdAt: 'desc' },
    take: 30,
  });

  return NextResponse.json({
    admin: sa,
    totpSetup,
    auditLogs,
  });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const currentPassword = String(body.currentPassword || '');
  const newPassword = String(body.newPassword || '');
  const totpCode = typeof body.totpCode === 'string' ? body.totpCode.trim() : '';
  const name = typeof body.name === 'string' ? body.name.trim() : '';

  const sa = await publicPrisma.platformAdmin.findUnique({
    where: { id: auth.user.userId },
  });
  if (!sa) {
    return NextResponse.json({ error: '超级管理员账号不存在' }, { status: 404 });
  }

  const data: { passwordHash?: string; name?: string; sessionVersion?: { increment: number } } = {};
  if (name) data.name = name;

  if (newPassword) {
    if (!currentPassword) {
      return NextResponse.json({ error: '修改密码需先验证当前密码' }, { status: 400 });
    }
    const ip = getClientIp(req);
    const credentialSubject = superAdminCredentialSubject(sa.username);
    const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
    if (lockedResponse) return lockedResponse;
    const ok = await verifyPassword(currentPassword, sa.passwordHash);
    if (!ok) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return nowLocked;
      return NextResponse.json({ error: '当前密码不正确' }, { status: 401 });
    }
    if (sa.totpEnabled && (!/^\d{6}$/.test(totpCode) || !sa.totpSecret || !verifyTotpCode(totpCode, sa.totpSecret))) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return nowLocked;
      return NextResponse.json({ error: '动态口令校验失败，请确认手机时间准确后重试' }, { status: 400 });
    }
    await clearSensitiveCredentialFailures(ip, credentialSubject);
    if (!isValidAccountPassword(newPassword)) {
      return NextResponse.json({ error: USER_PASSWORD_POLICY_ERROR }, { status: 400 });
    }
    data.passwordHash = await hashPassword(newPassword);
    data.sessionVersion = { increment: 1 };
  }

  if (Object.keys(data).length === 0) {
    return NextResponse.json({ error: '没有需要更新的内容' }, { status: 400 });
  }

  const updated = await publicPrisma.platformAdmin.update({
    where: { id: sa.id },
    data,
    select: { id: true, username: true, name: true, totpEnabled: true },
  });

  if (data.passwordHash) {
    enterTenantSchema('public');
    await writeAuditLog({
      username: sa.username,
      action: 'SUPERADMIN_UPDATE_PASSWORD',
      entityType: 'PlatformAdmin',
      entityId: sa.id,
      ipAddress: getClientIp(req),
      summary: `超级管理员 ${sa.username} 修改了自身登录密码`,
    });
  }

  return NextResponse.json({ admin: updated, message: '超级管理员安全设置已更新' });
}

export async function POST(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const action = String(body.action || '');
  const secret = String(body.secret || '');
  const code = String(body.code || '').trim();
  // v2.1.55：开启与关闭超管 2FA 都必须同时校验当前登录密码与动态口令（与 /api/auth/2fa 一致），
  // 防止被盗会话直接给超管账号绑定攻击者的验证器。兼容 password 字段名。
  const currentPassword = String(body.currentPassword ?? body.password ?? '');

  if (action !== 'enable' && action !== 'disable') {
    return NextResponse.json({ error: '无效的 2FA 操作' }, { status: 400 });
  }
  if (!currentPassword || currentPassword.length > 128) {
    return NextResponse.json({ error: '请输入当前登录密码' }, { status: 400 });
  }
  if (!/^\d{6}$/.test(code)) {
    return NextResponse.json({ error: '请输入 6 位动态口令' }, { status: 400 });
  }

  const sa = await publicPrisma.platformAdmin.findUnique({ where: { id: auth.user.userId } });
  if (!sa) return NextResponse.json({ error: '超级管理员不存在' }, { status: 404 });
  const ip = getClientIp(req);
  const credentialSubject = superAdminCredentialSubject(sa.username);
  const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
  if (lockedResponse) return lockedResponse;

  if (!(await verifyPassword(currentPassword, sa.passwordHash))) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return NextResponse.json({ error: '当前密码不正确' }, { status: 401 });
  }

  if (action === 'enable') {
    if (sa.totpEnabled) return NextResponse.json({ error: '2FA 已经开启' }, { status: 409 });
    if (!secret || secret.length > 128 || !verifyTotpCode(code, secret)) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return nowLocked;
      return NextResponse.json({ error: '动态口令校验失败，请确认手机时间准确后重试' }, { status: 400 });
    }
    await publicPrisma.platformAdmin.update({
      where: { id: sa.id },
      data: { totpEnabled: true, totpSecret: secret },
    });
    await clearSensitiveCredentialFailures(ip, credentialSubject);
    enterTenantSchema('public');
    await writeAuditLog({
      username: sa.username,
      action: 'SUPERADMIN_UPDATE_2FA',
      entityType: 'PlatformAdmin',
      entityId: sa.id,
      ipAddress: ip,
      summary: `超级管理员 ${sa.username} 为自身开启了 2FA 双重验证`,
    });
    return NextResponse.json({ totpEnabled: true });
  }

  if (!sa.totpEnabled || !sa.totpSecret || !verifyTotpCode(code, sa.totpSecret)) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return NextResponse.json({ error: '动态口令不正确，无法关闭 2FA' }, { status: 400 });
  }
  await publicPrisma.platformAdmin.update({
    where: { id: sa.id },
    data: { totpEnabled: false, totpSecret: null, sessionVersion: { increment: 1 } },
  });
  await clearSensitiveCredentialFailures(ip, credentialSubject);
  enterTenantSchema('public');
  await writeAuditLog({
    username: sa.username,
    action: 'SUPERADMIN_UPDATE_2FA',
    entityType: 'PlatformAdmin',
    entityId: sa.id,
    ipAddress: ip,
    summary: `超级管理员 ${sa.username} 关闭了自身 2FA 双重验证`,
  });
  return NextResponse.json({ totpEnabled: false });
}
