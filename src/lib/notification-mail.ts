import nodemailer from 'nodemailer';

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
  auth?: { user: string; pass: string };
};

type SmtpMessage = { from: { name: string; address: string }; to: string[]; subject: string; text: string };
type SmtpTransportLike = { sendMail(message: SmtpMessage): Promise<unknown>; close(): void };
type SmtpTransportFactory = (options: SmtpTransportOptions) => SmtpTransportLike;

const SMTP_TIMEOUT_MS = 8000;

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

/** 常见端口与加密方式必须匹配：465 为隐式 SSL/TLS，587/25 为 STARTTLS。其他端口按用户选择。 */
export function smtpTlsModeMismatch(port: number, secure: boolean): string | null {
  if (port === 465 && !secure) return '端口 465 的加密方式需选择「SSL/TLS」';
  if ((port === 587 || port === 25) && secure) return `端口 ${port} 的加密方式需选择「STARTTLS」，或把端口改为 465`;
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
  return { host: config.notificationSmtpHost, sender, to: config.notificationEmailTo };
}

/** Sends plain-text notifications only; non-implicit-TLS SMTP must negotiate STARTTLS. */
export async function sendSmtpNotification(
  config: NotificationMailConfig,
  subject: string,
  text: string,
  transportFactory: SmtpTransportFactory = createSmtpTransport,
): Promise<void> {
  const ready = assertSmtpReady(config);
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
