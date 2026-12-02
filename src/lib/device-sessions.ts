import { randomUUID } from 'node:crypto';
import type { NextRequest } from 'next/server';
import type { DeviceType } from '@/generated/prisma/client';
import { getPrismaForSchema } from '@/lib/prisma';
import { INTERNAL_CLIENT_IP_HEADER } from '@/lib/access-guard';

export function classifyDevice(userAgent: string): DeviceType {
  return /android|iphone|ipad|ipod|mobile|windows phone|iemobile|jherpmobile\/2\.1\.14 \(ios\)/i.test(userAgent) ? 'MOBILE' : 'PC';
}

export function describeDevice(userAgent: string): string {
  const os = /windows/i.test(userAgent) ? 'Windows' : /macintosh|mac os/i.test(userAgent) ? 'macOS' : /android/i.test(userAgent) ? 'Android' : /iphone|ipad|ipod/i.test(userAgent) ? 'iOS' : /linux/i.test(userAgent) ? 'Linux' : '未知系统';
  const browser = /edg\//i.test(userAgent) ? 'Edge' : /firefox\//i.test(userAgent) ? 'Firefox' : /opr\//i.test(userAgent) ? 'Opera' : /chrome\//i.test(userAgent) ? 'Chrome' : /safari\//i.test(userAgent) ? 'Safari' : '浏览器';
  return `${os} · ${browser}`;
}

export class DeviceLimitError extends Error {
  constructor(public readonly deviceType: DeviceType, public readonly limit: number, public readonly current: number) {
    super(`${deviceType === 'PC' ? '电脑' : '手机/平板'}设备在线数已达上限（${current}/${limit}），请管理员先踢下线一台设备`);
    this.name = 'DeviceLimitError';
  }
}

/** 在每个 tenant schema 内用事务 advisory lock 串行化不同 app worker 的登录计数和会话插入。 */
export async function createTenantDeviceSession(schema: string, userId: string, req: NextRequest) {
  const db = getPrismaForSchema(schema);
  const now = new Date();
  const userAgent = (req.headers.get('user-agent') || '未知设备').slice(0, 512);
  const ipAddress = req.headers.get(INTERNAL_CLIENT_IP_HEADER)?.trim() || 'untrusted-peer';
  const deviceType = classifyDevice(userAgent);
  const id = randomUUID();
  const lockKey = `jh-erp:device-session-limit:${schema}`;
  return db.$transaction(async (tx) => {
    await tx.$queryRaw<Array<{ locked: boolean }>>`SELECT pg_advisory_xact_lock(hashtext(${lockKey})) IS NULL AS locked`;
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
