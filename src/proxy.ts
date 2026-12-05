import { NextRequest, NextResponse } from 'next/server';
import { jwtVerify } from 'jose';
import { evaluateAccess, INTERNAL_CLIENT_IP_HEADER, INTERNAL_HTTPS_HEADER } from '@/lib/access-guard';
import { buildContentSecurityPolicy, createCspNonce } from '@/lib/csp-policy';
import { verifyBackupAlertSignature } from '@/lib/backup-alert-signature';
import { isMutationOriginAllowed } from '@/lib/csrf';
import { MOBILE_APP_MIN_VERSION, MOBILE_CORS_HEADERS, MOBILE_CORS_METHODS, mobileAppUpgradeMessage, outdatedMobileClient, trustedMobileClient, trustedMobilePreflightClient } from '@/lib/mobile-client';

const PUBLIC_PATHS = ['/login', '/api/auth/login', '/api/tenants/register', '/api/superadmin/setup', '/api/internal/backup-alert', '/api/health', '/manifest.json', '/sw.js', '/icon.svg', '/fonts'];
const MUTATING_METHODS = new Set(['POST', 'PUT', 'PATCH', 'DELETE']);
const MOBILE_MARKER = 'x-jh-trusted-mobile';

// 轻量级内存滑动窗口限流（零数据库开销，防暴力扫描与撞库洪峰）
const rateBuckets = new Map<string, { count: number; resetAt: number }>();

function checkRateLimit(key: string, limit: number, windowMs: number): boolean {
  const now = Date.now();
  if (rateBuckets.size > 5000) {
    for (const [k, v] of rateBuckets.entries()) {
      if (v.resetAt <= now) rateBuckets.delete(k);
    }
  }
  const entry = rateBuckets.get(key);
  if (!entry || entry.resetAt <= now) {
    rateBuckets.set(key, { count: 1, resetAt: now + windowMs });
    return true;
  }
  if (entry.count >= limit) return false;
  entry.count += 1;
  return true;
}

function sessionBucket(request: NextRequest): string | null {
  // 已登录请求按会话分桶（令牌签名段末 24 位足以区分会话，且不在内存中保存完整令牌）
  const token = request.cookies.get('erp_session')?.value;
  return token ? token.slice(-24) : null;
}
const accessLogAt = new Map<string, number>();
function logRejected(peer: string, reason: string) {
  const key = `${peer}|${reason}`;
  const now = Date.now();
  if ((accessLogAt.get(key) || 0) > now - 60_000) return;
  if (accessLogAt.size > 1000) accessLogAt.clear();
  accessLogAt.set(key, now);
  console.warn(`[ERP][ACCESS] 拒绝明文 http 访问：来源 ${peer || '(未知)'}，原因 ${reason}。如为内网/组网设备，请把其网段加入 HTTP_ALLOWED_CIDRS；公网请走 HTTPS。`);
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

  // v1.37：来源守卫。经 frpc 终止 TLS 并带共享密钥的请求视为 HTTPS；其余明文 http 仅放行 HTTP_ALLOWED_CIDRS 白名单网段
  const access = evaluateAccess(request.headers, process.env);
  let validBackupAlertSignature = false;
  if (pathname === '/api/internal/backup-alert' && request.method === 'POST') {
    const declaredLength = Number(request.headers.get('content-length'));
    if (Number.isInteger(declaredLength) && declaredLength > 0 && declaredLength <= 4096) {
      const body = await request.clone().text();
      validBackupAlertSignature = await verifyBackupAlertSignature({
        secret: process.env.BACKUP_ALERT_SECRET || '',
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
    const host = (request.headers.get('x-forwarded-host') || request.headers.get('host') || '').toLowerCase();
    const hasSessionCookie = Boolean(request.cookies.get('erp_session') || request.cookies.get('erp_elevated'));
    if (!mobileTrusted && !isMutationOriginAllowed({ origin, host, hasSessionCookie })) {
      return withCsp(NextResponse.json({ error: '非法跨站请求已被拦截 (CSRF)：缺少或不匹配的请求来源' }, { status: 403, headers: { 'Cache-Control': 'no-store' } }));
    }
  }

  // 2. 高危认证/注册接口速率限制（单 IP 每分钟最多 20 次），普通 API 每分钟最多 300 次
  if (pathname.startsWith('/api/')) {
    const ip = access.clientIp;
    const isAuthEndpoint = pathname === '/api/auth/login' || pathname === '/api/tenants/register' || pathname === '/api/superadmin/setup';
    const bucket = sessionBucket(request);
    const allowed = isAuthEndpoint
      ? checkRateLimit(`auth:${ip}`, 20, 60_000)
      : checkRateLimit(bucket ? `api:s:${bucket}` : `api:${ip}`, 600, 60_000);
    if (!allowed) {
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
      return withCsp(NextResponse.json({ error: '未登录，请先进行身份验证' }, { status: 401, headers: { 'Cache-Control': 'no-store' } }));
    }
    const loginUrl = new URL('/login', request.url);
    const res = withCsp(NextResponse.redirect(loginUrl));
    res.headers.set('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
    return res;
  }

  try {
    // v1.37：生产环境缺少 JWT_SECRET 时不再回退到公开的开发密钥（否则中间件会放行伪造令牌）
    const configured = process.env.JWT_SECRET;
    if ((!configured || configured.length < 16) && process.env.NODE_ENV === 'production') throw new Error('JWT_SECRET missing');
    const secret = configured && configured.length >= 16 ? configured : 'dev-only-insecure-secret-change-me';
    const { payload } = await jwtVerify(token, new TextEncoder().encode(secret));
    const isSuperAdminApiRoute =
      pathname.startsWith('/api/superadmin/') ||
      pathname === '/api/tenants' ||
      pathname.startsWith('/api/tenants/') ||
      ['/api/auth/me', '/api/auth/logout'].includes(pathname);
    if (payload.isSuperAdmin === true && pathname.startsWith('/api/') && !isSuperAdminApiRoute) return withCsp(NextResponse.json({ error: '平台超级管理员不得访问普通账套业务 API' }, { status: 403 }));
    const res = forward();
    res.headers.set('Cache-Control', pathname.startsWith('/api/') ? 'no-store' : 'private, no-store, max-age=0, must-revalidate');
    return res;
  } catch {
    if (pathname.startsWith('/api/')) {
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
