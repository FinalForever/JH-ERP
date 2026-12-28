import nodemailer from 'nodemailer';
import { lookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { isPublicUnicastIp } from './access-guard';

export type NotificationMailConfig = {
  notificationSmtpHost: string | null;
  notificationSmtpPort: number;
  notificationSmtpSecure: boolean;
  notificationSmtpUsername: string | null;
  notificationSmtpPassword: string | null;
  notificationEmailFrom: string | null;
  notificationEmailTo: string | null;
};

type SmtpTransportOptions = {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { rejectUnauthorized: boolean; servername?: string };
  auth?: { user: string; pass: string };
};

type SmtpMessage = { from: { name: string; address: string }; to: string[]; subject: string; text: string };
type SmtpTransportLike = { sendMail(message: SmtpMessage): Promise<unknown>; close(): void };
type SmtpTransportFactory = (options: SmtpTransportOptions) => SmtpTransportLike;

const SMTP_TIMEOUT_MS = 8000;
const SMTP_MAX_ADDRESS_ATTEMPTS = 4;
const SMTP_TOTAL_RETRY_BUDGET_MS = 20_000;
export const SMTP_ALLOWED_PORTS = [25, 2525, 465, 587] as const;
export type SmtpResolvedAddress = { address: string; family: number };
export type SmtpDnsResolver = (hostname: string) => Promise<SmtpResolvedAddress[]>;

export function isPublicSmtpAddress(address: string): boolean {
  return isPublicUnicastIp(address);
}

/**
 * v2.1.93：SMTP 主机名的方括号只允许成对出现（IPv6 字面量写法 `[2001:4860:4860::8888]`）。
 * 旧写法 `replace(/^\[|\]$/g, '')` 会单独剥掉开头或结尾的括号：`[1.2.3.4`、`1.2.3.4]` 这种
 * 半截括号也能过校验，而设下去的主机名又原样交给 nodemailer——校验的和连接的不是同一个字符串。
 * 现在先判配对、再剥离，统一返回去括号后的主机地址供连接与 DNS 解析使用。
 */
export function normalizeSmtpHost(host: string): string {
  const value = String(host ?? '').trim();
  const hasOpen = value.startsWith('[');
  const hasClose = value.endsWith(']');
  if (hasOpen !== hasClose) throw new SmtpConfigError('SMTP 主机地址的方括号必须成对出现');
  const stripped = hasOpen ? value.slice(1, -1) : value;
  if (!stripped || stripped.includes('[') || stripped.includes(']')) throw new SmtpConfigError('SMTP 主机地址格式无效');
  // v2.1.99：方括号在 SMTP 主机名里只用于 IPv6 字面量（RFC 5321 地址字面量）——`[1.2.3.4]`、`[mail.example.com]`
  // 剥括号之后与裸 IPv4 / 域名无法区分，校验和连接用的就不是同一个语义了。
  if (hasOpen && isIP(stripped) !== 6) throw new SmtpConfigError('SMTP 主机地址的方括号仅用于 IPv6 字面量');
  return stripped;
}

export async function resolvePublicSmtpAddresses(host: string, resolver: SmtpDnsResolver = (name) => lookup(name, { all: true, verbatim: true })): Promise<SmtpResolvedAddress[]> {
  const normalized = normalizeSmtpHost(host).toLowerCase().replace(/\.$/, '');
  // v2.1.93：先识别 IP 字面量，再做域名保留后缀检查——IPv6 字面量不含「.」，旧顺序会把它当非法主机名拒掉。
  const literalFamily = isIP(normalized);
  if (literalFamily) {
    if (!isPublicSmtpAddress(normalized)) throw new SmtpConfigError('SMTP 主机地址不是公网地址，已阻止连接');
    return [{ address: normalized, family: literalFamily }];
  }
  if (!normalized || !normalized.includes('.') || normalized === 'localhost' || normalized.endsWith('.localhost') || normalized.endsWith('.local')
    || normalized.endsWith('.internal') || normalized.endsWith('.test') || normalized.endsWith('.invalid')
    || normalized.endsWith('.lan') || normalized.endsWith('.corp') || normalized.endsWith('.intranet')
    || normalized.endsWith('.private') || normalized.endsWith('.home.arpa')) {
    throw new SmtpConfigError('SMTP 主机名不允许指向本机、内网或保留域名');
  }
  let addresses: SmtpResolvedAddress[];
  try { addresses = await resolver(normalized); }
  catch { throw new SmtpConfigError('SMTP 主机名 DNS 解析失败，无法验证安全目标'); }
  if (!addresses.length || addresses.some((entry) => !isPublicSmtpAddress(entry.address) || isIP(entry.address) !== entry.family)) {
    throw new SmtpConfigError('SMTP DNS 解析到非公网地址或没有可用地址，已阻止连接');
  }
  return addresses;
}

const SMTP_CONNECT_REFUSAL_CODES = new Set(['ECONNREFUSED', 'EHOSTUNREACH', 'ENETUNREACH', 'EADDRNOTAVAIL']);

/**
 * 限制多 IP 故障转移的最大尝试次数，并在同时存在 IPv4/IPv6 时按首条地址族优先交错排列，
 * 避免纯 IPv4 宿主机面对多条 AAAA 记录时连续撞超时黑洞拖挂请求。
 */
export function selectSmtpCandidateAddresses(
  addresses: SmtpResolvedAddress[],
  maxAttempts: number = SMTP_MAX_ADDRESS_ATTEMPTS,
): SmtpResolvedAddress[] {
  if (addresses.length <= 1 || maxAttempts <= 0) return addresses.slice(0, Math.max(0, maxAttempts));
  const firstFamily = addresses[0].family;
  const primary = addresses.filter((entry) => entry.family === firstFamily);
  const secondary = addresses.filter((entry) => entry.family !== firstFamily);
  if (secondary.length === 0) return primary.slice(0, maxAttempts);
  const interleaved: SmtpResolvedAddress[] = [];
  let p = 0;
  let s = 0;
  while (interleaved.length < maxAttempts && (p < primary.length || s < secondary.length)) {
    if (p < primary.length) interleaved.push(primary[p++]);
    if (interleaved.length < maxAttempts && s < secondary.length) interleaved.push(secondary[s++]);
  }
  return interleaved;
}

/**
 * nodemailer 11 会自己解析主机名并忽略顶层 lookup 选项（由其 shared/resolveHostname 完成），
 * 所以防 DNS 重绑定的做法是把 createTransport 的 host 直接设为上面已校验过的公网 IP，
 * 域名只保留在 tls.servername 里供 SNI 与证书域名校验使用。
 *
 * 同一域名解析出多个公网地址时按解析顺序逐个尝试。只有确定在建立连接阶段就失败、
 * 尚未进入邮件投递（MAIL FROM/RCPT/DATA）的错误才换下一个地址，避免把可能已经发出的
 * 邮件重复发送一遍；服务器已经给出响应（responseCode/response）或会话已经推进（非 CONN）
 * 的错误一律不重试。
 */
function isRetryableSmtpConnectFailure(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const candidate = error as {
    code?: unknown;
    command?: unknown;
    response?: unknown;
    responseCode?: unknown;
    timeoutType?: unknown;
    originalCode?: unknown;
  };
  if (candidate.responseCode || candidate.response) return false;
  if (candidate.command !== 'CONN') return false;
  if (candidate.code === 'ETLS' || candidate.code === 'EDNS') return true;
  if (candidate.code === 'ETIMEDOUT') {
    return candidate.timeoutType === 'CONNECT_TIMEOUT' || candidate.timeoutType === 'GREETING_TIMEOUT' || candidate.timeoutType === 'UPGRADE_TIMEOUT';
  }
  return typeof candidate.originalCode === 'string' && SMTP_CONNECT_REFUSAL_CODES.has(candidate.originalCode);
}

const createSmtpTransport: SmtpTransportFactory = (options) =>
  nodemailer.createTransport(options) as unknown as SmtpTransportLike;

const SENDER_DISPLAY_NAME = '嘉恒进销存';
const MAIL_ADDRESS = /^[^\s@,;<>"]+@[^\s@,;<>"]+$/;

/**
 * v2.1.35：发件人选填。QQ/163/Gmail 等服务商要求发件人与登录账号一致，
 * 所以留空时使用 SMTP 用户名（仅当用户名本身是邮箱地址）。
 */
export function resolveSmtpSender(config: Pick<NotificationMailConfig, 'notificationEmailFrom' | 'notificationSmtpUsername'>): string | null {
  const from = config.notificationEmailFrom?.trim();
  if (from) return from;
  const username = config.notificationSmtpUsername?.trim();
  return username && username.length <= 254 && MAIL_ADDRESS.test(username) ? username : null;
}

/** 常见端口与加密方式必须匹配：465 为隐式 SSL/TLS，25/2525/587 为 STARTTLS。 */
export function smtpTlsModeMismatch(port: number, secure: boolean): string | null {
  if (!SMTP_ALLOWED_PORTS.includes(port as typeof SMTP_ALLOWED_PORTS[number])) return 'SMTP 端口仅允许 25、2525、465 或 587';
  if (port === 465 && !secure) return '端口 465 的加密方式需选择「SSL/TLS」';
  if ((port === 587 || port === 2525 || port === 25) && secure) return `端口 ${port} 的加密方式需选择「STARTTLS」，或把端口改为 465`;
  return null;
}

export class SmtpConfigError extends Error {
  readonly code = 'EJH_SMTP_CONFIG';
  constructor(message: string) { super(message); this.name = 'SmtpConfigError'; }
}

function assertSmtpReady(config: NotificationMailConfig): { host: string; sender: string; to: string } {
  const sender = resolveSmtpSender(config);
  if (!config.notificationSmtpHost || !sender || !config.notificationEmailTo) {
    throw new SmtpConfigError('SMTP 配置不完整（主机、发件人或收件人缺失）');
  }
  if (Boolean(config.notificationSmtpUsername) !== Boolean(config.notificationSmtpPassword)) {
    throw new SmtpConfigError('SMTP 用户名与密码必须同时配置');
  }
  const mismatch = smtpTlsModeMismatch(config.notificationSmtpPort, config.notificationSmtpSecure);
  if (mismatch) throw new SmtpConfigError(mismatch);
  // v2.1.93：交给 nodemailer 的必须是去掉方括号的主机地址（与 DNS 校验、钉住的目标同一个字符串）
  return { host: normalizeSmtpHost(config.notificationSmtpHost), sender, to: config.notificationEmailTo };
}

/**
 * Sends plain-text notifications only; non-implicit-TLS SMTP must negotiate STARTTLS.
 *
 * `resolver` 只用于测试/离线环境注入可控 DNS：生产默认仍是真实 lookup，SSRF 防护（只允许公网地址、
 * 解析结果整体校验后再钉住连接目标）完全不变，单元测试也不应该依赖外网 DNS 才能跑。
 */
export async function sendSmtpNotification(
  config: NotificationMailConfig,
  subject: string,
  text: string,
  transportFactory: SmtpTransportFactory = createSmtpTransport,
  resolver?: SmtpDnsResolver,
): Promise<void> {
  const ready = assertSmtpReady(config);
  const pinnedAddresses = await resolvePublicSmtpAddresses(ready.host, resolver);
  const recipients = ready.to.split(/[;,\n]+/).map((value) => value.trim()).filter(Boolean);
  if (recipients.length === 0) throw new Error('SMTP 收件人配置不完整');

  // 非 IP 字面量才需要 SNI 与证书域名校验；同时剥离 FQDN 尾部点号（RFC 6066）并统一小写。
  const canonicalHost = ready.host.toLowerCase().replace(/\.$/, '');
  const servername = isIP(canonicalHost) ? undefined : canonicalHost;
  const candidateAddresses = selectSmtpCandidateAddresses(pinnedAddresses, SMTP_MAX_ADDRESS_ATTEMPTS);
  const startedAt = Date.now();
  const baseOptions = {
    port: config.notificationSmtpPort,
    secure: config.notificationSmtpSecure,
    // Port 587/25 uses STARTTLS; fail closed rather than transmit credentials/content in clear text.
    requireTLS: !config.notificationSmtpSecure,
    ...(config.notificationSmtpUsername && config.notificationSmtpPassword
      ? { auth: { user: config.notificationSmtpUsername, pass: config.notificationSmtpPassword } }
      : {}),
  };
  let lastError: unknown;
  for (let index = 0; index < candidateAddresses.length; index += 1) {
    const address = candidateAddresses[index];
    const remainingBudgetMs = SMTP_TOTAL_RETRY_BUDGET_MS - (Date.now() - startedAt);
    const attemptTimeout = index === 0
      ? SMTP_TIMEOUT_MS
      : Math.max(1000, Math.min(SMTP_TIMEOUT_MS, remainingBudgetMs));
    const transport = transportFactory({
      ...baseOptions,
      connectionTimeout: attemptTimeout,
      greetingTimeout: attemptTimeout,
      // 仅限制建连与问候阶段受剩余重试预算约束；建连成功后的 AUTH/DATA 仍保留完整 socketTimeout。
      socketTimeout: SMTP_TIMEOUT_MS,
      // 连接目标只用已经校验过的公网 IP，nodemailer 不会再触发第二次 DNS 解析。
      host: address.address,
      tls: servername ? { rejectUnauthorized: true, servername } : { rejectUnauthorized: true },
    });
    try {
      await transport.sendMail({
        from: { name: SENDER_DISPLAY_NAME, address: ready.sender },
        to: recipients,
        subject: subject.slice(0, 200),
        text: text.slice(0, 8000),
      });
      return;
    } catch (error) {
      lastError = error;
      const budgetExhausted = Date.now() - startedAt >= SMTP_TOTAL_RETRY_BUDGET_MS;
      if (index === candidateAddresses.length - 1 || !isRetryableSmtpConnectFailure(error) || budgetExhausted) throw error;
    } finally {
      transport.close();
    }
  }
  throw lastError instanceof Error ? lastError : new Error('SMTP 发送失败');
}
