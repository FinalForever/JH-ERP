/**
 * 嘉恒进销存 移动 App（iOS / Android，Capacitor 9）客户端识别。
 *
 * 服务端/Windows 与 iOS/Android App 版本独立管理；App 发送：
 * - iOS：Origin `capacitor://localhost`，`X-JH-Client: jh-mobile-ios/<版本>`，UA 含 `JHERPMobile/<版本> (iOS)`
 * - Android：Origin `https://localhost`（Capacitor Android 默认），`X-JH-Client: jh-mobile-android/<版本>`，
 *   UA 含 `JHERPMobile/<版本> (Android)`
 *
 * v2.1.16 起服务端不再要求 App 版本与服务端完全一致，而是「最低兼容版本」：
 * App 版本 >= MOBILE_APP_MIN_VERSION 即接受（同一请求中 X-JH-Client 与 UA 标记的版本必须相同）。
 * 只升级服务端时无需重新发布 App；新增 API 必须对旧 App 保持可选。
 * 低于最低版本的 App 仍可通过 CORS 预检，但实际 API 请求返回 426 与中文升级提示（见 src/proxy.ts）。
 * MOBILE_APP_VERSION 是当前移动 App 版本，必须与移动工程及请求标记一致，但不要求与服务端/Windows 版本同号。
 * 服务端升级只要保持向后兼容，即无需重新发布 App；移动端构建时，其内嵌 Web UI 可来自更新的服务端代码。
 *
 * 发版规则（v2.1.30 起明确）：移动 App 只在 mobile/ 或其内置界面有需要随 App 发布的改动时才升级版本；
 * 服务端发版不再顺带升级 App。只有当服务端改动会让旧 App 无法正常使用时，才提高 MOBILE_APP_MIN_VERSION，
 * 且必须同时发布不低于该版本的新 App。
 *
 * Origin / X-JH-Client / UA 只是跨域接入与「手机/平板」类别识别信号，不是不可伪造的设备证明；
 * 所有业务请求仍须通过账号会话令牌与服务端权限校验。
 */
export const MOBILE_APP_VERSION = '2.2.73';
/**
 * 服务端接受的最低 App 版本（兼容模式）。v2.1.16–v2.1.28 为 2.1.15；v2.1.30 起为 2.1.28；
 * v2.1.38 起提高到 2.1.38，确保旧 App 在达到设备上限时不会缺少管理员恢复流程。低于此版本收到 HTTP 426。
 * 以后服务端升级时若 App 无新功能/无不兼容改动，App 与本值都保持不变。
 */
export const MOBILE_APP_MIN_VERSION = '2.1.38';

export const MOBILE_IOS_ORIGIN = 'capacitor://localhost';
export const MOBILE_ANDROID_ORIGIN = 'https://localhost';
/** 兼容旧引用：iOS App 的 Origin */
export const MOBILE_APP_ORIGIN = MOBILE_IOS_ORIGIN;

/** 当前发布版本 App 发送的标识（示例 / 测试用；服务端按最低版本接受，见 trustedMobileClient） */
export const MOBILE_IOS_CLIENT_ID = `jh-mobile-ios/${MOBILE_APP_VERSION}`;
export const MOBILE_IOS_USER_AGENT_MARKER = `JHERPMobile/${MOBILE_APP_VERSION} (iOS)`;
export const MOBILE_ANDROID_CLIENT_ID = `jh-mobile-android/${MOBILE_APP_VERSION}`;
export const MOBILE_ANDROID_USER_AGENT_MARKER = `JHERPMobile/${MOBILE_APP_VERSION} (Android)`;

export interface MobileClientIdentity {
  platform: 'ios' | 'android';
  origin: string;
  clientId: string;
  userAgentMarker: string;
  /** App 版本（如 2.1.15） */
  version?: string;
}

interface MobilePlatform {
  platform: 'ios' | 'android';
  origin: string;
  clientPrefix: string;
  uaLabel: 'iOS' | 'Android';
}

const MOBILE_PLATFORMS: readonly MobilePlatform[] = [
  { platform: 'ios', origin: MOBILE_IOS_ORIGIN, clientPrefix: 'jh-mobile-ios/', uaLabel: 'iOS' },
  { platform: 'android', origin: MOBILE_ANDROID_ORIGIN, clientPrefix: 'jh-mobile-android/', uaLabel: 'Android' },
];

/** 当前发布版本的 App 身份（兼容旧引用） */
export const MOBILE_CLIENTS: readonly MobileClientIdentity[] = [
  { platform: 'ios', origin: MOBILE_IOS_ORIGIN, clientId: MOBILE_IOS_CLIENT_ID, userAgentMarker: MOBILE_IOS_USER_AGENT_MARKER, version: MOBILE_APP_VERSION },
  { platform: 'android', origin: MOBILE_ANDROID_ORIGIN, clientId: MOBILE_ANDROID_CLIENT_ID, userAgentMarker: MOBILE_ANDROID_USER_AGENT_MARKER, version: MOBILE_APP_VERSION },
];

const VERSION_RE = /^(\d{1,4})\.(\d{1,4})\.(\d{1,4})$/;

/** 解析 x.y.z 版本号；格式不对返回 null */
export function parseAppVersion(value: string | null | undefined): [number, number, number] | null {
  const m = VERSION_RE.exec(String(value || ''));
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : null;
}

