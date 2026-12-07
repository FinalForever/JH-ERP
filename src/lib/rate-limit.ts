/**
 * v2.1.23：跨进程共享限流（PostgreSQL public.rate_limits，固定窗口）。
 *
 * 旧版只在 src/proxy.ts 里用进程内 Map 计数，多个 app 实例 / worker 时额度按进程数放大。
 * 认证类接口（/api/auth/login、/api/auth/verify-biometric-login、/api/tenants/register、/api/superadmin/setup）改为在路由处理函数里
 * 调用 enforceAuthRateLimit()：一条 INSERT ... ON CONFLICT DO UPDATE ... RETURNING 原子地
 * 「过期则重置窗口、否则 +1」并返回本窗口计数，所有进程共享同一行，不会放大。
 *
 * proxy.ts 仍保留进程内快速拒绝（本进程计数 ≤ 全局计数，安全），普通 API 600 次/分钟仍为进程内计数。
 * 表由 prisma/schema.prisma 的 RateLimit 模型定义，容器启动时 `prisma db push` 自动创建，无需手工迁移。
 */
import { NextResponse } from 'next/server';
import { AUTH_RATE_LIMIT } from './rate-limit-memory';

export interface RateLimitHit {
  /** 本窗口内（含本次）的计数 */
  count: number;
  /** 本窗口结束时间 */
  resetAt: Date;
}

export interface RateLimitStore {
  hit(key: string, windowMs: number): Promise<RateLimitHit>;
  /** 删除早已过期的计数行（可选） */
  prune?(): Promise<void>;
}

export interface RateLimitDecision {
  allowed: boolean;
  count: number;
  limit: number;
  retryAfterSec: number;
}

/** 生成共享计数 SQL 用的最小执行器接口（Prisma $queryRaw 或测试里的 pg 客户端） */
export type RawQuery = <T>(strings: TemplateStringsArray, ...values: unknown[]) => Promise<T>;

/**
 * 原子固定窗口 UPSERT。时间统一用数据库时钟（UTC 无时区 timestamp，与 Prisma DateTime 存储一致），
 * 不依赖各 app 进程的本地时钟。不能改回「先 SELECT 再 UPDATE」。
 */
export function createPostgresRateLimitStore(query: RawQuery): RateLimitStore {
  return {
    async hit(key, windowMs) {
      const ms = Math.max(1, Math.floor(windowMs));
      const rows = await query<Array<{ count: number | bigint; expires_at: Date }>>`
        INSERT INTO "public"."rate_limits" ("key", "count", "window_start", "expires_at")
        VALUES (${key}, 1, (now() AT TIME ZONE 'UTC'), (now() AT TIME ZONE 'UTC') + (${ms}::int * interval '1 millisecond'))
        ON CONFLICT ("key") DO UPDATE SET
          "count" = CASE WHEN "rate_limits"."expires_at" <= (now() AT TIME ZONE 'UTC') THEN 1 ELSE "rate_limits"."count" + 1 END,
          "window_start" = CASE WHEN "rate_limits"."expires_at" <= (now() AT TIME ZONE 'UTC') THEN (now() AT TIME ZONE 'UTC') ELSE "rate_limits"."window_start" END,
          "expires_at" = CASE WHEN "rate_limits"."expires_at" <= (now() AT TIME ZONE 'UTC') THEN EXCLUDED."expires_at" ELSE "rate_limits"."expires_at" END
        RETURNING "count", "expires_at"
      `;
      const row = rows[0];
      if (!row) throw new Error('限流计数写入失败');
      return { count: Number(row.count), resetAt: new Date(row.expires_at) };
    },
    async prune() {
      await query`DELETE FROM "public"."rate_limits" WHERE "expires_at" < (now() AT TIME ZONE 'UTC') - interval '10 minutes'`;
    },
  };
}

export async function consumeRateLimit(
  store: RateLimitStore,
  key: string,
  limit: number,
  windowMs: number,
  now: Date = new Date(),
): Promise<RateLimitDecision> {
  const hit = await store.hit(key, windowMs);
  const retryAfterSec = Math.max(1, Math.ceil((hit.resetAt.getTime() - now.getTime()) / 1000));
  return { allowed: hit.count <= limit, count: hit.count, limit, retryAfterSec };
}

let defaultStore: RateLimitStore | null = null;
async function getDefaultStore(): Promise<RateLimitStore> {
  if (defaultStore) return defaultStore;
  const { publicPrisma } = await import('./prisma');
  const query: RawQuery = (strings, ...values) => publicPrisma.$queryRaw(strings, ...values) as never;
  defaultStore = createPostgresRateLimitStore(query);
  return defaultStore;
}

/** 测试注入 */
export function setDefaultRateLimitStoreForTests(store: RateLimitStore | null) {
  defaultStore = store;
}

/**
 * 认证类接口的全局按 IP 限流（默认 20 次 / 分钟，认证接口共用 `auth:<ip>` 额度）。
 * 返回 429 响应表示应拒绝；返回 null 表示放行。数据库异常时放行（fail-open）并告警——
 * 此时 proxy.ts 的进程内快速拒绝仍在生效，且数据库不可用时登录本身也无法成功。
 */
export async function enforceAuthRateLimit(
  ip: string,
  options: { store?: RateLimitStore; limit?: number; windowMs?: number; random?: () => number } = {},
): Promise<NextResponse | null> {
  const limit = options.limit ?? AUTH_RATE_LIMIT.limit;
  const windowMs = options.windowMs ?? AUTH_RATE_LIMIT.windowMs;
  try {
    const store = options.store ?? (await getDefaultStore());
    const decision = await consumeRateLimit(store, `auth:${ip}`, limit, windowMs);
    if ((options.random ?? Math.random)() < 0.01) void store.prune?.().catch(() => {});
    if (decision.allowed) return null;
    return NextResponse.json(
      { error: '请求过于频繁，请稍后再试' },
      { status: 429, headers: { 'Cache-Control': 'no-store', 'Retry-After': String(decision.retryAfterSec) } },
    );
  } catch (error) {
    console.warn('[ERP][RATE-LIMIT] 共享限流计数失败，本次放行（进程内限流仍生效）：', error instanceof Error ? error.message : error);
    return null;
  }
}
