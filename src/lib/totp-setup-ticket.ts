import { cookies, headers } from 'next/headers';
import { INTERNAL_HTTPS_HEADER, resolveCookieSecure } from './access-guard';
import { decryptField, encryptField } from './crypto-field';

/**
 * v2.2.78 L-4：2FA 绑定（enable）的服务端短时票据。
 *
 * 旧实现把 GET 下发的 TOTP secret 直接放在响应里、POST enable 又原样采信客户端回传的 secret，
 * 只要知道当前登录密码（或会话被盗且知道密码）就能把任意自造 secret 绑定为账号 2FA。
 *
 * 现在 GET 生成 secret 时同时把它与身份（租户侧 userId + tenantSchema，超管侧 platformAdmin id）、
 * 用途和 10 分钟过期时间一起，用 `enc:v1:` AES-256-GCM 加密后写入 HttpOnly、SameSite=Strict、
 * 仅限该接口路径的短时 Cookie（无需改数据库 schema，重启后密钥不变仍有效）。
 * POST enable 只认这张票据里的 secret：缺票据 / 篡改 / 过期 / 跨用户 / 跨用途一律 400，
 * 校验通过并成功开启后立即清除 Cookie。
 */
export const TOTP_SETUP_TICKET_TTL_MS = 10 * 60 * 1000;
const TOTP_SETUP_TICKET_TTL_SECONDS = Math.floor(TOTP_SETUP_TICKET_TTL_MS / 1000);

export type TotpSetupTicketKind = 'tenant' | 'superadmin';

export interface TotpSetupTicketPayload {
  kind: TotpSetupTicketKind;
  userId: string;
  scopeKey: string;
  secret: string;
}

interface StoredTotpSetupTicket extends TotpSetupTicketPayload {
  v: 1;
  exp: number;
}

export function totpSetupTicketCookieName(kind: TotpSetupTicketKind): string {
  return kind === 'tenant' ? 'erp_2fa_setup_ticket' : 'erp_sa_2fa_setup_ticket';
}

/** Cookie 只在对应接口路径上发送，避免被其它接口携带。 */
export function totpSetupTicketCookiePath(kind: TotpSetupTicketKind): string {
  return kind === 'tenant' ? '/api/auth/2fa' : '/api/superadmin/security';
}

/** 把票据明文加密为可写入 Cookie 的字符串（AES-256-GCM enc:v1:）。 */
export function encodeTotpSetupTicket(payload: TotpSetupTicketPayload, now = Date.now()): string {
  const stored: StoredTotpSetupTicket = { v: 1, ...payload, exp: now + TOTP_SETUP_TICKET_TTL_MS };
  const sealed = encryptField(JSON.stringify(stored));
  if (typeof sealed !== 'string' || !sealed) throw new Error('2FA 绑定票据加密失败');
  return sealed;
}

/**
 * 解密并校验票据：解密失败/篡改、过期，或用途/用户/账套不匹配时返回 null。
 * 纯函数（不依赖请求上下文），供单元测试与 Cookie 读取共用。
 */
export function decodeTotpSetupTicket(
  raw: string | null | undefined,
  expected: { kind: TotpSetupTicketKind; userId: string; scopeKey: string },
  now = Date.now(),
): TotpSetupTicketPayload | null {
  if (!raw || raw.length > 4096) return null;
  let parsed: unknown;
  try {
    const plain = decryptField(raw);
    if (typeof plain !== 'string' || !plain) return null;
    parsed = JSON.parse(plain);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const ticket = parsed as Record<string, unknown>;
  if (ticket.v !== 1 || ticket.kind !== expected.kind) return null;
  if (ticket.userId !== expected.userId || ticket.scopeKey !== expected.scopeKey) return null;
  if (typeof ticket.secret !== 'string' || ticket.secret.length < 16 || ticket.secret.length > 128) return null;
  if (typeof ticket.exp !== 'number' || !Number.isFinite(ticket.exp) || ticket.exp <= now) return null;
  return { kind: expected.kind, userId: expected.userId, scopeKey: expected.scopeKey, secret: ticket.secret };
}

async function ticketCookieSecure(): Promise<boolean> {
  let httpsFlag: string | null = null;
  try {
    httpsFlag = (await headers()).get(INTERNAL_HTTPS_HEADER);
  } catch {
    httpsFlag = null;
  }
  return resolveCookieSecure(httpsFlag, process.env.COOKIE_SECURE);
}

/** 下发 2FA 绑定票据 Cookie（GET 生成二维码时调用）。 */
export async function setTotpSetupTicketCookie(payload: TotpSetupTicketPayload, now = Date.now()): Promise<void> {
  const sealed = encodeTotpSetupTicket(payload, now);
  const cookieStore = await cookies();
  cookieStore.set(totpSetupTicketCookieName(payload.kind), sealed, {
    httpOnly: true,
    secure: await ticketCookieSecure(),
    sameSite: 'strict',
    path: totpSetupTicketCookiePath(payload.kind),
    maxAge: TOTP_SETUP_TICKET_TTL_SECONDS,
  });
}

/** 读取并校验当前请求携带的 2FA 绑定票据；缺失/篡改/过期/身份不符均返回 null。 */
export async function readTotpSetupTicketCookie(
  kind: TotpSetupTicketKind,
  userId: string,
  scopeKey: string,
  now = Date.now(),
): Promise<TotpSetupTicketPayload | null> {
  let raw: string | undefined;
  try {
    const cookieStore = await cookies();
    raw = cookieStore.get(totpSetupTicketCookieName(kind))?.value;
  } catch {
    return null;
  }
  return decodeTotpSetupTicket(raw, { kind, userId, scopeKey }, now);
}

/** 清除 2FA 绑定票据（开启成功后立即调用；失败不打断主流程，票据本身也会短时过期）。 */
export async function clearTotpSetupTicketCookie(kind: TotpSetupTicketKind): Promise<void> {
  try {
    const cookieStore = await cookies();
    cookieStore.set(totpSetupTicketCookieName(kind), '', {
      httpOnly: true,
      secure: await ticketCookieSecure(),
      sameSite: 'strict',
      path: totpSetupTicketCookiePath(kind),
      maxAge: 0,
    });
  } catch {
    // ignore
  }
}