/** 比较两个 x.y.z 版本号：a<b 返回负数，相等 0，a>b 正数；任一无法解析时返回 NaN */
export function compareAppVersions(a: string, b: string): number {
  const pa = parseAppVersion(a);
  const pb = parseAppVersion(b);
  if (!pa || !pb) return Number.NaN;
  for (let i = 0; i < 3; i++) {
    if (pa[i] !== pb[i]) return pa[i] - pb[i];
  }
  return 0;
}

/** App 版本是否满足服务端最低兼容版本 */
export function isSupportedMobileAppVersion(version: string | null | undefined, minVersion: string = MOBILE_APP_MIN_VERSION): boolean {
  const cmp = compareAppVersions(String(version || ''), minVersion);
  return Number.isFinite(cmp) && cmp >= 0;
}

function uaVersionFor(userAgent: string, label: 'iOS' | 'Android'): string[] {
  const re = new RegExp(`JHERPMobile/(\\d{1,4}\\.\\d{1,4}\\.\\d{1,4}) \\(${label}\\)`, 'g');
  return [...userAgent.matchAll(re)].map((m) => m[1]);
}

function identityFor(p: MobilePlatform, version: string): MobileClientIdentity {
  return { platform: p.platform, origin: p.origin, clientId: `${p.clientPrefix}${version}`, userAgentMarker: `JHERPMobile/${version} (${p.uaLabel})`, version };
}

interface HeaderReader {
  get(name: string): string | null;
}

/**
 * 解析请求声明的 App 身份（不判断版本是否足够新）：Origin、X-JH-Client 与 UA 标记必须属于同一平台，
 * 且 X-JH-Client 与 UA 中的版本号相同、格式为 x.y.z。
 */
export function declaredMobileClient(headers: HeaderReader): MobileClientIdentity | null {
  const origin = headers.get('origin');
  const clientId = headers.get('x-jh-client') || '';
  const userAgent = headers.get('user-agent') || '';
  for (const p of MOBILE_PLATFORMS) {
    if (origin !== p.origin || !clientId.startsWith(p.clientPrefix)) continue;
    const version = clientId.slice(p.clientPrefix.length);
    if (!parseAppVersion(version)) return null;
    if (!uaVersionFor(userAgent, p.uaLabel).includes(version)) return null;
    return identityFor(p, version);
  }
  return null;
}

/** 实际 API 请求：Origin、X-JH-Client 与 UA 标记属于同一个 App 客户端，且版本 >= MOBILE_APP_MIN_VERSION。 */
export function trustedMobileClient(headers: HeaderReader): MobileClientIdentity | null {
  const client = declaredMobileClient(headers);
  return client && isSupportedMobileAppVersion(client.version) ? client : null;
}

/** 身份格式正确但版本低于 MOBILE_APP_MIN_VERSION 的 App（proxy 返回 426 与升级提示） */
export function outdatedMobileClient(headers: HeaderReader): MobileClientIdentity | null {
  const client = declaredMobileClient(headers);
  return client && !isSupportedMobileAppVersion(client.version) ? client : null;
}

/** 过旧 App 的中文升级提示 */
export function mobileAppUpgradeMessage(version: string | null | undefined): string {
  return `嘉恒进销存 App 版本过旧（当前 ${version || '未知'}），服务器要求 ${MOBILE_APP_MIN_VERSION} 或更高版本。请升级 App 后再使用。`;
}

export function isTrustedMobileRequest(headers: HeaderReader): boolean {
  return trustedMobileClient(headers) !== null;
}

/** 是否为受支持的 App X-JH-Client 值（iOS 或 Android，版本 >= MOBILE_APP_MIN_VERSION） */
export function isMobileClientId(value: string | null | undefined): boolean {
  const v = String(value || '');
  const p = MOBILE_PLATFORMS.find((candidate) => v.startsWith(candidate.clientPrefix));
  return Boolean(p) && isSupportedMobileAppVersion(v.slice(p!.clientPrefix.length));
}

export const MOBILE_CORS_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const MOBILE_CORS_HEADERS = [
  'authorization',
  'content-type',
  // v2.1.90：采购退货等 POST 会带 Idempotency-Key，App 的 CORS 预检必须放行这个头，
  // 否则 Capacitor 端（origin 为 capacitor:// / https://localhost）提交时直接被预检拦掉。
  'idempotency-key',
  'x-jh-client',
  'x-jh-elevated-token',
  'x-jh-system-init-token',
] as const;


/**
 * CORS preflight does not carry the future request's X-JH-Client value.
 * It is therefore validated by the immutable Capacitor origin, native UA marker of the same
 * platform, requested method, and a request-header allowlist; the actual API request must
 * still pass isTrustedMobileRequest before it receives mobile authentication.
 */
export function trustedMobilePreflightClient(headers: HeaderReader): MobileClientIdentity | null {
  const origin = headers.get('origin');
  const userAgent = headers.get('user-agent') || '';
  // 预检按平台 Origin + 同平台 UA 标记（任意 x.y.z 版本）放行：过旧 App 也要能收到实际请求返回的 426 升级提示
  const platform = MOBILE_PLATFORMS.find((candidate) => origin === candidate.origin && uaVersionFor(userAgent, candidate.uaLabel).length > 0);
  if (!platform) return null;
  const client = identityFor(platform, uaVersionFor(userAgent, platform.uaLabel)[0]);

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
