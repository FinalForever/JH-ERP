import { NextResponse } from 'next/server';
import { publicPrisma } from '@/lib/prisma';

/**
 * v2.1.58：失败计数事务的等待/超时与有限重试。
 * 同一 key 的失败经 advisory lock 串行，20 路并发错误口令时后到的事务原先在 Prisma 默认 maxWait=2s 内拿不到连接，
 * 偶发 P2028 →500。现在：maxWait 10s / timeout 15s；连接等待超时、事务超时、序列化冲突、死锁、锁等待超时时
 * 最多重试 3 次（指数退避 + 抖动）；仍失败抛 LoginAttemptBusyError，由调用方返回 503 + Retry-After，不返回 500。
 * 每次重试是完整的新事务（失败的事务已整体回滚），所以不会重复计数，锁定计数保持正确。
 */
export const LOGIN_ATTEMPT_TX_MAX_WAIT_MS = 10_000;
export const LOGIN_ATTEMPT_TX_TIMEOUT_MS = 15_000;
export const LOGIN_ATTEMPT_TX_MAX_ATTEMPTS = 3;
export const LOGIN_ATTEMPT_BUSY_RETRY_AFTER_SECONDS = 5;

export class LoginAttemptBusyError extends Error {
  readonly retryAfterSeconds = LOGIN_ATTEMPT_BUSY_RETRY_AFTER_SECONDS;
  constructor(cause?: unknown) {
    super('登录失败计数暂时繁忙');
    this.name = 'LoginAttemptBusyError';
    if (cause !== undefined) (this as { cause?: unknown }).cause = cause;
  }
}

export function isLoginAttemptBusyError(error: unknown): error is LoginAttemptBusyError {
  return error instanceof LoginAttemptBusyError;
}

/** 503 + Retry-After：计数无法在期限内落库时拒绝本次请求（不放行、不返回 500） */
export function loginAttemptBusyResponse(): NextResponse {
  return NextResponse.json(
    { error: '验证请求过于频繁，服务繁忙，请稍后再试', busy: true },
    { status: 503, headers: { 'Cache-Control': 'no-store', 'Retry-After': String(LOGIN_ATTEMPT_BUSY_RETRY_AFTER_SECONDS) } },
  );
}

const RETRYABLE_PRISMA_CODES = new Set(['P2028', 'P2034', 'P1001', 'P2024']);
const RETRYABLE_PG_CODES = new Set(['40001', '40P01', '55P03', '57014']);

/** 可重试：Prisma 事务 API 错误（取不到连接/事务超时）、写冲突/死锁、PG 序列化失败、死锁、锁等待/语句超时 */
export function isRetryableLoginAttemptError(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current && typeof current === 'object'; depth += 1) {
    const e = current as { code?: unknown; meta?: { code?: unknown; driverAdapterError?: { cause?: { originalCode?: unknown; code?: unknown } } }; cause?: unknown; message?: unknown };
    const code = typeof e.code === 'string' ? e.code : '';
    if (RETRYABLE_PRISMA_CODES.has(code) || RETRYABLE_PG_CODES.has(code)) return true;
    const metaCode = typeof e.meta?.code === 'string' ? e.meta.code : '';
    if (RETRYABLE_PG_CODES.has(metaCode)) return true;
    const adapterCause = e.meta?.driverAdapterError?.cause;
    const adapterCode = typeof adapterCause?.originalCode === 'string' ? adapterCause.originalCode : typeof adapterCause?.code === 'string' ? adapterCause.code : '';
    if (RETRYABLE_PG_CODES.has(adapterCode)) return true;
    if (typeof e.message === 'string' && /Unable to start a transaction in the given time|Transaction already closed|could not serialize access|deadlock detected/i.test(e.message)) return true;
    current = e.cause;
  }
  return false;
}

