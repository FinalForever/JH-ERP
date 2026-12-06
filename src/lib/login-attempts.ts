import { publicPrisma } from '@/lib/prisma';

export interface LoginAttemptFailureState {
  failCount: number;
  lockedUntil: Date | null;
  /** v2.1.23：计数窗口起点 */
  windowStart: Date | null;
  locked: boolean;
  changed: boolean;
}

/**
 * 计算一次失败应产生的状态。锁期内已开始的并发请求不能清空/缩短现有锁；
 * 锁期过后，新的失败从 1 重新开始一个计数窗口。
 *
 * v2.1.23：可选固定计数窗口 windowMinutes —— 距窗口起点超过 windowMinutes 的旧失败不再累计
 * （「N 次 / 15 分钟」），避免共享出口 IP（NAT）下零散的输错长期累加到阈值。未传 windowMinutes 时与旧行为一致。
 */
export function nextLoginAttemptFailureState(
  existing: { failCount: number; lockedUntil: Date | null; windowStart?: Date | null },
  now: Date,
  threshold: number,
  lockMinutes: number,
  windowMinutes?: number,
): LoginAttemptFailureState {
  if (existing.lockedUntil && existing.lockedUntil.getTime() > now.getTime()) {
    return {
      failCount: existing.failCount,
      lockedUntil: new Date(existing.lockedUntil),
      windowStart: existing.windowStart ? new Date(existing.windowStart) : null,
      locked: true,
      changed: false,
    };
  }

  const expiredLock = Boolean(existing.lockedUntil && existing.lockedUntil.getTime() <= now.getTime());
  const windowed = typeof windowMinutes === 'number' && windowMinutes > 0;
  const windowExpired = windowed && (
    !existing.windowStart || now.getTime() - existing.windowStart.getTime() >= windowMinutes * 60_000
  );
  const restart = expiredLock || windowExpired || existing.failCount <= 0;
  const failCount = restart ? 1 : existing.failCount + 1;
  const windowStart = restart ? new Date(now) : (existing.windowStart ? new Date(existing.windowStart) : new Date(now));
  const lockedUntil = failCount >= threshold
    ? new Date(now.getTime() + lockMinutes * 60_000)
    : null;
  return { failCount, lockedUntil, windowStart, locked: lockedUntil !== null, changed: true };
}

/**
 * 跨进程原子地记录一次失败：事务级 advisory lock 同时保护“首行创建”窗口，
 * 再确保唯一键存在，并在同一事务中 SELECT ... FOR UPDATE、计算状态并更新。
 * 不能改回应用层 findUnique + upsert。
 */
export async function recordLoginAttemptFailure(
  key: string,
  threshold: number,
  lockMinutes: number,
  windowMinutes?: number,
): Promise<{ lockedNow: boolean; failCount: number }> {
  return publicPrisma.$transaction(async (tx) => {
    // 尚无计数行时，FOR UPDATE 锁不到任何东西；先按 key 串行化建行及后续更新。
    await tx.$queryRaw<Array<{ acquired: boolean }>>`
      SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0)) IS NULL AS acquired
    `;

    await tx.loginAttempt.upsert({
      where: { key },
      update: {},
      create: { key, failCount: 0 },
    });

    const rows = await tx.$queryRaw<Array<{ fail_count: number; locked_until: Date | null; window_start: Date | null }>>`
      SELECT "fail_count", "locked_until", "window_start"
      FROM "public"."login_attempts"
      WHERE "key" = ${key}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) throw new Error('登录失败计数行不存在');

    const now = new Date();
    const next = nextLoginAttemptFailureState(
      { failCount: Number(row.fail_count), lockedUntil: row.locked_until, windowStart: row.window_start },
      now,
      threshold,
      lockMinutes,
      windowMinutes,
    );
    if (next.changed) {
      await tx.loginAttempt.update({
        where: { key },
        data: { failCount: next.failCount, lockedUntil: next.lockedUntil, windowStart: next.windowStart },
      });
    }
    return { lockedNow: next.locked, failCount: next.failCount };
  });
}
