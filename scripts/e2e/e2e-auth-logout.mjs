// v2.0.10：真实 HTTP + PostgreSQL 合成数据验证超管/账套退出后的旧 Cookie 撤销与根路径保护。
// 用法：E2E_SUPERADMIN_PASSWORD=... E2E_TENANT_ADMIN_PASSWORD=... JWT_SECRET=... node scripts/e2e/e2e-auth-logout.mjs
import { SignJWT } from 'jose';
import { BASE, check, db, session } from './lib.mjs';

const SA_USER = process.env.E2E_SUPERADMIN_USERNAME || 'root';
const SA_PASS = process.env.E2E_SUPERADMIN_PASSWORD;
const TENANT_PASS = process.env.E2E_TENANT_ADMIN_PASSWORD;
const JWT_SECRET = process.env.JWT_SECRET;
if (!SA_PASS || !TENANT_PASS || !JWT_SECRET || JWT_SECRET.length < 16) {
  console.error('需要 E2E_SUPERADMIN_PASSWORD、E2E_TENANT_ADMIN_PASSWORD，以及长度至少 16 的 JWT_SECRET');
  process.exit(2);
}

function cookieHeader(jar) {
  return [...jar].map(([key, value]) => `${key}=${value}`).join('; ');
}
async function raw(method, path, cookie, body) {
  const headers = { origin: BASE };
  if (cookie) headers.cookie = cookie;
  if (body !== undefined) headers['content-type'] = 'application/json';
  const response = await fetch(`${BASE}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
    redirect: 'manual',
    cache: 'no-store',
  });
  const text = await response.text();
  let parsed;
  try { parsed = JSON.parse(text); } catch { parsed = text; }
  return {
    status: response.status,
    location: response.headers.get('location'),
    cacheControl: response.headers.get('cache-control'),
    body: parsed,
  };
}
function wentToLogin(result) {
  if (result.status < 300 || result.status >= 400 || !result.location) return false;
  try { return new URL(result.location, BASE).pathname === '/login'; } catch { return false; }
}

const setupSession = session();
let result = await setupSession.call('GET', '/api/superadmin/setup');
if (result.body?.initialized === false) {
  result = await setupSession.call('POST', '/api/superadmin/setup', {
    username: SA_USER,
    name: '合成测试超管',
    password: SA_PASS,
    enableTotp: false,
  });
  check('fresh-only 合成数据库完成首次超管初始化', result.status === 201, `${result.status} ${result.body?.error || ''}`);
} else {
  check('fresh-only 测试数据库初始化检查可达', result.status === 200 && result.body?.initialized === true, `${result.status}`);
}

const sa1 = session();
const sa1Login = await sa1.call('POST', '/api/auth/login', { loginType: 'superadmin', username: SA_USER, password: SA_PASS });
check('超管设备 A 登录并取得新型逐会话 Cookie', sa1Login.status === 200 && sa1Login.body?.user?.isSuperAdmin === true, `${sa1Login.status} ${sa1Login.body?.error || ''}`);
const sa2 = session();
const sa2Login = await sa2.call('POST', '/api/auth/login', { loginType: 'superadmin', username: SA_USER, password: SA_PASS });
check('超管设备 B 独立登录', sa2Login.status === 200, `${sa2Login.status} ${sa2Login.body?.error || ''}`);
const staleSaCookie = cookieHeader(sa1.jar);
const saRootBefore = await raw('GET', '/', staleSaCookie);
check('超管退出前携带 Cookie 访问根路径返回控制台', saRootBefore.status === 200, `${saRootBefore.status}`);
check('超管工作台响应明确禁止缓存', /no-store/.test(saRootBefore.cacheControl || ''), `${saRootBefore.cacheControl || '(missing)'}`);
result = await sa1.call('POST', '/api/auth/logout');
check('超管设备 A 退出接口成功', result.status === 200 && result.body?.ok === true, `${result.status} ${result.body?.error || ''}`);
check('超管退出响应清除浏览器 Cookie', sa1.jar.get('erp_session') === '' && sa1.jar.get('erp_elevated') === '', '');
const auditDb = await db('public');
const logoutAudit = await auditDb.query(
  'SELECT count(*)::int AS count FROM audit_logs WHERE action = $1 AND entity_id = $2 AND user_id IS NULL AND username IS NOT NULL',
  ['LOGOUT', sa1Login.body?.user?.id],
);
check('超管退出审计已落库且不触发账套用户外键冲突', Number(logoutAudit.rows[0]?.count || 0) >= 1, `记录数 ${logoutAudit.rows[0]?.count || 0}`);
await auditDb.end();
const saRootAfter = await raw('GET', '/', staleSaCookie);
check('超管退出后重放旧 Cookie 访问根路径被重定向登录页', wentToLogin(saRootAfter), `${saRootAfter.status} ${saRootAfter.location || ''}`);
const sa2StillValid = await sa2.call('GET', '/api/auth/me');
check('超管设备 A 退出不会撤销设备 B 的会话', sa2StillValid.status === 200, `${sa2StillValid.status}`);

// v2.2.74 起强制要求超管令牌携带服务端 sessionId（fail-closed）：v2.0.9 及更早版本的无 sessionId 超管 JWT 升级后直接 401 失效（需重新登录），退出接口仍可正常清理 Cookie。
const legacyToken = await new SignJWT({
  userId: sa1Login.body?.user?.id || sa2Login.body?.user?.id,
  username: SA_USER,
  name: sa2Login.body?.user?.name || '合成测试超管',
  role: 'ADMIN',
  tenantSchema: 'public',
  isSuperAdmin: true,
  sessionVersion: 0,
})
  .setProtectedHeader({ alg: 'HS256' })
  .setIssuedAt()
  .setExpirationTime('12h')
  .sign(new TextEncoder().encode(JWT_SECRET));
const legacyCookie = `erp_session=${legacyToken}`;
const legacyLoginCheck = await raw('GET', '/api/auth/me', legacyCookie);
check('旧版无 sessionId 的超管令牌在升级后被 fail-closed 拒绝（401）', legacyLoginCheck.status === 401, `${legacyLoginCheck.status}`);
const legacyLogout = await raw('POST', '/api/auth/logout', legacyCookie);
check('旧版超管令牌退出接口成功', legacyLogout.status === 200, `${legacyLogout.status}`);
const legacyRoot = await raw('GET', '/', legacyCookie);
check('旧版超管退出后重放原 JWT 访问根路径被拒绝', wentToLogin(legacyRoot), `${legacyRoot.status} ${legacyRoot.location || ''}`);

const suffix = Date.now().toString(36).slice(-7);
const accountCode = `logout${suffix}`;
result = await sa2.call('POST', '/api/tenants', {
  accountCode,
  shopName: '合成退出回归账套',
  adminUsername: 'admin',
  adminName: '合成管理员',
  adminPassword: TENANT_PASS,
});
const tenantCreated = result.body?.tenant;
check('通过超管创建独立合成账套', result.status === 201 && Boolean(tenantCreated?.schemaName), `${result.status} ${result.body?.error || ''}`);
if (result.status === 201) {
  const tenant = session();
  result = await tenant.call('POST', '/api/auth/login', { account: accountCode, username: 'admin', password: TENANT_PASS });
  check('账套管理员登录并取得设备会话', result.status === 200 && result.body?.user?.isSuperAdmin === false, `${result.status} ${result.body?.error || ''}`);
  const tenantUserId = result.body?.user?.id;
  const staleTenantCookie = cookieHeader(tenant.jar);
  const tenantRootBefore = await raw('GET', '/', staleTenantCookie);
  check('账套退出前携带 Cookie 访问根路径返回业务工作台', tenantRootBefore.status === 200, `${tenantRootBefore.status}`);
  check('账套工作台响应明确禁止缓存', /no-store/.test(tenantRootBefore.cacheControl || ''), `${tenantRootBefore.cacheControl || '(missing)'}`);
  result = await tenant.call('POST', '/api/auth/logout');
  check('账套管理员退出接口撤销当前设备会话', result.status === 200 && result.body?.ok === true, `${result.status} ${result.body?.error || ''}`);
  check('账套退出响应清除浏览器 Cookie', tenant.jar.get('erp_session') === '', '');
  const tenantAuditDb = await db(tenantCreated.schemaName);
  const tenantLogoutAudit = await tenantAuditDb.query(
    'SELECT count(*)::int AS count FROM audit_logs WHERE action = $1 AND entity_id = $2 AND user_id = $2',
    ['LOGOUT', tenantUserId],
  );
  check('账套退出审计写入对应租户 Schema', Number(tenantLogoutAudit.rows[0]?.count || 0) >= 1, `记录数 ${tenantLogoutAudit.rows[0]?.count || 0}`);
  await tenantAuditDb.end();
  const tenantRootAfter = await raw('GET', '/', staleTenantCookie);
  check('账套退出后重放旧 Cookie 访问根路径被重定向登录页', wentToLogin(tenantRootAfter), `${tenantRootAfter.status} ${tenantRootAfter.location || ''}`);
  const tenantMeAfter = await raw('GET', '/api/auth/me', staleTenantCookie);
  check('账套退出后 /api/auth/me 返回未登录', tenantMeAfter.status === 401, `${tenantMeAfter.status}`);
  check('账套身份复核 API 不缓存失效响应', tenantMeAfter.cacheControl === 'no-store', `${tenantMeAfter.cacheControl || '(missing)'}`);
}
