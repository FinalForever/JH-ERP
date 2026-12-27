/**
 * v2.1.23：进程内固定窗口限流（无数据库依赖，可在 src/proxy.ts 中使用）。
 *
 * 注意：计数只在当前 Node.js 进程内有效。多个 app 实例 / worker 时每个进程各自计数，
 * 实际额度会按进程数放大，因此只用于：
 *   1. 普通 API 的粗粒度防洪（每账套用户 / 每 IP 600 次/分钟，按进程计）；
 *   2. 认证接口的「快速拒绝」前置过滤——本进程计数 ≤ 全局计数，本进程已超额时全局必然超额，
 *      所以提前拒绝是安全的；真正的全局额度由 src/lib/rate-limit.ts（PostgreSQL 共享计数）在路由里执行。
 */
export interface MemoryRateLimiter {
  /** 记一次请求；返回 true = 放行 */
  hit(key: string, limit: number, windowMs: number, now?: number): boolean;
  /** 当前桶数（测试 / 诊断） */
  size(): number;
}

/** 已验签请求按租户和用户隔离；缺少身份字段时回退到可信客户端 IP。 */
export function getApiRateLimitKey(payload: unknown, clientIp: string): string {
  const identity: Record<string, unknown> = payload !== null && typeof payload === 'object'
    ? payload as Record<string, unknown>
    : {};
  const { tenantSchema, userId } = identity;
  if (typeof tenantSchema === 'string' && tenantSchema.length > 0 && typeof userId === 'string' && userId.length > 0) {
    return `api:u:${tenantSchema}:${userId}`;
  }
  return `api:${clientIp}`;
}

export function createMemoryRateLimiter(maxBuckets = 5000): MemoryRateLimiter {
  const buckets = new Map<string, { count: number; resetAt: number }>();
  return {
    hit(key, limit, windowMs, now = Date.now()) {
      const entry = buckets.get(key);
      if (!entry || entry.resetAt <= now) {
        if (entry) buckets.delete(key);
        // v2.1.54：硬性容量上限。先清过期桶；仍满时按插入顺序淘汰最旧的桶（Map 保持插入顺序），
        // 大量持续有效的高基数键（伪造来源 / 大量会话）也不能让 Map 无限增长。
        // 被淘汰的只是进程内粗粒度计数；认证接口的真正额度在 PostgreSQL 共享计数里，不受影响。
        if (buckets.size >= maxBuckets) {
          for (const [k, v] of buckets) if (v.resetAt <= now) buckets.delete(k);
          while (buckets.size >= maxBuckets) {
            const oldest = buckets.keys().next();
            if (oldest.done) break;
            buckets.delete(oldest.value);
          }
        }
        buckets.set(key, { count: 1, resetAt: now + windowMs });
        return true;
      }
      if (entry.count >= limit) return false;
      entry.count += 1;
      return true;
    },
    size() {
      return buckets.size;
    },
  };
}

/** 认证类接口（登录 / 注册 / 超管初始化）共用一个按 IP 的额度 */
export const AUTH_RATE_LIMIT = { limit: 20, windowMs: 60_000 } as const;
/** 普通 API（按账套用户，未登录按 IP），进程内计数 */
export const API_RATE_LIMIT = { limit: 600, windowMs: 60_000 } as const;
export const AUTH_RATE_LIMITED_PATHS = ['/api/auth/login', '/api/auth/device-recovery', '/api/tenants/register', '/api/superadmin/setup', '/api/superadmin/reauth'] as const;

/** 两类限流器拥有不同 Map 与淘汰队列，普通 API 高基数不能驱逐认证桶。 */
export function createMemoryRateLimitStores(maxBuckets = 5000): { api: MemoryRateLimiter; auth: MemoryRateLimiter } {
  return { api: createMemoryRateLimiter(maxBuckets), auth: createMemoryRateLimiter(maxBuckets) };
}

export function isAuthRateLimitedPath(pathname: string): boolean {
  return (AUTH_RATE_LIMITED_PATHS as readonly string[]).includes(pathname);
}
