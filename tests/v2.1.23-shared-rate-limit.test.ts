import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { createMemoryRateLimiter, AUTH_RATE_LIMIT, API_RATE_LIMIT, isAuthRateLimitedPath } from '../src/lib/rate-limit-memory';
import { consumeRateLimit, createPostgresRateLimitStore, enforceAuthRateLimit, type RateLimitStore, type RawQuery } from '../src/lib/rate-limit';
import { nextLoginAttemptFailureState } from '../src/lib/login-attempts';

const root = process.cwd();
const read = (path: string) => readFileSync(`${root}/${path}`, 'utf8');

/** 与 PostgreSQL 原子 UPSERT 语义相同的共享存储（单线程 Map，每次 hit 不可分割），代表「同一张数据库表」 */
function sharedStore(clock: { now: number }): RateLimitStore & { rows: Map<string, { count: number; expiresAt: number }> } {
  const rows = new Map<string, { count: number; expiresAt: number }>();
  return {
    rows,
    async hit(key, windowMs) {
      await Promise.resolve();
      const row = rows.get(key);
      if (!row || row.expiresAt <= clock.now) {
        const next = { count: 1, expiresAt: clock.now + windowMs };
        rows.set(key, next);
        return { count: 1, resetAt: new Date(next.expiresAt) };
      }
      row.count += 1;
      return { count: row.count, resetAt: new Date(row.expiresAt) };
    },
  };
}

/** 模拟一个 worker：先过 proxy 的进程内快速拒绝，再进路由做共享计数 */
function worker(store: RateLimitStore) {
  const memory = createMemoryRateLimiter();
  return async (ip: string, now: number) => {
    if (!memory.hit(`auth:${ip}`, AUTH_RATE_LIMIT.limit, AUTH_RATE_LIMIT.windowMs, now)) return 429;
    const res = await enforceAuthRateLimit(ip, { store, random: () => 1 });
    return res ? res.status : 200;
  };
}

test('two workers share one quota: 20 auth requests per IP per minute in total, not 20 per worker', async () => {
  const clock = { now: Date.UTC(2026, 11, 6, 8, 0, 0) };
  const store = sharedStore(clock);
  const a = worker(store);
  const b = worker(store);
  const statuses: number[] = [];
  for (let i = 0; i < 30; i += 1) statuses.push(await (i % 2 === 0 ? a : b)('203.0.113.9', clock.now));
  assert.equal(statuses.filter((s) => s === 200).length, 20, '两个进程合计只放行 20 次');
  assert.equal(statuses.filter((s) => s === 429).length, 10);
  assert.deepEqual(statuses.slice(0, 20), Array(20).fill(200));
  // 旧实现（只有进程内 Map）每个进程各放行 15 次 = 30 次全部放行：证明快速路径本身不够
  const oldA = createMemoryRateLimiter();
  const oldB = createMemoryRateLimiter();
  let oldAllowed = 0;
  for (let i = 0; i < 30; i += 1) if ((i % 2 === 0 ? oldA : oldB).hit('auth:x', 20, 60_000, clock.now)) oldAllowed += 1;
  assert.equal(oldAllowed, 30);
  // 其它 IP 不受影响
  assert.equal(await a('198.51.100.7', clock.now), 200);
});

test('concurrent requests from two workers never exceed the shared limit', async () => {
  const clock = { now: Date.UTC(2026, 11, 6, 8, 0, 0) };
  const store = sharedStore(clock);
  const a = worker(store);
  const b = worker(store);
  const results = await Promise.all(Array.from({ length: 50 }, (_, i) => (i % 2 ? a : b)('192.0.2.1', clock.now)));
  assert.equal(results.filter((s) => s === 200).length, 20);
});

test('window resets after it expires and 429 carries Retry-After', async () => {
  const clock = { now: Date.UTC(2026, 11, 6, 8, 0, 0) };
  const store = sharedStore(clock);
  for (let i = 0; i < 20; i += 1) assert.equal(await enforceAuthRateLimit('ip1', { store, random: () => 1 }), null);
  const blocked = await enforceAuthRateLimit('ip1', { store, random: () => 1 });
  assert.equal(blocked?.status, 429);
  assert.ok(Number(blocked?.headers.get('retry-after')) >= 1);
  clock.now += 60_000;
  assert.equal(await enforceAuthRateLimit('ip1', { store, random: () => 1 }), null);
  assert.equal(store.rows.get('auth:ip1')?.count, 1);
});