const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** 有限次重试；只对可重试错误重试，其他错误原样抛出。供测试注入 attempt / sleep。 */
export async function withLoginAttemptRetry<T>(
  attempt: () => Promise<T>,
  opts: { maxAttempts?: number; sleepFn?: (ms: number) => Promise<void>; random?: () => number } = {},
): Promise<T> {
  const maxAttempts = opts.maxAttempts ?? LOGIN_ATTEMPT_TX_MAX_ATTEMPTS;
  const wait = opts.sleepFn ?? sleep;
  const random = opts.random ?? Math.random;
  let lastError: unknown;
  for (let i = 1; i <= maxAttempts; i += 1) {
    try {
      return await attempt();
    } catch (error) {
      if (!isRetryableLoginAttemptError(error)) throw error;
      lastError = error;
      if (i < maxAttempts) await wait(Math.round(100 * 2 ** (i - 1) + random() * 100));
    }
  }
  console.warn('[ERP][AUTH] 登录失败计数事务多次重试仍繁忙，本次请求返回 503');
  throw new LoginAttemptBusyError(lastError);
}

export interface LoginAttemptFailureState {
  failCount: number;
  lockedUntil: Date | null;
  /** v2.1.23：计数窗口起点 */
  windowStart: Date;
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
  existing: { failCount: number; lockedUntil: Date | null; windowStart: Date },
  now: Date,
  threshold: number,
  lockMinutes: number,
  windowMinutes?: number,
): LoginAttemptFailureState {
  if (existing.lockedUntil && existing.lockedUntil.getTime() > now.getTime()) {
    return {
      failCount: existing.failCount,
      lockedUntil: new Date(existing.lockedUntil),
      windowStart: new Date(existing.windowStart),
      locked: true,
      changed: false,
    };
  }

  const expiredLock = Boolean(existing.lockedUntil && existing.lockedUntil.getTime() <= now.getTime());
  const windowed = typeof windowMinutes === 'number' && windowMinutes > 0;
  const windowExpired = windowed && now.getTime() - existing.windowStart.getTime() >= windowMinutes * 60_000;
  const restart = expiredLock || windowExpired || existing.failCount <= 0;
  const failCount = restart ? 1 : existing.failCount + 1;
  const windowStart = restart ? new Date(now) : new Date(existing.windowStart);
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
  const result = await withLoginAttemptRetry(() => publicPrisma.$transaction(async (tx) => {
    // 尚无计数行时，FOR UPDATE 锁不到任何东西；先按 key 串行化建行及后续更新。
    await tx.$queryRaw<Array<{ acquired: boolean }>>`
      SELECT pg_advisory_xact_lock(hashtextextended(${key}, 0)) IS NULL AS acquired
    `;

    await tx.loginAttempt.upsert({
      where: { key },
      update: {},
      create: { key, failCount: 0, windowStart: new Date() },
    });

    const rows = await tx.$queryRaw<Array<{ fail_count: number; locked_until: Date | null; window_start: Date }>>`
      SELECT "fail_count", "locked_until", "window_start"
      FROM "public"."login_attempts"
      WHERE "key" = ${key}
      FOR UPDATE
    `;
    const row = rows[0];
    const now = new Date();
    if (!row) {
      // v2.2.75-fix4：若后台清理恰好在 upsert 与 FOR UPDATE 之间删除了陈旧行，在当前 advisory lock 事务内直接重建并计数
      const rebuilt = nextLoginAttemptFailureState(
        { failCount: 0, lockedUntil: null, windowStart: now },
        now,
        threshold,
        lockMinutes,
        windowMinutes,
      );
      await tx.loginAttempt.upsert({
        where: { key },
        update: { failCount: rebuilt.failCount, lockedUntil: rebuilt.lockedUntil, windowStart: rebuilt.windowStart },
        create: { key, failCount: rebuilt.failCount, lockedUntil: rebuilt.lockedUntil, windowStart: rebuilt.windowStart },
      });
      return { lockedNow: rebuilt.locked, failCount: rebuilt.failCount };
    }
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
  }, { maxWait: LOGIN_ATTEMPT_TX_MAX_WAIT_MS, timeout: LOGIN_ATTEMPT_TX_TIMEOUT_MS }));
  // v2.2.75-fix3：按 1% 抽样异步清理超过 24 小时且已解锁的陈旧防爆破记录，防止 public.login_attempts 无限累积
  if (Math.random() < 0.01) {
    const now = new Date();
    const staleBefore = new Date(now.getTime() - 24 * 60 * 60 * 1000);
    void publicPrisma.loginAttempt.deleteMany({
      where: {
        windowStart: { lt: staleBefore },
        updatedAt: { lt: staleBefore },
        OR: [{ lockedUntil: null }, { lockedUntil: { lt: now } }],
      },
    }).catch(() => {});
  }
  return result;
}
