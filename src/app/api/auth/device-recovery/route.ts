import { NextRequest } from 'next/server';
import { noStoreJson } from '@/lib/api-cache';
import { z } from 'zod';
import { UserRole } from '@/generated/prisma/enums';
import { getPrismaForSchema, isValidTenantSchema, publicPrisma } from '@/lib/prisma';
import { enforceAuthRateLimit } from '@/lib/rate-limit';
import { getClientIp, getJwtSecret } from '@/lib/auth';
import { resolveDeviceName } from '@/lib/device-sessions';
import { writeAuditLog } from '@/lib/audit';
import { verifyDeviceRecoveryToken } from '@/lib/device-recovery-token';
import { readJsonBody } from '@/lib/request-json';

export const runtime = 'nodejs';

const requestSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('list'), token: z.string().min(1).max(4096) }),
  z.object({ action: z.literal('revoke'), token: z.string().min(1).max(4096), sessionId: z.string().min(1).max(128) }),
]);

function jsonNoStore(body: unknown, status = 200) {
  // v2.1.94：与全库其余敏感接口一致，统一走 noStoreJson
  return noStoreJson(body, { status, headers: { Pragma: 'no-cache' } });
}

async function getRecoveryContext(token: string) {
  const claims = await verifyDeviceRecoveryToken(token, getJwtSecret());
  if (!claims || !isValidTenantSchema(claims.tenantSchema)) return null;

  const tenant = await publicPrisma.tenant.findUnique({
    where: { id: claims.tenantId },
    select: { id: true, schemaName: true, isActive: true },
  });
  if (!tenant || !tenant.isActive || tenant.schemaName !== claims.tenantSchema) return null;

  const db = getPrismaForSchema(tenant.schemaName);
  const user = await db.user.findUnique({
    where: { id: claims.userId },
    select: { id: true, username: true, role: true, isActive: true, sessionVersion: true },
  });
  if (
    !user
    || !user.isActive
    || user.role !== UserRole.ADMIN
    || user.sessionVersion !== claims.sessionVersion
  ) return null;

  return { claims, db };
}

