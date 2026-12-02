import { publicPrisma } from '@/lib/prisma';

export interface LoginAttemptFailureState {
  failCount: number;
  lockedUntil: Date | null;
  locked: boolean;
  changed: boolean;
}

/**
 * 计算一次失败应产生的状态。锁期内已开始的并发请求不能清空/缩短现有锁；
 * 锁期过后，新的失败从 1 重新开始一个计数窗口。
 */
export function nextLoginAttemptFailureState(
  existing: { failCount: number; lockedUntil: Date | null },
  now: Date,
  threshold: number,
  lockMinutes: number,
): LoginAttemptFailureState {
  if (existing.lockedUntil && existing.lockedUntil.getTime() > now.getTime()) {
    return {
      failCount: existing.failCount,
      lockedUntil: new Date(existing.lockedUntil),
      locked: true,
      changed: false,
    };
  }

  const expiredLock = Boolean(existing.lockedUntil && existing.lockedUntil.getTime() <= now.getTime());
  const failCount = expiredLock ? 1 : existing.failCount + 1;
  const lockedUntil = failCount >= threshold
    ? new Date(now.getTime() + lockMinutes * 60_000)
    : null;
  return { failCount, lockedUntil, locked: lockedUntil !== null, changed: true };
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

    const rows = await tx.$queryRaw<Array<{ fail_count: number; locked_until: Date | null }>>`
      SELECT "fail_count", "locked_until"
      FROM "public"."login_attempts"
      WHERE "key" = ${key}
      FOR UPDATE
    `;
    const row = rows[0];
    if (!row) throw new Error('登录失败计数行不存在');

    const now = new Date();
    const next = nextLoginAttemptFailureState(
      { failCount: Number(row.fail_count), lockedUntil: row.locked_until },
      now,
      threshold,
      lockMinutes,
    );
    if (next.changed) {
      await tx.loginAttempt.update({
        where: { key },
        data: { failCount: next.failCount, lockedUntil: next.lockedUntil },
      });
    }
    return { lockedNow: next.locked, failCount: next.failCount };
  });
}
