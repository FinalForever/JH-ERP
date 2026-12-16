import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { checkSensitiveCredentialLock, clearSensitiveCredentialFailures, recordSensitiveCredentialFailure, tenantCredentialSubject } from '@/lib/sensitive-credential-guard';
import { verifyPassword } from '@/lib/password-hash';
import { z } from 'zod';
import { getClientIp, requireAuth, verifyTotpCode } from '@/lib/auth';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { isDecryptionErrorValue } from '@/lib/crypto-field';
import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { readJsonBody } from '@/lib/request-json';

export const runtime = 'nodejs';

const schema = z.object({
  password: z.string().min(1, '请输入当前密码').max(128),
  totpCode: z.string().max(6).optional().default(''),
});

function json(body: Record<string, unknown>, status = 200) {
  // v2.1.94：统一走 noStoreJson（NO_STORE_HEADERS 的 Cache-Control 比这里原来手写的更完整）
  return noStoreJson(body, { status });
}

/** 验证是否可把当前账号的登录凭据交给原生 Keychain / Keystore 保护；不创建或延长任何会话。 */
export async function POST(req: NextRequest) {
  const limited = await enforceAuthRateLimit(getClientIp(req));
  if (limited) return limited;
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return json({ error: '平台管理员不支持移动端生物识别直登' }, 403);

  const jsonBody = await readJsonBody(req, { allowEmpty: true });
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const parsed = schema.safeParse(body);
  if (!parsed.success) return json({ error: parsed.error.issues[0]?.message || '凭据格式无效' }, 400);

  enterTenantSchema(auth.user.tenantSchema);
  const user = await prisma.user.findUnique({
    where: { id: auth.user.userId },
    select: { id: true, isActive: true, passwordHash: true, totpEnabled: true, totpSecret: true },
  });
  if (!user || !user.isActive) return json({ error: '用户不存在或已停用' }, 403);
  const ip = getClientIp(req);
  const credentialSubject = tenantCredentialSubject(auth.user);
  const lockedResponse = await checkSensitiveCredentialLock(ip, credentialSubject);
  if (lockedResponse) return lockedResponse;
  if (!(await verifyPassword(parsed.data.password, user.passwordHash))) {
    const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
    if (nowLocked) return nowLocked;
    return json({ error: '当前登录密码不正确' }, 401);
  }

  if (user.totpEnabled) {
    if (!user.totpSecret || isDecryptionErrorValue(user.totpSecret)) {
      return json({ error: '双重验证密钥数据损坏，无法启用生物识别直登' }, 403);
    }
    if (!/^\d{6}$/.test(parsed.data.totpCode)) {
      return json({ requireTotp: true, error: '请输入 6 位双重验证动态口令' });
    }
    if (!verifyTotpCode(parsed.data.totpCode, user.totpSecret)) {
      const nowLocked = await recordSensitiveCredentialFailure(ip, credentialSubject);
      if (nowLocked) return nowLocked;
      return json({ requireTotp: true, error: '双重验证动态口令错误' }, 401);
    }
  }

  await clearSensitiveCredentialFailures(ip, credentialSubject);
  return json({ ok: true });
}
