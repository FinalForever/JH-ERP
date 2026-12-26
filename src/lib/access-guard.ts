/**
 * v1.37 访问来源守卫（Edge / Node 通用，不依赖 node:* 模块）。
 *
 * 规则：
 *  1. 经 frpc https2http（或其他在本机终止 TLS 的反代）转发、且携带正确 X-JH-Proxy-Secret 的请求视为 HTTPS，放行；
 *  2. 其余请求都是明文 http，只有 TCP 来源 IP 命中 HTTP_ALLOWED_CIDRS 白名单才放行；
 *  3. 白名单外的明文 http 一律拒绝（不止登录，整个站点），提示改用 HTTPS。
 *
 * 来源 IP 取自 scripts/peer-stamp.cjs 在 Node HTTP 层写入的 x-jh-peer（取 socket.remoteAddress，并先删除客户端自带的同名头）；
 * 仅在共享密钥认证的代理模式下，采纳代理链 X-Forwarded-For 最右侧地址；不采纳 X-Real-IP 或未认证代理头。
 */

export const PEER_HEADER = 'x-jh-peer';
export const PROXY_SECRET_HEADER = 'x-jh-proxy-secret';
/** 中间件写给后续路由的内部头（中间件会先覆盖客户端同名头） */
export const INTERNAL_HTTPS_HEADER = 'x-jh-https';
export const INTERNAL_CLIENT_IP_HEADER = 'x-jh-client-ip';

/** 默认白名单：用户指定的 LAN/组网网段；刻意不含回环、Docker 私网和公网共享地址段。 */
export const DEFAULT_HTTP_ALLOWED_CIDRS = '192.168.0.0/16,10.0.0.0/8,172.21.0.1/32,fd00::/8';

type Cidr = { v: 4; net: number; mask: number } | { v: 6; net: bigint; mask: bigint };

export function normalizeIp(raw: string | null | undefined): string {
  let ip = String(raw || '').trim();
  if (!ip) return '';
  if (ip.startsWith('[') && ip.includes(']')) ip = ip.slice(1, ip.indexOf(']'));
  const zone = ip.indexOf('%');
  if (zone >= 0) ip = ip.slice(0, zone);
  const lower = ip.toLowerCase();
  if (lower.startsWith('::ffff:') && /^\d+\.\d+\.\d+\.\d+$/.test(lower.slice(7))) return lower.slice(7);
  return lower;
}

function parseV4(ip: string): number | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(ip);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  if (parts.some((p) => p > 255)) return null;
  return ((parts[0] << 24) >>> 0) + (parts[1] << 16) + (parts[2] << 8) + parts[3];
}

function parseV6(ip: string): bigint | null {
  if (!/^[0-9a-f:.]+$/i.test(ip) || !ip.includes(':')) return null;
  let head = ip;
  let tailV4: number | null = null;
  const lastColon = ip.lastIndexOf(':');
  if (ip.slice(lastColon + 1).includes('.')) {
    tailV4 = parseV4(ip.slice(lastColon + 1));
    if (tailV4 === null) return null;
    head = ip.slice(0, lastColon + 1) + '0:0';
  }
  const dbl = head.split('::');
  if (dbl.length > 2) return null;
  const left = dbl[0] ? dbl[0].split(':') : [];
  const right = dbl.length === 2 && dbl[1] ? dbl[1].split(':') : [];
  const missing = 8 - left.length - right.length;
  if (dbl.length === 1 && missing !== 0) return null;
  if (missing < 0) return null;
  const groups = [...left, ...Array(dbl.length === 2 ? missing : 0).fill('0'), ...right];
  if (groups.length !== 8) return null;
  let value = BigInt(0);
  for (const g of groups) {
    if (!/^[0-9a-f]{1,4}$/i.test(g)) return null;
    value = (value << BigInt(16)) + BigInt(parseInt(g, 16));
  }
  if (tailV4 !== null) value = (value & ~BigInt(0xffffffff)) + BigInt(tailV4);
  return value;
}

