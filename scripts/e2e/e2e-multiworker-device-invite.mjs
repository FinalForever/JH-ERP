// v2.0.10+：通过两个独立生产 app 进程共享一次性 PostgreSQL，实测设备上限 advisory lock 与错误邀请码失败计数。
// 运行前必须在一次性数据库完成 prisma db push 和手工 seed，并在两个不同端口启动同一构建：
// E2E_BASES=http://127.0.0.1:3011,http://127.0.0.1:3012 E2E_ADMIN_PASSWORD=... TEST_DATABASE_URL=... node scripts/e2e/e2e-multiworker-device-invite.mjs
import { Client } from 'pg';
import { tenantDb } from './lib.mjs';

const bases = (process.env.E2E_BASES || '').split(',').map((value) => value.trim()).filter(Boolean);
const password = process.env.E2E_ADMIN_PASSWORD;
const account = process.env.E2E_ACCOUNT || 'jiaheng';
if (bases.length !== 2 || !password || !process.env.TEST_DATABASE_URL) {
  console.error('需要两个 E2E_BASES、E2E_ADMIN_PASSWORD 和 TEST_DATABASE_URL；仅连接一次性 PostgreSQL。');
  process.exit(2);
}

let passed = 0;
let failed = 0;
function check(label, condition, extra = '') {
  if (condition) passed += 1;
  else failed += 1;
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);
  if (!condition) process.exitCode = 1;
}