test('database errors fail open (process-local limiter still applies)', async () => {
  const broken: RateLimitStore = { hit: async () => { throw new Error('db down'); } };
  const original = console.warn;
  console.warn = () => {};
  try {
    assert.equal(await enforceAuthRateLimit('ip', { store: broken }), null);
  } finally {
    console.warn = original;
  }
});

test('consumeRateLimit reports count / limit', async () => {
  const clock = { now: Date.UTC(2026, 11, 6, 8, 0, 0) };
  const store = sharedStore(clock);
  const d1 = await consumeRateLimit(store, 'k', 2, 60_000, new Date(clock.now));
  const d3 = (await consumeRateLimit(store, 'k', 2, 60_000, new Date(clock.now)), await consumeRateLimit(store, 'k', 2, 60_000, new Date(clock.now)));
  assert.equal(d1.allowed, true);
  assert.equal(d3.allowed, false);
  assert.equal(d3.count, 3);
  assert.equal(d3.retryAfterSec, 60);
});

test('PostgreSQL store issues a single atomic INSERT ... ON CONFLICT DO UPDATE ... RETURNING on public.rate_limits', async () => {
  const seen: string[] = [];
  const query: RawQuery = async <T,>(strings: TemplateStringsArray) => {
    seen.push(strings.join('?'));
    return [{ count: 3, expires_at: new Date('2026-12-06T08:01:00Z') }] as T;
  };
  const store = createPostgresRateLimitStore(query);
  const hit = await store.hit('auth:1.2.3.4', 60_000);
  assert.equal(hit.count, 3);
  assert.equal(seen.length, 1);
  assert.match(seen[0], /INSERT INTO "public"\."rate_limits"/);
  assert.match(seen[0], /ON CONFLICT \("key"\) DO UPDATE/);
  assert.match(seen[0], /CASE WHEN "rate_limits"\."expires_at" <= \(now\(\) AT TIME ZONE 'UTC'\) THEN 1 ELSE "rate_limits"\."count" \+ 1 END/);
  assert.match(seen[0], /RETURNING "count", "expires_at"/);
});

