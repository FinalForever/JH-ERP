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

type SmtpMessage = { from: string; to: string[]; subject: string; text: string };
type SmtpTransportLike = { sendMail(message: SmtpMessage): Promise<unknown>; close(): void };
type SmtpTransportFactory = (options: SmtpTransportOptions) => SmtpTransportLike;

const SMTP_TIMEOUT_MS = 8000;

const createSmtpTransport: SmtpTransportFactory = (options) =>
  nodemailer.createTransport(options) as unknown as SmtpTransportLike;

function assertSmtpReady(config: NotificationMailConfig): asserts config is NotificationMailConfig & {
  notificationSmtpHost: string;
  notificationEmailFrom: string;
  notificationEmailTo: string;
} {
  if (!config.notificationSmtpHost || !config.notificationEmailFrom || !config.notificationEmailTo) {
    throw new Error('SMTP 配置不完整');
  }
  if (Boolean(config.notificationSmtpUsername) !== Boolean(config.notificationSmtpPassword)) {
    throw new Error('SMTP 认证配置不完整');
  }
}

/** Sends plain-text notifications only; non-implicit-TLS SMTP must negotiate STARTTLS. */
export async function sendSmtpNotification(
  config: NotificationMailConfig,
  subject: string,
  text: string,
  transportFactory: SmtpTransportFactory = createSmtpTransport,
): Promise<void> {
  assertSmtpReady(config);
  const recipients = config.notificationEmailTo.split(/[;,\n]+/).map((value) => value.trim()).filter(Boolean);
  if (recipients.length === 0) throw new Error('SMTP 收件人配置不完整');

  const transport = transportFactory({
    host: config.notificationSmtpHost,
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
      from: config.notificationEmailFrom,
      to: recipients,
      subject: subject.slice(0, 200),
      text: text.slice(0, 8000),
    });
  } finally {
    transport.close();
  }
}
