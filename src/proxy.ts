import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { evaluateAccess, INTERNAL_CLIENT_IP_HEADER, INTERNAL_HTTPS_HEADER, PROXY_SECRET_HEADER, sharedProxyBucketWarning } from '@/lib/access-guard';
import { DEVELOPMENT_JWT_SECRET, isConfiguredJwtSecret } from '@/lib/jwt-secret-config';
import { buildContentSecurityPolicy, createCspNonce } from '@/lib/csp-policy';
import { precheckRequestBody } from '@/lib/request-body-limit';
import { getPlatformRuntimeAccessSettings } from '@/lib/platform-runtime-settings';
import { verifyProxySharedSecret } from '@/lib/proxy-shared-secret';
import { verifyBackupAlertSignature } from '@/lib/backup-alert-signature';
import { isMutationOriginAllowed, mutationHostFromHeaders } from '@/lib/csrf';
import { API_RATE_LIMIT, AUTH_RATE_LIMIT, createMemoryRateLimitStores, getApiRateLimitKey, isAuthRateLimitedPath } from '@/lib/rate-limit-memory';
import { MOBILE_APP_MIN_VERSION, MOBILE_CORS_HEADERS, MOBILE_CORS_METHODS, mobileAppUpgradeMessage, outdatedMobileClient, trustedMobileClient, trustedMobilePreflightClient } from '@/lib/mobile-client';

const PUBLIC_PATHS = ['/login', '/api/auth/login', '/api/auth/logout', '/api/auth/device-recovery', '/api/tenants/register', '/api/superadmin/setup', '/api/internal/backup-alert', '/api/health', '/manifest.json', '/sw.js', '/icon.svg', '/icon-192.png', '/icon-512.png', '/apple-touch-icon.png', '/fonts'];
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MOBILE_MARKER = 'x-jh-trusted-mobile';

// v2.1.23：进程内固定窗口限流（零数据库开销）。注意只在本进程内计数——多 worker / 多实例时额度按进程数放大：
// - 普通 API 600 次/分钟（按账套用户，未登录按 IP）仍是进程内计数，只作粗粒度防洪；
// - 认证接口 20 次/分钟在这里只做「快速拒绝」（本进程计数 ≤ 全局计数，安全），全局额度由路由里的
//   enforceAuthRateLimit()（src/lib/rate-limit.ts，PostgreSQL 共享计数）执行。
// 两类计数器各有独立 Map；普通 API 的高基数桶无法淘汰认证快速拒绝计数。
const memoryLimiters = createMemoryRateLimitStores();
const accessLogAt = new Map<string, number>();
function logRejected(peer: string, reason: string) {
  const key = `${peer}|${reason}`;
  const now = Date.now();
  if ((accessLogAt.get(key) || 0) > now - 60_000) return;
  if (accessLogAt.size > 1000) accessLogAt.clear();
  accessLogAt.set(key, now);
  console.warn(`[ERP][ACCESS] 拒绝明文 http 访问：来源 ${peer || '(未知)'}，原因 ${reason}。如为内网/组网设备，请把其网段加入 HTTP_ALLOWED_CIDRS；公网请走 HTTPS。`);
}

// v2.1.25（MEDIUM-2）：经代理却未配置 / 未通过共享密钥时，每 10 分钟最多告警一次（按来源地址）
const sharedProxyWarnAt = new Map<string, number>();
function warnSharedProxyBucket(headers: Headers, access: ReturnType<typeof evaluateAccess>, proxySecretConfigured: boolean) {
  const message = sharedProxyBucketWarning(headers, access, proxySecretConfigured);
  if (!message) return;
  const now = Date.now();
  if ((sharedProxyWarnAt.get(access.peer) || 0) > now - 600_000) return;
  if (sharedProxyWarnAt.size > 100) sharedProxyWarnAt.clear();
  sharedProxyWarnAt.set(access.peer, now);
  console.warn(message);
}