export function parseCidrList(raw: string | undefined | null): Cidr[] {
  const text = raw === undefined || raw === null ? DEFAULT_HTTP_ALLOWED_CIDRS : String(raw);
  const result: Cidr[] = [];
  for (const piece of text.split(/[\s,;]+/)) {
    const item = piece.trim();
    if (!item) continue;
    // v2.1.96：前缀位数的「分段数」与「纯十进制格式」都必须先判，再交给 Number。
    // 旧写法直接 `item.split('/')` 后 `Number(bitsRaw)`：
    //   · `10.0.0.0/` 的 bitsRaw 是空串，`Number('') === 0` → 单机地址被静默放大成 /0（整个网络）；
    //   · `1e1`（=10）、`0x0`（=0）这类非十进制写法也能过 `Number.isInteger`，
    //     于是表单里一次手误就把「只放行这一台」变成「放行所有明文 HTTP 来源」。
    const parts = item.split('/');
    if (parts.length > 2) continue;
    const [addr, bitsRaw] = parts;
    if (bitsRaw !== undefined && !/^\d{1,3}$/.test(bitsRaw)) continue;
    const ip = normalizeIp(addr);
    const v4 = parseV4(ip);
    if (v4 !== null) {
      const bits = bitsRaw === undefined ? 32 : Number(bitsRaw);
      if (!Number.isInteger(bits) || bits < 0 || bits > 32) continue;
      const mask = bits === 0 ? 0 : (0xffffffff << (32 - bits)) >>> 0;
      result.push({ v: 4, net: (v4 & mask) >>> 0, mask });
      continue;
    }
    const v6 = parseV6(ip);
    if (v6 !== null) {
      const bits = bitsRaw === undefined ? 128 : Number(bitsRaw);
      if (!Number.isInteger(bits) || bits < 0 || bits > 128) continue;
      const all = (BigInt(1) << BigInt(128)) - BigInt(1);
      const mask = bits === 0 ? BigInt(0) : (all << BigInt(128 - bits)) & all;
      result.push({ v: 6, net: v6 & mask, mask });
    }
  }
  return result;
}

/** 校验逗号/空白分隔的 IPv4/IPv6 CIDR；空字符串表示不放行任何明文 HTTP 来源。 */
export function isValidCidrList(raw: string): boolean {
  if (raw.length > 2048) return false;
  const items = raw.split(/[\s,;]+/).filter(Boolean);
  if (items.length > 64) return false;
  for (const item of items) {
    if (item.split('/').length > 2) return false;
    // v2.1.96：`10.0.0.0/`、`10.0.0.0/0x0`、`10.0.0.0/1e1` 现在解析不出 CIDR（见 parseCidrList），
    // 因此这里恒为 false——保存时就被拒，不会等到运行期才变成 /0。
    if (parseCidrList(item).length !== 1) return false;
  }
  return true;
}

export function ipInCidrs(rawIp: string, cidrs: Cidr[]): boolean {
  const ip = normalizeIp(rawIp);
  const v4 = parseV4(ip);
  const v6 = v4 === null ? parseV6(ip) : null;
  for (const c of cidrs) {
    if (c.v === 4 && v4 !== null && ((v4 & c.mask) >>> 0) === c.net) return true;
    if (c.v === 6 && v6 !== null && (v6 & c.mask) === c.net) return true;
  }
  return false;
}

// ================================================================ 公网地址判定（v2.1.93）
// 通知 Webhook 与 SMTP 的 SSRF 防护共用同一套 128-bit 二进制 CIDR 判定：
// - 旧代码的 IPv6 `/^[23]/` 是文本前缀匹配，`2::1` / `3::1` 这类压缩写法落在 0000::/8 却被放行；
// - IPv4 补齐了文档保留段 192.0.2.0/24（TEST-NET-1）与 192.88.99.0/24（6to4 中继任播）；
// - 所有判定都走 parseV4/parseV6 + 掩码比较，不再依赖字符串前缀。
const NON_PUBLIC_V4_CIDRS = parseCidrList(
  '0.0.0.0/8,10.0.0.0/8,100.64.0.0/10,127.0.0.0/8,169.254.0.0/16,172.16.0.0/12,'
  + '192.0.0.0/24,192.0.2.0/24,192.88.99.0/24,192.168.0.0/16,198.18.0.0/15,'
  + '198.51.100.0/24,203.0.113.0/24,224.0.0.0/4,240.0.0.0/4',
);
const GLOBAL_UNICAST_V6_CIDRS = parseCidrList('2000::/3');
const NON_PUBLIC_V6_CIDRS = parseCidrList('2001::/23,2001:db8::/32,2002::/16,3fff::/20');

/** 是否为可公网路由的单播地址（IPv4/IPv6 字面量；IPv4 映射地址按 IPv4 判定）。 */
export function isPublicUnicastIp(raw: string): boolean {
  const ip = normalizeIp(raw);
  if (!ip) return false;
  if (parseV4(ip) !== null) return !ipInCidrs(ip, NON_PUBLIC_V4_CIDRS);
  if (parseV6(ip) === null) return false;
  return ipInCidrs(ip, GLOBAL_UNICAST_V6_CIDRS) && !ipInCidrs(ip, NON_PUBLIC_V6_CIDRS);
}