export async function POST(req: NextRequest) {
  const limited = await enforceAuthRateLimit(getClientIp(req));
  if (limited) {
    limited.headers.set('Cache-Control', 'private, no-store, max-age=0');
    limited.headers.set('Pragma', 'no-cache');
    return limited;
  }

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const parsed = requestSchema.safeParse(jsonBody.body);
  if (!parsed.success) return jsonNoStore({ error: '设备恢复请求无效' }, 400);

  try {
    const context = await getRecoveryContext(parsed.data.token);
    if (!context) return jsonNoStore({ error: '恢复验证已失效，请重新登录验证管理员身份' }, 401);
    const { claims, db } = context;

    if (parsed.data.action === 'list') {
      const listing = await db.$transaction(async (tx) => {
        const deviceLockKey = `jh-erp:device-session-limit:${claims.tenantSchema}`;
        const challengeLockKey = `jh-erp:device-recovery:${claims.jti}`;
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${deviceLockKey})) IS NULL AS locked`;
        await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${challengeLockKey})) IS NULL AS locked`;
        const now = new Date();
        // 同一交互式事务内顺序执行查询，避免 pg 单连接并发 client.query 触发 DeprecationWarning
        const currentUser = await tx.user.findUnique({
          where: { id: claims.userId },
          select: { id: true, username: true, role: true, isActive: true, sessionVersion: true },
        });
        const used = await tx.auditLog.findFirst({
          where: { action: 'DEVICE_RECOVERY_CHALLENGE_USED', entityType: 'DeviceRecoveryChallenge', entityId: claims.jti },
          select: { id: true },
        });
        // v2.2.78（M5）：list 同样只允许一次——同一挑战有效期内反复读取会变成整账套在线设备
        // （用户名/设备名/IP）的枚举接口。写入 DEVICE_RECOVERY_CHALLENGE_LISTED 后再次 list 直接 409；
        // 同一令牌仍可在 list 之后执行一次 revoke，不打断正常「先看列表、再踢设备」流程。
        const listed = await tx.auditLog.findFirst({
          where: { action: 'DEVICE_RECOVERY_CHALLENGE_LISTED', entityType: 'DeviceRecoveryChallenge', entityId: claims.jti },
          select: { id: true },
        });
        const settings = await tx.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
        const sessions = await tx.deviceSession.findMany({
          where: { deviceType: claims.deviceType, revokedAt: null, expiresAt: { gt: now } },
          orderBy: [{ lastSeenAt: 'desc' }, { createdAt: 'desc' }],
          include: { user: { select: { username: true, name: true } } },
        });
        if (
          !currentUser
          || !currentUser.isActive
          || currentUser.role !== UserRole.ADMIN
          || currentUser.sessionVersion !== claims.sessionVersion
        ) return { kind: 'invalid' as const };
        if (used) return { kind: 'used' as const };
        if (listed) return { kind: 'already-listed' as const };
        await writeAuditLog({
          username: currentUser.username,
          action: 'DEVICE_RECOVERY_CHALLENGE_LISTED',
          entityType: 'DeviceRecoveryChallenge',
          entityId: claims.jti,
          ipAddress: getClientIp(req),
          summary: `一次性设备恢复验证已读取在线设备列表（${claims.deviceType}，${sessions.length}/${claims.deviceType === 'PC' ? settings.maxPcDevices : settings.maxMobileDevices}）`,
        }, tx);
        return {
          kind: 'listed' as const,
          limit: claims.deviceType === 'PC' ? settings.maxPcDevices : settings.maxMobileDevices,
          current: sessions.length,
          sessions,
        };
      }, { maxWait: 15_000, timeout: 30_000 });
      if (listing.kind === 'invalid') return jsonNoStore({ error: '恢复验证已失效，请重新登录验证管理员身份' }, 401);
      if (listing.kind === 'used') return jsonNoStore({ error: '本次设备恢复操作已完成，请重新登录' }, 409);
      if (listing.kind === 'already-listed') return jsonNoStore({ error: '设备列表已读取，请重新登录后再试' }, 409);
      if (listing.current < listing.limit) {
        return jsonNoStore({ error: '设备名额已恢复，请返回重新登录', limit: listing.limit, current: listing.current }, 409);
      }
      return jsonNoStore({
        deviceType: claims.deviceType,
        limit: listing.limit,
        current: listing.current,
        sessions: listing.sessions.map((session) => ({
          id: session.id,
          deviceName: resolveDeviceName(session.userAgent, session.deviceName),
          ipAddress: session.ipAddress,
          lastSeenAt: session.lastSeenAt,
          createdAt: session.createdAt,
          username: session.user.username,
          userName: session.user.name,
        })),
      });
    }

    const sessionId = parsed.data.sessionId;
    const ipAddress = getClientIp(req);
    const result = await db.$transaction(async (tx) => {
      const deviceLockKey = `jh-erp:device-session-limit:${claims.tenantSchema}`;
      const challengeLockKey = `jh-erp:device-recovery:${claims.jti}`;
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${deviceLockKey})) IS NULL AS locked`;
      await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${challengeLockKey})) IS NULL AS locked`;
      const now = new Date();

      const currentUser = await tx.user.findUnique({
        where: { id: claims.userId },
        select: { id: true, username: true, role: true, isActive: true, sessionVersion: true },
      });
      const used = await tx.auditLog.findFirst({
        where: { action: 'DEVICE_RECOVERY_CHALLENGE_USED', entityType: 'DeviceRecoveryChallenge', entityId: claims.jti },
        select: { id: true },
      });
      const target = await tx.deviceSession.findFirst({
        where: {
          id: sessionId,
          deviceType: claims.deviceType,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        include: { user: { select: { username: true, name: true } } },
      });
      const settings = await tx.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
      const current = await tx.deviceSession.count({
        where: { deviceType: claims.deviceType, revokedAt: null, expiresAt: { gt: now } },
      });
      if (
        !currentUser
        || !currentUser.isActive
        || currentUser.role !== UserRole.ADMIN
        || currentUser.sessionVersion !== claims.sessionVersion
      ) return 'invalid' as const;
      if (used) return 'used' as const;
      const limit = claims.deviceType === 'PC' ? settings.maxPcDevices : settings.maxMobileDevices;
      if (current < limit) return 'capacity-restored' as const;
      if (!target) return 'not-found' as const;

      const revoked = await tx.deviceSession.updateMany({
        where: {
          id: target.id,
          deviceType: claims.deviceType,
          revokedAt: null,
          expiresAt: { gt: now },
        },
        data: { revokedAt: now },
      });
      if (revoked.count !== 1) return 'not-found' as const;

      await writeAuditLog({
        userId: currentUser.id,
        username: currentUser.username,
        action: 'DEVICE_SESSION_REVOKE',
        entityType: 'DeviceSession',
        entityId: target.id,
        ipAddress,
        summary: `设备上限恢复：管理员撤销 ${target.user.username}（${target.user.name}）的 ${resolveDeviceName(target.userAgent, target.deviceName)} 会话`,
      }, tx);
      await writeAuditLog({
        userId: currentUser.id,
        username: currentUser.username,
        action: 'DEVICE_RECOVERY_CHALLENGE_USED',
        entityType: 'DeviceRecoveryChallenge',
        entityId: claims.jti,
        ipAddress,
        summary: `一次性设备恢复验证已使用；撤销设备会话 ${target.id}`,
      }, tx);
      return 'revoked' as const;
    }, { maxWait: 15_000, timeout: 30_000 });

    if (result === 'invalid') return jsonNoStore({ error: '恢复验证已失效，请重新登录验证管理员身份' }, 401);
    if (result === 'used') return jsonNoStore({ error: '本次设备恢复操作已完成，请重新登录' }, 409);
    if (result === 'capacity-restored') return jsonNoStore({ error: '设备名额已恢复，请返回重新登录' }, 409);
    if (result === 'not-found') return jsonNoStore({ error: '所选设备已下线或已过期，请刷新设备列表' }, 404);
    return jsonNoStore({ revoked: true, message: '设备已踢下线，请重新提交登录' });
  } catch (error) {
    console.error('Device recovery error:', error);
    return jsonNoStore({ error: '设备恢复服务异常，请稍后重试' }, 500);
  }
}