export async function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const mobileClient = trustedMobileClient(request.headers);
  const mobileTrusted = mobileClient !== null;
  const mobileApiRequest = pathname.startsWith('/api/') && mobileTrusted;

  const nonce = createCspNonce();
  const cspHeader = buildContentSecurityPolicy(nonce, process.env.NODE_ENV !== 'production');
  const withCsp = (response: NextResponse) => {
    response.headers.set('Content-Security-Policy', cspHeader);
    if (mobileApiRequest && mobileClient) {
      response.headers.set('Access-Control-Allow-Origin', mobileClient.origin);
      response.headers.set('Access-Control-Expose-Headers', 'X-JH-System-Init-Token, Content-Disposition');
      const vary = response.headers.get('Vary') || '';
      if (!vary.split(',').some((value) => value.trim().toLowerCase() === 'origin')) {
        response.headers.set('Vary', vary ? `${vary}, Origin` : 'Origin');
      }
      response.headers.delete('Access-Control-Allow-Credentials');
    }
    return response;
  };

  if (request.method === 'TRACE') {
    return withCsp(NextResponse.json(
      { error: 'TRACE 方法不受支持' },
      { status: 501, headers: { 'Cache-Control': 'no-store', Connection: 'close' } },
    ));
  }

  // v2.1.54：请求体上限前置检查。Next.js 会在路由读取正文前把请求体（最多 proxyClientMaxBodySize=210MB）缓冲进内存，
  // 因此必须在这里按路径上限拒绝：Content-Length 超限 → 413；有正文却不声明长度（分块传输）→ 411。
  // 路由内仍用 readBodyBytesWithLimit / readFormDataWithLimit 流式兜底。PDF 导出沿用 PDF_EXPORT_MAX_BODY_BYTES。
  const runtimeAccess = await getPlatformRuntimeAccessSettings({ failClosedHttpOnDatabaseError: true });
  const runtimeSettings = runtimeAccess.settings;
  const proxySecretAuthenticated = !runtimeAccess.databaseUnavailable && verifyProxySharedSecret(
    request.headers.get(PROXY_SECRET_HEADER),
    runtimeAccess.proxySharedSecretHash,
  );
  const access = evaluateAccess(request.headers, {
    ...process.env,
    HTTP_ALLOWED_CIDRS: runtimeSettings.httpAllowedCidrs,
    HTTP_ACCESS_GUARD: runtimeSettings.httpAllowedCidrs === '' ? 'on' : process.env.HTTP_ACCESS_GUARD,
  }, proxySecretAuthenticated);
  const bodyPrecheck = precheckRequestBody(
    request.method,
    pathname,
    request.headers,
    pathname === '/api/export/pdf'
      ? { ...process.env, PDF_EXPORT_MAX_BODY_BYTES: String(runtimeSettings.pdf.exportMaxBodyBytes) }
      : process.env,
  );
  if (!bodyPrecheck.ok) {
    const tooLarge = bodyPrecheck.status === 413;
    const error = pathname === '/api/export/pdf' && tooLarge
      ? '导出内容过大，请减少单次导出的页数或图片'
      : tooLarge
        ? `请求内容超过 ${Math.floor(bodyPrecheck.limitBytes / (1024 * 1024))} MB 上限，已拒绝`
        : '请求缺少 Content-Length，已拒绝';
    return withCsp(NextResponse.json({ error }, { status: bodyPrecheck.status, headers: { 'Cache-Control': 'no-store', Connection: 'close' } }));
  }

  // v1.37：来源守卫。经 frpc 终止 TLS 并带共享密钥的请求视为 HTTPS；其余明文 http 仅放行 HTTP_ALLOWED_CIDRS 白名单网段
  if (pathname !== '/api/health') {
    warnSharedProxyBucket(request.headers, access, !runtimeAccess.databaseUnavailable && runtimeSettings.proxySharedSecretConfigured);
  }
  let validBackupAlertSignature = false;
  if (pathname === '/api/internal/backup-alert' && request.method === 'POST') {
    const declaredLength = Number(request.headers.get('content-length'));
    if (Number.isInteger(declaredLength) && declaredLength > 0 && declaredLength <= 4096) {
      const body = await request.clone().text();
      validBackupAlertSignature = await verifyBackupAlertSignature({
        secret: /CHANGE_ME|REPLACE_WITH/i.test(process.env.BACKUP_ALERT_SECRET || '') ? '' : (process.env.BACKUP_ALERT_SECRET || ''),
        timestamp: request.headers.get('x-jh-backup-timestamp'),
        nonce: request.headers.get('x-jh-backup-nonce'),
        signature: request.headers.get('x-jh-backup-signature'),
        body,
      });
    }
  }
  if (!access.allowed && !validBackupAlertSignature && pathname !== '/api/health') {
    logRejected(access.peer, access.reason);
    const message = '当前为未加密的 http 访问，且来源不在内网白名单内，已拒绝。请使用 HTTPS 域名访问。';
    if (pathname.startsWith('/api/')) {
      return withCsp(NextResponse.json({ error: message }, { status: 403, headers: { 'Cache-Control': 'no-store' } }));
    }
    return withCsp(new NextResponse(
      `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>请使用 HTTPS 访问</title><style nonce="${nonce}">body{font-family:system-ui,sans-serif;padding:40px;color:#334155}</style></head><body><h2>请使用 HTTPS 访问</h2><p>${message}</p></body></html>`,
      { status: 403, headers: { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' } }
    ));
  }
  const corsPreflight = request.method === 'OPTIONS' && request.headers.has('access-control-request-method');
  if (corsPreflight) {
    const preflightClient = pathname.startsWith('/api/') ? trustedMobilePreflightClient(request.headers) : null;
    if (!preflightClient) return withCsp(new NextResponse(null, { status: 403, headers: { 'Cache-Control': 'no-store' } }));
    const preflight = withCsp(new NextResponse(null, { status: 204 }));
    preflight.headers.set('Access-Control-Allow-Origin', preflightClient.origin);
    preflight.headers.set('Access-Control-Allow-Methods', MOBILE_CORS_METHODS.join(', '));
    preflight.headers.set('Access-Control-Allow-Headers', MOBILE_CORS_HEADERS.map((header) => header.replace(/(^|-)([a-z])/g, (_, sep: string, letter: string) => sep + letter.toUpperCase())).join(', '));
    preflight.headers.set('Access-Control-Max-Age', '600'); preflight.headers.set('Vary', 'Origin');
    return preflight;
  }
  // v2.1.16：低于最低兼容版本的 App 返回 426 与中文升级提示（带 CORS 头，App 能读到错误信息而不是 Load failed）
  const outdatedClient = pathname.startsWith('/api/') && !mobileTrusted ? outdatedMobileClient(request.headers) : null;
  if (outdatedClient) {
    const upgrade = withCsp(NextResponse.json(
      { error: mobileAppUpgradeMessage(outdatedClient.version), code: 'MOBILE_APP_TOO_OLD', minVersion: MOBILE_APP_MIN_VERSION },
      { status: 426, headers: { 'Cache-Control': 'no-store' } }
    ));
    upgrade.headers.set('Access-Control-Allow-Origin', outdatedClient.origin);
    upgrade.headers.set('Vary', 'Origin');
    return upgrade;
  }
  const forwardedHeaders = new Headers(request.headers);
  forwardedHeaders.delete(MOBILE_MARKER);
  if (mobileTrusted) forwardedHeaders.set(MOBILE_MARKER, '1');
  forwardedHeaders.set(INTERNAL_HTTPS_HEADER, access.https ? '1' : '0');
  forwardedHeaders.set(INTERNAL_CLIENT_IP_HEADER, access.clientIp);
  forwardedHeaders.set('x-nonce', nonce);
  forwardedHeaders.set('Content-Security-Policy', cspHeader);
  const forward = () => withCsp(NextResponse.next({ request: { headers: forwardedHeaders } }));

  if (pathname.startsWith('/_next/') || pathname.startsWith('/favicon')) {
    return forward();
  }

  // 1. CSRF 同源校验：拦截跨站伪造的写请求
  if (pathname.startsWith('/api/') && MUTATING_METHODS.has(request.method)) {
    const origin = request.headers.get('origin');
    const host = mutationHostFromHeaders(request.headers);
    const hasSessionCookie = Boolean(request.cookies.get('erp_session') || request.cookies.get('erp_elevated'));
    if (!mobileTrusted && !isMutationOriginAllowed({ origin, host, hasSessionCookie })) {
      return withCsp(NextResponse.json({ error: '非法跨站请求已被拦截 (CSRF)：缺少或不匹配的请求来源' }, { status: 403, headers: { 'Cache-Control': 'no-store' } }));
    }
  }

  // 2. 认证接口快速拒绝按可信来源 IP；普通 API 的主体桶必须等 JWT 验签后再选择。
  if (pathname.startsWith('/api/')) {
    if (isAuthRateLimitedPath(pathname) && !memoryLimiters.auth.hit(`auth:${access.clientIp}`, AUTH_RATE_LIMIT.limit, AUTH_RATE_LIMIT.windowMs)) {
      return withCsp(NextResponse.json({ error: '请求过于频繁，请稍后再试' }, { status: 429, headers: { 'Cache-Control': 'no-store' } }));
    }
    // 公共 API（例如 health）不经过 JWT 验签，按可信 IP 限流。
    if (!isAuthRateLimitedPath(pathname) && PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/')) &&
        !memoryLimiters.api.hit(`api:${access.clientIp}`, API_RATE_LIMIT.limit, API_RATE_LIMIT.windowMs)) {
      return withCsp(NextResponse.json({ error: '请求过于频繁，请稍后再试' }, { status: 429, headers: { 'Cache-Control': 'no-store' } }));
    }
  }

  if (PUBLIC_PATHS.some((p) => pathname === p || pathname.startsWith(p + '/'))) {
    const res = forward();
    if (pathname.startsWith('/api/')) {
      res.headers.set('Cache-Control', 'no-store');
    } else if (pathname === '/login') {
      res.headers.set('Cache-Control', 'private, no-store, max-age=0');
    } else if (pathname.startsWith('/fonts/')) {
      // v2.1.21：内置打印字体（开源 OFL 字体，无敏感信息），浏览器长期缓存，首次打印后不再下载
      res.headers.set('Cache-Control', 'public, max-age=2592000');
    }
    return res;
  }

  const token = request.cookies.get('erp_session')?.value || (mobileTrusted ? request.headers.get('authorization')?.match(/^Bearer (.+)$/)?.[1] : undefined);
  if (!token) {
    if (pathname.startsWith('/api/')) {
      if (!memoryLimiters.api.hit(`api:${access.clientIp}`, API_RATE_LIMIT.limit, API_RATE_LIMIT.windowMs)) return withCsp(NextResponse.json({ error: '请求过于频繁，请稍后再试' }, { status: 429, headers: { 'Cache-Control': 'no-store' } }));
      return withCsp(NextResponse.json({ error: '未登录，请先进行身份验证' }, { status: 401, headers: { 'Cache-Control': 'no-store' } }));
    }
    const loginUrl = new URL('/login', request.url);
    const res = withCsp(NextResponse.redirect(loginUrl));
    res.headers.set('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
    return res;
  }

  try {
    // v2.1.24：生产环境拒绝短密钥与示例占位值，不回退到公开开发密钥
    const configured = process.env.JWT_SECRET;
    if (!isConfiguredJwtSecret(configured) && process.env.NODE_ENV === 'production') throw new Error('JWT_SECRET invalid');
    const secret = isConfiguredJwtSecret(configured) ? configured.trim() : DEVELOPMENT_JWT_SECRET;
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret), { algorithms: ['HS256'] });
    if (pathname.startsWith('/api/')) {
      const key = getApiRateLimitKey(payload, access.clientIp);
      if (!memoryLimiters.api.hit(key, API_RATE_LIMIT.limit, API_RATE_LIMIT.windowMs)) return withCsp(NextResponse.json({ error: '请求过于频繁，请稍后再试' }, { status: 429, headers: { 'Cache-Control': 'no-store' } }));
    }
    const isSuperAdminApiRoute =
      pathname.startsWith('/api/superadmin/') ||
      pathname === '/api/tenants' ||
      pathname.startsWith('/api/tenants/') ||
      ['/api/auth/me', '/api/auth/logout', '/api/version'].includes(pathname);
    // v2.2.09：403 也要禁缓存。只给本分支少写 Cache-Control 时，中间代理/浏览器可能把这条拒绝响应存下来，
    // 后续同一路径的合法请求直接被缓存命中（或反过来说：缓存住的 403 让人怎么重试都进不去）。
    if (payload.isSuperAdmin === true && pathname.startsWith('/api/') && !isSuperAdminApiRoute) return withCsp(NextResponse.json({ error: '平台超级管理员不得访问普通账套业务 API' }, { status: 403, headers: { 'Cache-Control': 'no-store' } }));
    const res = forward();
    res.headers.set('Cache-Control', pathname.startsWith('/api/') ? 'no-store' : 'private, no-store, max-age=0, must-revalidate');
    return res;
  } catch {
    if (pathname.startsWith('/api/')) {
      if (!memoryLimiters.api.hit(`api:${access.clientIp}`, API_RATE_LIMIT.limit, API_RATE_LIMIT.windowMs)) return withCsp(NextResponse.json({ error: '请求过于频繁，请稍后再试' }, { status: 429, headers: { 'Cache-Control': 'no-store' } }));
      return withCsp(NextResponse.json({ error: '登录会话已失效，请重新登录' }, { status: 401, headers: { 'Cache-Control': 'no-store' } }));
    }
    const loginUrl = new URL('/login', request.url);
    const res = withCsp(NextResponse.redirect(loginUrl));
    res.headers.set('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
    return res;
  }
}

export const config = {
  matcher: ['/((?!_next/static|_next/image|favicon.ico).*)'],
};