/** 常数时间比较，避免按字节提前返回泄露密钥长度/前缀 */
export function safeEqual(a: string, b: string): boolean {
  const len = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < len; i += 1) diff |= (a.charCodeAt(i) || 0) ^ (b.charCodeAt(i) || 0);
  return diff === 0;
}

export interface AccessDecision {
  allowed: boolean;
  https: boolean;
  peer: string;
  clientIp: string;
  reason: 'proxy-https' | 'allowed-cidr' | 'guard-off' | 'dev-no-peer' | 'not-whitelisted' | 'no-peer';
}

export interface AccessEnv {
  NODE_ENV?: string;
  HTTP_ALLOWED_CIDRS?: string;
  HTTP_ACCESS_GUARD?: string;
}

let cidrCacheKey: string | null | undefined;
let cidrCache: Cidr[] = [];
function cachedCidrs(raw: string | undefined): Cidr[] {
  const key = raw ?? null;
  if (key !== cidrCacheKey) {
    cidrCacheKey = key;
    cidrCache = parseCidrList(raw);
  }
  return cidrCache;
}

function lastForwardedIp(h: Headers): string {
  const xff = normalizeIp(h.get('x-forwarded-for')?.split(',').at(-1));
  if (xff && (parseV4(xff) !== null || parseV6(xff) !== null)) return xff;
  return '';
}

export function evaluateAccess(h: Headers, env: AccessEnv, proxySecretAuthenticated = false): AccessDecision {
  const peer = normalizeIp(h.get(PEER_HEADER));
  if (proxySecretAuthenticated) {
    return { allowed: true, https: true, peer, clientIp: lastForwardedIp(h) || 'untrusted-peer', reason: 'proxy-https' };
  }

  const clientIp = peer || 'untrusted-peer';

  if ((env.HTTP_ACCESS_GUARD || '').toLowerCase() === 'off') {
    return { allowed: true, https: false, peer, clientIp, reason: 'guard-off' };
  }
  if (!peer) {
    // 只有 next dev 等未经 peer-stamp 启动的场景才会缺 x-jh-peer；生产环境缺失视为配置错误，拒绝
    if (env.NODE_ENV !== 'production') return { allowed: true, https: false, peer, clientIp, reason: 'dev-no-peer' };
    return { allowed: false, https: false, peer, clientIp, reason: 'no-peer' };
  }
  if (ipInCidrs(peer, cachedCidrs(env.HTTP_ALLOWED_CIDRS))) {
    return { allowed: true, https: false, peer, clientIp, reason: 'allowed-cidr' };
  }
  return { allowed: false, https: false, peer, clientIp, reason: 'not-whitelisted' };
}

/**
 * v2.1.25（MEDIUM-2）：请求带有反向代理转发头（X-Forwarded-For / Forwarded / X-Real-IP），却没有通过
 * 平台设置中的代理共享密钥认证时，说明应用很可能部署在代理之后但没有正确配置共享密钥——此时限流、登录锁定只能按
 * 代理的 TCP 地址计数，所有经该代理的用户共用一个桶。返回给运维看的告警文本；无需告警时返回 null。
 * 转发头本身仍然一律不被采信。
 */
export function sharedProxyBucketWarning(h: Headers, decision: AccessDecision, proxySecretConfigured: boolean): string | null {
  if (decision.reason === 'proxy-https') return null;
  const forwarded = h.get('x-forwarded-for') || h.get('forwarded') || h.get('x-real-ip');
  if (!forwarded) return null;
  const cause = proxySecretConfigured
    ? '请求未携带正确的 X-JH-Proxy-Secret'
    : '平台设置中未配置有效的代理共享密钥';
  return `[ERP][WARN] 收到来自 ${decision.peer || '(未知)'} 的反向代理转发头，但${cause}：转发头不会被采信，经该代理的所有用户将共用同一个限流 / 登录锁定计数桶。请在超管「平台运行与备份设置」中配置共享密钥，并让代理附带 X-JH-Proxy-Secret 头。`;
}

/** COOKIE_SECURE：true/false 强制；auto（默认）跟随本次请求是否为 HTTPS */
export function resolveCookieSecure(httpsFlag: string | null | undefined, cookieSecureEnv: string | undefined): boolean {
  const mode = (cookieSecureEnv || 'auto').trim().toLowerCase();
  if (mode === 'true') return true;
  if (mode === 'false') return false;
  return httpsFlag === '1';
}