function makeSession(base, userAgent = 'JH-ERP E2E Linux Chrome') {
  const cookies = new Map();
  return {
    cookies,
    async call(method, path, body) {
      const headers = { origin: base, 'user-agent': userAgent };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (cookies.size) headers.cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ');
      const response = await fetch(`${base}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';', 1)[0];
        const index = pair.indexOf('=');
        if (index > 0) cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch { json = text; }
      return { status: response.status, body: json };
    },
  };
}

const db = new Client({ connectionString: process.env.TEST_DATABASE_URL });
await db.connect();
let tenant;
try {
  tenant = await tenantDb(account);
  // GET also ensures the platform bootstrap row exists before direct test-fixture updates.
  const bootstrap = await makeSession(bases[0]).call('GET', '/api/tenants/register');
  check('两个 app 实例均已由外部启动且注册 bootstrap 可读', bootstrap.status === 200, `${bases.join(' / ')}; HTTP ${bootstrap.status}`);

  await tenant.query('BEGIN');
  let setting;
  try {
    setting = await tenant.query('UPDATE system_settings SET max_pc_devices = 1, max_mobile_devices = 10 WHERE id = 1');
    await tenant.query('DELETE FROM device_sessions');
    await tenant.query('COMMIT');
  } catch (error) {
    await tenant.query('ROLLBACK').catch(() => {});
    throw error;
  }
  await db.query("DELETE FROM public.login_attempts WHERE key LIKE 'invite-ip:%'");
  // 仅在一次性公共测试库清除认证全局限流窗口，避免此前 E2E 的同 IP 请求污染断言。
  await db.query("DELETE FROM public.rate_limits WHERE key LIKE 'auth:%'");
  check('一次性账套已设 PC 上限 1，且清空前置设备会话', setting.rowCount === 1, `settings rows=${setting.rowCount}`);

  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  const uaA = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/132.0.0.0 JH-ERP-worker-A';
  const uaB = 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 Chrome/132.0.0.0 JH-ERP-worker-B';
  const workerA = makeSession(bases[0], uaA);
  const workerB = makeSession(bases[1], uaB);
  const loginBody = { account, username: 'admin', password };
  const results = await Promise.all([
    workerA.call('POST', '/api/auth/login', loginBody),
    workerB.call('POST', '/api/auth/login', loginBody),
  ]);
  const winners = results.filter((result) => result.status === 200);
  const rejected = results.filter((result) => result.status === 409);
  check('两个独立 app 进程同时登录，限额 1 下恰好一成功一拒绝', winners.length === 1 && rejected.length === 1,
    `HTTP ${results.map((result) => result.status).join(',')}; ${results.map((result) => result.body?.error || '').filter(Boolean).join(' | ')}`);
  const active = await tenant.query("SELECT count(*)::int AS n FROM device_sessions WHERE device_type = 'PC' AND revoked_at IS NULL AND expires_at > now()");
  check('竞争后 PostgreSQL 中恰有一个有效 PC 会话', Number(active.rows[0]?.n) === 1, `active=${active.rows[0]?.n}`);

  const winner = results[0].status === 200 ? workerA : workerB;
  const meA = await winner.call('GET', '/api/auth/me');
  const crossWorker = makeSession(bases[1], 'JH-ERP cross-worker verification');
  for (const [name, value] of winner.cookies) crossWorker.cookies.set(name, value);
  const meB = await crossWorker.call('GET', '/api/auth/me');
  check('获胜会话在两个 app 进程间均可校验', meA.status === 200 && meB.status === 200, `HTTP ${meA.status}/${meB.status}`);

  const platform = await db.query(
    'UPDATE public.platform_settings SET allow_public_registration = true, require_invite_code = true, registration_invite_code = $1 WHERE id = 1',
    [''],
  );
  check('一次性平台打开自主注册并要求邀请码', platform.rowCount === 1, `settings rows=${platform.rowCount}`);

  const bodyFor = (index) => ({
    accountCode: `e2e${suffix}${index}`.slice(0, 32),
    shopName: `合成并发注册${index}`,
    adminUsername: 'admin',
    adminName: '测试管理员',
    adminPassword: password,
    inviteCode: `NO-SUCH-CODE-${suffix}-${index}`.slice(0, 40),
  });
  // 12 个并发请求高于邀请码锁定阈值 10，但低于认证接口共用的 20 次/分钟限额。
  const attempts = 12;
  const inviteResults = await Promise.all(Array.from({ length: attempts }, (_, index) => {
    const base = index % 2 === 0 ? bases[0] : bases[1];
    return makeSession(base, 'JH-ERP synthetic invalid-invite probe').call('POST', '/api/tenants/register', bodyFor(index));
  }));
  const statuses = inviteResults.map((result) => result.status);
  const state = await db.query(
    "SELECT key, fail_count, locked_until, locked_until > (now() AT TIME ZONE 'UTC') AS locked_future FROM public.login_attempts WHERE key LIKE 'invite-ip:%' ORDER BY updated_at DESC LIMIT 2",
  );
  const row = state.rows[0];
  const expectedInviteRejection = inviteResults.every((result) =>
    (result.status === 403 && result.body?.error === '注册邀请码不正确')
      || (result.status === 429 && String(result.body?.error || '').includes('邀请码错误次数过多')),
  );
  const lockout429 = inviteResults.filter((result) => result.status === 429 && String(result.body?.error || '').includes('邀请码错误次数过多')).length;
  const proxy429 = inviteResults.filter((result) => result.status === 429 && String(result.body?.error || '').includes('请求过于频繁')).length;
  check('两个 app 进程并发提交 12 个未知邀请码，均到达邀请码验证且未触发代理限流', expectedInviteRejection,
    `403=${statuses.filter((s) => s === 403).length}, invite-lockout-429=${lockout429}, proxy-rate-limit-429=${proxy429}, other=${statuses.filter((s) => s !== 403 && s !== 429).join(',')}`);
  check('邀请码失败计数无丢失且在阈值 10 精确锁定', state.rows.length === 1 && Number(row?.fail_count) === 10 && row?.locked_until && row?.locked_future === true, JSON.stringify(row || null));
  const lockedRetry = await makeSession(bases[1]).call('POST', '/api/tenants/register', bodyFor(99));
  const afterRetry = await db.query('SELECT fail_count FROM public.login_attempts WHERE key = $1', [row?.key || '']);
  check('锁定后新请求由邀请码 API 返回 429 且计数不继续变化', lockedRetry.status === 429
    && String(lockedRetry.body?.error || '').includes('邀请码错误次数过多') && Number(afterRetry.rows[0]?.fail_count) === 10,
    `HTTP ${lockedRetry.status}, fail_count=${afterRetry.rows[0]?.fail_count}`);
} catch (error) {
  failed += 1;
  process.exitCode = 1;
  console.error('E2E abort:', error?.stack || error);
} finally {
  await tenant?.end().catch(() => {});
  await db.end().catch(() => {});
  console.log(`E2E summary: ${passed}/${passed + failed} passed, ${failed} failed`);
}