test('schema, routes and proxy are wired (table created by prisma db push; no manual migration)', () => {
  const schema = read('prisma/schema.prisma');
  assert.match(schema, /model RateLimit \{[\s\S]*key\s+String\s+@id[\s\S]*@@map\("rate_limits"\)/);
  assert.match(schema, /model LoginAttempt \{[\s\S]*windowStart DateTime\s+@default\(now\(\)\) @map\("window_start"\)/);
  for (const route of ['src/app/api/auth/login/route.ts', 'src/app/api/auth/verify-biometric-login/route.ts', 'src/app/api/tenants/register/route.ts', 'src/app/api/superadmin/setup/route.ts']) {
    assert.match(read(route), /await enforceAuthRateLimit\(/, route);
  }
  const proxy = read('src/proxy.ts');
  assert.doesNotMatch(proxy, /300 次/);
  assert.doesNotMatch(proxy, /new Map<string, { count: number; resetAt: number }>/);
  assert.match(proxy, /memoryLimiters\.auth\.hit\(`auth:\$\{access\.clientIp\}`/);
  assert.match(proxy, /memoryLimiters\.api\.hit\(`api:\$\{access\.clientIp\}`/);
  assert.equal(API_RATE_LIMIT.limit, 600);
  assert.equal(AUTH_RATE_LIMIT.limit, 20);
  assert.ok(isAuthRateLimitedPath('/api/superadmin/setup'));
  assert.ok(!isAuthRateLimitedPath('/api/products'));
  assert.match(read('docker-entrypoint.sh'), /db push/);
});

test('login lockout: per-user 5 / 15 min, per-IP 20 / 15 min, fixed window', () => {
  const auth = read('src/lib/auth.ts');
  assert.match(auth, /export const LOCK_THRESHOLD = 5;/);
  assert.match(auth, /export const IP_LOCK_THRESHOLD = 20;/);
  assert.match(auth, /export const LOCK_WINDOW_MINUTES = 15;/);
  assert.match(auth, /key\.startsWith\('ip:'\) \? IP_LOCK_THRESHOLD : LOCK_THRESHOLD/);

  const t0 = new Date(Date.UTC(2026, 11, 6, 8, 0, 0));
  // 共用出口 IP：同一 15 分钟内 19 次失败不锁 IP，第 20 次才锁
  let ipState: { failCount: number; lockedUntil: Date | null; windowStart: Date } = { failCount: 0, lockedUntil: null, windowStart: t0 };
  for (let i = 1; i < 20; i += 1) {
    const n = nextLoginAttemptFailureState(ipState, new Date(t0.getTime() + i * 1000), 20, 15, 15);
    assert.equal(n.locked, false, `IP 第 ${i} 次不应锁定`);
    ipState = n;
  }
  assert.equal(nextLoginAttemptFailureState(ipState, new Date(t0.getTime() + 20_000), 20, 15, 15).locked, true);
  // 同一账号第 5 次即锁
  let userState = nextLoginAttemptFailureState({ failCount: 0, lockedUntil: null, windowStart: t0 }, t0, 5, 15, 15);
  for (let i = 2; i <= 5; i += 1) userState = nextLoginAttemptFailureState(userState, new Date(t0.getTime() + i * 1000), 5, 15, 15);
  assert.equal(userState.locked, true);
  // 超过 15 分钟窗口的旧失败不再累计
  const stale = nextLoginAttemptFailureState({ failCount: 19, lockedUntil: null, windowStart: t0 }, new Date(t0.getTime() + 15 * 60_000), 20, 15, 15);
  assert.equal(stale.failCount, 1);
  assert.equal(stale.locked, false);
  // 不传窗口参数（邀请码）保持旧行为
  assert.equal(nextLoginAttemptFailureState({ failCount: 4, lockedUntil: null, windowStart: t0 }, t0, 5, 15).failCount, 5);
});

test('successful login clears only the account counter, not the IP counter', () => {
  const auth = read('src/lib/auth.ts');
  const clear = auth.slice(auth.indexOf('export async function clearLoginFailures'), auth.indexOf('export async function clearLoginFailures') + 400);
  assert.match(clear, /lockoutKeys\(UNTRUSTED_PEER, username\)/);
  assert.match(read('src/app/api/auth/login/route.ts'), /loginLockedMessage\(fail\)/);
  assert.doesNotMatch(read('src/app/api/auth/login/route.ts'), /'连续失败 5 次，已锁定 15 分钟'/);
});

const pgUrl = process.env.JH_TEST_DATABASE_URL;
test('real PostgreSQL: two connection pools hitting the same key concurrently get unique counts', { skip: !pgUrl && '未设置 JH_TEST_DATABASE_URL，跳过真实数据库并发测试' }, async () => {
  const { Pool } = await import('pg');
  const poolA = new Pool({ connectionString: pgUrl, max: 4 });
  const poolB = new Pool({ connectionString: pgUrl, max: 4 });
  const asQuery = (pool: InstanceType<typeof Pool>): RawQuery => async <T,>(strings: TemplateStringsArray, ...values: unknown[]) => {
    const text = strings.reduce((acc, part, i) => acc + part + (i < values.length ? `$${i + 1}` : ''), '');
    return (await pool.query(text, values)).rows as T;
  };
  try {
    await poolA.query(`CREATE TABLE IF NOT EXISTS "public"."rate_limits" ("key" TEXT PRIMARY KEY, "count" INTEGER NOT NULL DEFAULT 0, "window_start" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP, "expires_at" TIMESTAMP(3) NOT NULL)`);
    const key = `test:${Date.now()}:${Math.random()}`;
    const storeA = createPostgresRateLimitStore(asQuery(poolA));
    const storeB = createPostgresRateLimitStore(asQuery(poolB));
    const hits = await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? storeA : storeB).hit(key, 60_000)));
    const counts = hits.map((h) => h.count).sort((x, y) => x - y);
    assert.deepEqual(counts, Array.from({ length: 40 }, (_, i) => i + 1));
    const decisions = await Promise.all([consumeRateLimit(storeA, `${key}:d`, 20, 60_000), ...Array.from({ length: 29 }, (_, i) => consumeRateLimit(i % 2 ? storeA : storeB, `${key}:d`, 20, 60_000))]);
    assert.equal(decisions.filter((d) => d.allowed).length, 20);
    // 过期窗口重置
    await poolA.query(`UPDATE "public"."rate_limits" SET "expires_at" = (now() AT TIME ZONE 'UTC') - interval '1 second' WHERE "key" = $1`, [key]);
    assert.equal((await storeB.hit(key, 60_000)).count, 1);
    await storeA.prune?.();
    await poolA.query(`DELETE FROM "public"."rate_limits" WHERE "key" LIKE $1`, [`${key}%`]);
  } finally {
    await poolA.end();
    await poolB.end();
  }
});
