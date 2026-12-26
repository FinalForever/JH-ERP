import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import type { DeviceType } from '@/generated/prisma/client';
import { getPrismaForSchema } from '@/lib/prisma';
import { INTERNAL_CLIENT_IP_HEADER } from '@/lib/access-guard';

const MOBILE_APP_MARKER = /JHERPMobile\/(\d{1,4}\.\d{1,4}\.\d{1,4}) \((iOS|Android)\)/i;

export function classifyDevice(userAgent: string): DeviceType {
  const mobilePlatform = /android|iphone|ipad|ipod|windows phone|iemobile/i.test(userAgent)
    || /(?:^|[\s;(])mobile(?:\/|[\s;)])/i.test(userAgent);
  return mobilePlatform || MOBILE_APP_MARKER.test(userAgent) ? 'MOBILE' : 'PC';
}

export function describeDevice(userAgent: string): string {
  const ua = userAgent || '';
  const appMarker = MOBILE_APP_MARKER.exec(ua);
  if (appMarker) {
    const platform = appMarker[2].toLowerCase() === 'ios' ? 'iOS' : 'Android';
    return `${platform} · 嘉恒 App`;
  }

  // iOS UA 常包含 “like Mac OS X”；具体 iPhone/iPad 标记必须先于通用 macOS 字符串判断。
  const os = /iphone|ipad|ipod/i.test(ua) ? 'iOS'
    : /android/i.test(ua) ? 'Android'
    : /windows/i.test(ua) ? 'Windows'
    : /macintosh|mac os/i.test(ua) ? 'macOS'
    : /cros/i.test(ua) ? 'ChromeOS'
    : /linux/i.test(ua) ? 'Linux'
    : '未知系统';
  const browser = /electron\//i.test(ua) ? '桌面客户端'
    : /;\s*wv\)/i.test(ua) ? 'WebView'
    : /edg(?:e|a|ios)?\//i.test(ua) ? 'Edge'
    : /fxios\/|firefox\//i.test(ua) ? 'Firefox'
    : /opr\/|opera\/|opios\//i.test(ua) ? 'Opera'
    : /samsungbrowser\//i.test(ua) ? 'Samsung Internet'
    : /crios\/|chrome\//i.test(ua) ? 'Chrome'
    : /safari\//i.test(ua) ? 'Safari'
    : /applewebkit\//i.test(ua) ? 'WebKit'
    : '浏览器';
  return `${os} · ${browser}`;
}

export function resolveDeviceName(userAgent: string | null | undefined, fallback: string): string {
  return userAgent ? describeDevice(userAgent) : fallback;
}

export class DeviceLimitError extends Error {
  constructor(public readonly deviceType: DeviceType, public readonly limit: number, public readonly current: number) {
    super(`${deviceType === 'PC' ? '电脑' : '手机/平板'}设备在线数已达上限（${current}/${limit}），请管理员先踢下线一台设备`);
    this.name = 'DeviceLimitError';
  }
}
export function isValidDeviceSessionId(value: unknown): value is string {
  return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(value);
}

/** 在每个 tenant schema 内用事务 advisory lock 串行化不同 app worker 的登录计数和会话插入。 */
export async function createTenantDeviceSession(schema: string, userId: string, req: NextRequest, browserDeviceSessionId?: string | null) {
  const db = getPrismaForSchema(schema);
  const now = new Date();
  const userAgent = (req.headers.get('user-agent') || '未知设备').slice(0, 512);
  const ipAddress = req.headers.get(INTERNAL_CLIENT_IP_HEADER)?.trim() || 'untrusted-peer';
  const deviceType = classifyDevice(userAgent);
  const id = randomUUID();
  const reusableId = isValidDeviceSessionId(browserDeviceSessionId) ? browserDeviceSessionId : null;
  const lockKey = `jh-erp:device-session-limit:${schema}`;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockKey})) IS NULL AS locked`;
    // v2.2.75-fix3：清理过期或撤销超过 30 天的历史设备会话，避免 device_sessions 长期膨胀
    const pruneBefore = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    await tx.deviceSession.deleteMany({
      where: { OR: [{ expiresAt: { lt: pruneBefore } }, { revokedAt: { lt: pruneBefore } }] },
    });
    if (reusableId) {
      // v2.1.90：只允许「仍在有效期内」的会话免校验原地续期。旧代码不判 expiresAt，
      // 已过期但未清理的记录也能被续上，等于绕过下面的并发设备上限（current >= limit）。
      const reused = await tx.deviceSession.updateMany({
        where: { id: reusableId, userId, deviceType, revokedAt: null, expiresAt: { gt: now } },
        data: {
          deviceName: describeDevice(userAgent), userAgent, ipAddress, lastSeenAt: now,
          expiresAt: new Date(now.getTime() + 12 * 60 * 60 * 1000),
        },
      });
      if (reused.count === 1) return { id: reusableId, deviceType, deviceName: describeDevice(userAgent) };
    }
    const settings = await tx.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
    const limit = deviceType === 'PC' ? settings.maxPcDevices : settings.maxMobileDevices;
    const current = await tx.deviceSession.count({ where: { deviceType, revokedAt: null, expiresAt: { gt: now } } });
    if (current >= limit) throw new DeviceLimitError(deviceType, limit, current);
    await tx.deviceSession.create({
      data: {
        id, userId, deviceType, deviceName: describeDevice(userAgent), userAgent,
        ipAddress, createdAt: now, lastSeenAt: now,
        expiresAt: new Date(now.getTime() + 12 * 60 * 60 * 1000),
      },
    });
    return { id, deviceType, deviceName: describeDevice(userAgent) };
  }, { maxWait: 15_000, timeout: 30_000 });
}
