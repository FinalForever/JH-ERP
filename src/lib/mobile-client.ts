/**
 * 嘉恒进销存 移动 App（iOS / Android，Capacitor 9）客户端识别。
 *
 * 所有客户端（服务端、Windows、iOS、Android）统一使用同一版本号（v2.1.15 起）；App 发送：
 * - iOS：Origin `capacitor://localhost`，`X-JH-Client: jh-mobile-ios/<版本>`，UA 含 `JHERPMobile/<版本> (iOS)`
 * - Android：Origin `https://localhost`（Capacitor Android 默认），`X-JH-Client: jh-mobile-android/<版本>`，
 *   UA 含 `JHERPMobile/<版本> (Android)`
 * 升级版本时必须同步修改 MOBILE_APP_VERSION 并重新部署服务端，否则 CORS 预检被拒、App 显示「Load failed」。
 *
 * Origin / X-JH-Client / UA 只是跨域接入与「手机/平板」类别识别信号，不是不可伪造的设备证明；
 * 所有业务请求仍须通过账号会话令牌与服务端权限校验。
 */
export const MOBILE_APP_VERSION = '2.1.15';

export const MOBILE_IOS_ORIGIN = 'capacitor://localhost';
export const MOBILE_ANDROID_ORIGIN = 'https://localhost';
/** 兼容旧引用：iOS App 的 Origin */
export const MOBILE_APP_ORIGIN = MOBILE_IOS_ORIGIN;

export const MOBILE_IOS_CLIENT_ID = `jh-mobile-ios/${MOBILE_APP_VERSION}`;
export const MOBILE_IOS_USER_AGENT_MARKER = `JHERPMobile/${MOBILE_APP_VERSION} (iOS)`;
export const MOBILE_ANDROID_CLIENT_ID = `jh-mobile-android/${MOBILE_APP_VERSION}`;
export const MOBILE_ANDROID_USER_AGENT_MARKER = `JHERPMobile/${MOBILE_APP_VERSION} (Android)`;

export interface MobileClientIdentity {
  platform: 'ios' | 'android';
  origin: string;
  clientId: string;
  userAgentMarker: string;
}

export const MOBILE_CLIENTS: readonly MobileClientIdentity[] = [
  { platform: 'ios', origin: MOBILE_IOS_ORIGIN, clientId: MOBILE_IOS_CLIENT_ID, userAgentMarker: MOBILE_IOS_USER_AGENT_MARKER },
  { platform: 'android', origin: MOBILE_ANDROID_ORIGIN, clientId: MOBILE_ANDROID_CLIENT_ID, userAgentMarker: MOBILE_ANDROID_USER_AGENT_MARKER },
];

export const MOBILE_CORS_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const MOBILE_CORS_HEADERS = [
  'authorization',
  'content-type',
  'x-jh-client',
  'x-jh-elevated-token',
  'x-jh-system-init-token',
] as const;

interface HeaderReader {
  get(name: string): string | null;
}

/** 实际 API 请求：Origin、X-JH-Client 与 UA 标记必须属于同一个已知 App 客户端。 */
export function trustedMobileClient(headers: HeaderReader): MobileClientIdentity | null {
  const origin = headers.get('origin');
  const clientId = headers.get('x-jh-client');
  const userAgent = headers.get('user-agent') || '';
  return MOBILE_CLIENTS.find((client) => origin === client.origin
    && clientId === client.clientId
    && userAgent.includes(client.userAgentMarker)) || null;
}

export function isTrustedMobileRequest(headers: HeaderReader): boolean {
  return trustedMobileClient(headers) !== null;
}

/** 是否为已知 App 的 X-JH-Client 值（iOS 或 Android，当前版本） */
export function isMobileClientId(value: string | null | undefined): boolean {
  return Boolean(value) && MOBILE_CLIENTS.some((client) => client.clientId === value);
}

/**
 * CORS preflight does not carry the future request's X-JH-Client value.
 * It is therefore validated by the immutable Capacitor origin, native UA marker of the same
 * platform, requested method, and a request-header allowlist; the actual API request must
 * still pass isTrustedMobileRequest before it receives mobile authentication.
 */
export function trustedMobilePreflightClient(headers: HeaderReader): MobileClientIdentity | null {
  const origin = headers.get('origin');
  const userAgent = headers.get('user-agent') || '';
  const client = MOBILE_CLIENTS.find((candidate) => origin === candidate.origin && userAgent.includes(candidate.userAgentMarker));
  if (!client) return null;

  const method = (headers.get('access-control-request-method') || '').toUpperCase();
  if (!MOBILE_CORS_METHODS.includes(method as (typeof MOBILE_CORS_METHODS)[number])) return null;

  const requestedHeaders = (headers.get('access-control-request-headers') || '')
    .toLowerCase()
    .split(',')
    .map((header) => header.trim())
    .filter(Boolean);
  if (!requestedHeaders.includes('x-jh-client')) return null;
  if (!requestedHeaders.every((header) => MOBILE_CORS_HEADERS.includes(header as (typeof MOBILE_CORS_HEADERS)[number]))) return null;
  return client;
}

export function isTrustedMobilePreflight(headers: HeaderReader): boolean {
  return trustedMobilePreflightClient(headers) !== null;
}
