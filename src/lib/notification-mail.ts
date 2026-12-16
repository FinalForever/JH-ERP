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
  tls: { rejectUnauthorized: boolean };
  lookup: (hostname: string, options: { all?: boolean; family?: number }, callback: (...args: unknown[]) => void) => void;
  auth?: { user: string; pass: string };
};

type SmtpMessage = { from: { name: string; address: string }; to: string[]; subject: string; text: string };
type SmtpTransportLike = { sendMail(message: SmtpMessage): Promise<unknown>; close(): void };
type SmtpTransportFactory = (options: SmtpTransportOptions) => SmtpTransportLike;

const SMTP_TIMEOUT_MS = 8000;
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

export function createSmtpPinnedLookup(addresses: SmtpResolvedAddress[]): NonNullable<SmtpTransportOptions['lookup']> {
  return (_hostname, options, callback) => {
    const selected = options.family ? addresses.filter((entry) => entry.family === options.family) : addresses;
    if (!selected.length) return callback(Object.assign(new Error('No pinned SMTP address'), { code: 'EAI_AGAIN' }));
    if (options.all) return callback(null, selected);
    callback(null, selected[0].address, selected[0].family);
  };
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

  const transport = transportFactory({
    host: ready.host,
    port: config.notificationSmtpPort,
    secure: config.notificationSmtpSecure,
    // Port 587/25 uses STARTTLS; fail closed rather than transmit credentials/content in clear text.
    requireTLS: !config.notificationSmtpSecure,
    connectionTimeout: SMTP_TIMEOUT_MS,
    greetingTimeout: SMTP_TIMEOUT_MS,
    socketTimeout: SMTP_TIMEOUT_MS,
    tls: { rejectUnauthorized: true },
    lookup: createSmtpPinnedLookup(pinnedAddresses),
    ...(config.notificationSmtpUsername && config.notificationSmtpPassword
      ? { auth: { user: config.notificationSmtpUsername, pass: config.notificationSmtpPassword } }
      : {}),
  });
  try {
    await transport.sendMail({
      from: { name: SENDER_DISPLAY_NAME, address: ready.sender },
      to: recipients,
      subject: subject.slice(0, 200),
      text: text.slice(0, 8000),
    });
  } finally {
    transport.close();
  }
}
