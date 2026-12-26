import { isDecryptionErrorValue } from './crypto-field';
import { lookup } from 'node:dns/promises';
import https from 'node:https';
import { isIP } from 'node:net';
import { isPublicUnicastIp } from '@/lib/access-guard';
import { getPrismaForSchema, publicPrisma } from '@/lib/prisma';
import { resolvePublicSmtpAddresses, resolveSmtpSender, sendSmtpNotification, smtpTlsModeMismatch, type SmtpDnsResolver } from '@/lib/notification-mail';

export const NOTIFICATION_EVENT_DEFAULTS = {
  login_success: { enabled: true, severity: 'medium', template: '登录成功\n账号：{{username}}（{{name}}）\nIP：{{ip}}\n地点：{{location}}\n时间：{{time}}\n登录方式：{{loginMethod}}\n设备：{{device}}' },
  login_failed: { enabled: true, severity: 'high', template: '多次登录失败（已触发锁定）\n账套/主账号：{{account}}\n用户名：{{username}}\n失败次数：{{failedCount}}\n原因：{{reason}}\nIP：{{ip}}\n地点：{{location}}\n时间：{{time}}\n登录方式：{{loginMethod}}\n设备：{{device}}' },
  backup_failed: { enabled: true, severity: 'critical', template: '整库备份失败\n时间：{{time}}\n详情：{{detail}}' },
  backup_sync_failed: { enabled: true, severity: 'high', template: '异地备份同步失败\n时间：{{time}}\n详情：{{detail}}' },
  disk_low: { enabled: true, severity: 'high', template: '备份磁盘空间不足\n备份目录：{{mountPoint}}\n可用空间：{{availableKb}} KiB\n已用：{{usedPercent}}%（预警线 {{thresholdPercent}}%）\n时间：{{time}}\n详情：{{detail}}' },
  sales_created: { enabled: false, severity: 'low', template: '销售单已创建：{{docNo}}，金额 {{amount}}，操作人 {{operator}}，时间 {{time}}' },
  sales_updated: { enabled: false, severity: 'medium', template: '销售单已修改：{{docNo}}，操作人 {{operator}}，时间 {{time}}' },
  sales_voided: { enabled: true, severity: 'high', template: '销售单已作废：{{docNo}}，操作人 {{operator}}，时间 {{time}}' },
  purchase_created: { enabled: false, severity: 'low', template: '进货单已创建：{{docNo}}，金额 {{amount}}，操作人 {{operator}}，时间 {{time}}' },
  purchase_updated: { enabled: false, severity: 'medium', template: '进货单已修改：{{docNo}}，操作人 {{operator}}，时间 {{time}}' },
  purchase_voided: { enabled: true, severity: 'high', template: '进货单已作废：{{docNo}}，操作人 {{operator}}，时间 {{time}}' },
  purchase_return_created: { enabled: true, severity: 'high', template: '供应商采购退货已创建：{{docNo}}，金额 {{amount}}，抵扣欠款 {{debtOffset}}，退款 {{refund}}，操作人 {{operator}}，时间 {{time}}' },
  purchase_return_voided: { enabled: true, severity: 'critical', template: '供应商采购退货已作废：{{docNo}}，金额 {{amount}}，操作人 {{operator}}，时间 {{time}}' },
  stocktake_completed: { enabled: true, severity: 'medium', template: '库存盘点已完成：{{docNo}}，操作人 {{operator}}，时间 {{time}}' },
  user_changed: { enabled: true, severity: 'high', template: '用户或角色配置已变更：{{detail}}，操作人 {{operator}}，时间 {{time}}' },
  settings_changed: { enabled: false, severity: 'medium', template: '系统设置已变更：{{detail}}，操作人 {{operator}}，时间 {{time}}' },
} as const;

export type NotificationEventKey = keyof typeof NOTIFICATION_EVENT_DEFAULTS;
export const PLATFORM_NOTIFICATION_EVENT_KEYS = [
  'login_success', 'login_failed', 'backup_failed', 'backup_sync_failed', 'disk_low',
] as const satisfies readonly NotificationEventKey[];
export const TENANT_NOTIFICATION_EVENT_KEYS = [
  'login_success', 'login_failed', 'sales_created', 'sales_updated', 'sales_voided',
  'purchase_created', 'purchase_updated', 'purchase_voided', 'purchase_return_created',
  'purchase_return_voided', 'stocktake_completed', 'user_changed', 'settings_changed',
] as const satisfies readonly NotificationEventKey[];
export type NotificationScope = 'platform' | 'tenant';
export type PlatformNotificationEventKey = typeof PLATFORM_NOTIFICATION_EVENT_KEYS[number];
export type TenantNotificationEventKey = typeof TENANT_NOTIFICATION_EVENT_KEYS[number];
export type NotificationSeverity = 'low' | 'medium' | 'high' | 'critical';
type EventOption = { enabled: boolean; severity: NotificationSeverity; template: string };
type NotificationEvents = Record<NotificationEventKey, EventOption>;

export type StoredNotificationConfig = {
  notificationTelegramEnabled: boolean;
  notificationTelegramToken: string | null;
  notificationTelegramChatId: string | null;
  notificationWebhookEnabled: boolean;
  notificationWebhookUrl: string | null;
  notificationEmailEnabled: boolean;
  notificationSmtpHost: string | null;
  notificationSmtpPort: number;
  notificationSmtpSecure: boolean;
  notificationSmtpUsername: string | null;
  notificationSmtpPassword: string | null;
  notificationEmailFrom: string | null;
  notificationEmailTo: string | null;
  notificationEvents: unknown;
};

export type NotificationChannel = 'telegram' | 'webhook' | 'email';
export type NotificationTestChannel = NotificationChannel;

export function parseNotificationTestChannel(body: unknown): NotificationTestChannel | null {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return null;
  const channel = (body as Record<string, unknown>).channel;
  return channel === 'telegram' || channel === 'webhook' || channel === 'email' ? channel : null;
}

function hasUsableSecret(value?: string | null): value is string {
  return Boolean(value && !isDecryptionErrorValue(value));
}

export function isEmailNotificationConfigured(config: StoredNotificationConfig): boolean {
  if (
    isDecryptionErrorValue(config.notificationSmtpHost)
    || isDecryptionErrorValue(config.notificationSmtpUsername)
    || isDecryptionErrorValue(config.notificationSmtpPassword)
    || isDecryptionErrorValue(config.notificationEmailFrom)
    || isDecryptionErrorValue(config.notificationEmailTo)
  ) return false;
  return Boolean(config.notificationSmtpHost && resolveSmtpSender(config) && config.notificationEmailTo)
    && validateMailPort(config.notificationSmtpPort)
    && !smtpTlsModeMismatch(config.notificationSmtpPort, config.notificationSmtpSecure)
    && (Boolean(config.notificationSmtpUsername) === hasUsableSecret(config.notificationSmtpPassword));
}

/** Merge only the submitted SMTP form fields into the scoped stored config; never persist this result. */
export function parseEmailTestConfig(current: StoredNotificationConfig, body: unknown):
  | { ok: true; config: StoredNotificationConfig }
  | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: '邮件测试配置格式无效' };
  const input = body as Record<string, unknown>;
  const patch = parseNotificationConfigPatch({
    ...current,
    notificationTelegramEnabled: false,
    notificationWebhookEnabled: false,
  }, {
    emailEnabled: false,
    ...(input.smtpHost !== undefined ? { smtpHost: input.smtpHost } : {}),
    ...(input.smtpPort !== undefined ? { smtpPort: input.smtpPort } : {}),
    ...(input.smtpSecure !== undefined ? { smtpSecure: input.smtpSecure } : {}),
    ...(input.smtpUsername !== undefined ? { smtpUsername: input.smtpUsername } : {}),
    ...(input.smtpPassword !== undefined ? { smtpPassword: input.smtpPassword } : {}),
    ...(input.clearSmtpPassword === true ? { clearSmtpPassword: true } : {}),
    ...(input.emailFrom !== undefined ? { emailFrom: input.emailFrom } : {}),
    ...(input.emailTo !== undefined ? { emailTo: input.emailTo } : {}),
  });
  if (!patch.ok) return patch;
  const config = { ...current, ...patch.data };
  if (!config.notificationSmtpHost) return { ok: false, error: '请填写 SMTP 主机名' };
  if (!validateMailPort(config.notificationSmtpPort)) return { ok: false, error: 'SMTP 端口仅允许 25、2525、465 或 587' };
  const tlsMismatch = smtpTlsModeMismatch(config.notificationSmtpPort, config.notificationSmtpSecure);
  if (tlsMismatch) return { ok: false, error: tlsMismatch };
  if (!resolveSmtpSender(config)) return { ok: false, error: '用户名不是邮箱地址时，请填写发件人' };
  if (!config.notificationEmailTo) return { ok: false, error: '请填写邮件收件地址' };
  if (Boolean(config.notificationSmtpUsername) !== hasUsableSecret(config.notificationSmtpPassword)) {
    return { ok: false, error: 'SMTP 用户名与密码必须同时配置；无认证服务器请将两者留空' };
  }
  return { ok: true, config };
}

export function getEnabledNotificationChannels(config: StoredNotificationConfig, onlyChannel?: NotificationChannel): NotificationChannel[] {
  const candidates: NotificationChannel[] = onlyChannel ? [onlyChannel] : ['telegram', 'webhook', 'email'];
  return candidates.filter((channel) => channel === 'telegram'
    ? config.notificationTelegramEnabled && hasUsableSecret(config.notificationTelegramToken) && hasUsableSecret(config.notificationTelegramChatId)
    : channel === 'webhook'
      ? config.notificationWebhookEnabled && hasUsableSecret(config.notificationWebhookUrl)
      : config.notificationEmailEnabled && isEmailNotificationConfigured(config));
}

export function defaultNotificationEvents(): NotificationEvents {
  return Object.fromEntries(Object.entries(NOTIFICATION_EVENT_DEFAULTS).map(([key, value]) => [key, { ...value }])) as NotificationEvents;
}

export function normalizeNotificationEvents(raw: unknown): NotificationEvents {
  const defaults = defaultNotificationEvents();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return defaults;
  const source = raw as Record<string, unknown>;
  for (const key of Object.keys(defaults) as NotificationEventKey[]) {
    const value = source[key];
    if (!value || typeof value !== 'object' || Array.isArray(value)) continue;
    const row = value as Record<string, unknown>;
    defaults[key] = {
      enabled: typeof row.enabled === 'boolean' ? row.enabled : defaults[key].enabled,
      severity: isSeverity(row.severity) ? row.severity : defaults[key].severity,
      template: typeof row.template === 'string' && row.template.length <= 1000 ? row.template : defaults[key].template,
    };
  }
  return defaults;
}

export function notificationEventKeys(scope: NotificationScope): readonly NotificationEventKey[] {
  return scope === 'platform' ? PLATFORM_NOTIFICATION_EVENT_KEYS : TENANT_NOTIFICATION_EVENT_KEYS;
}

export function normalizeNotificationEventsForScope(raw: unknown, scope: NotificationScope): Partial<Record<NotificationEventKey, EventOption>> {
  const normalized = normalizeNotificationEvents(raw);
  return Object.fromEntries(notificationEventKeys(scope).map((key) => [key, normalized[key]])) as Partial<Record<NotificationEventKey, EventOption>>;
}

function isSeverity(value: unknown): value is NotificationSeverity {
  return value === 'low' || value === 'medium' || value === 'high' || value === 'critical';
}

export function serializeNotificationConfig(config: StoredNotificationConfig, scope: NotificationScope = 'tenant') {
  const hasTelegram = hasUsableSecret(config.notificationTelegramToken) && hasUsableSecret(config.notificationTelegramChatId);
  const hasWebhook = hasUsableSecret(config.notificationWebhookUrl);
  const hasSmtpPassword = hasUsableSecret(config.notificationSmtpPassword);
  return {
    telegramEnabled: config.notificationTelegramEnabled,
    telegramConfigured: hasTelegram,
    // Chat ID is kept private like the bot token. An empty value means "leave unchanged" on PATCH.
    telegramChatId: '',
    webhookEnabled: config.notificationWebhookEnabled,
    webhookConfigured: hasWebhook,
    webhookUrl: hasWebhook ? '（已配置）' : '',
    emailEnabled: config.notificationEmailEnabled,
    emailConfigured: isEmailNotificationConfigured(config),
    smtpHost: config.notificationSmtpHost || '',
    smtpPort: config.notificationSmtpPort || 587,
    smtpSecure: config.notificationSmtpSecure,
    smtpUsername: config.notificationSmtpUsername || '',
    smtpPasswordConfigured: hasSmtpPassword,
    smtpFrom: config.notificationEmailFrom || '',
    emailTo: config.notificationEmailTo || '',
    events: normalizeNotificationEventsForScope(config.notificationEvents, scope),
  };
}

/**
 * v2.1.93：先判方括号是否成对，再剥离，最后按 IP / 域名两条路校验。
 * 旧代码用 `replace(/^\[|\]$/g, '')` 单独剥括号，`[1.2.3.4`、`1.2.3.4]`、`[a.example.com]` 都能过，
 * 而真正连接时用的是没去括号的原串。现在非法括号一律拒，合法 IPv4/IPv6 交给 isIP。
 */
function normalizeMailHost(raw: string): string | null {
  const value = String(raw ?? '').trim();
  if (!value) return null;
  const hasOpen = value.startsWith('[');
  const hasClose = value.endsWith(']');
  if (hasOpen !== hasClose) return null;
  const host = hasOpen ? value.slice(1, -1) : value;
  if (!host || host.includes('[') || host.includes(']')) return null;
  return host;
}

function validateMailHost(raw: string): boolean {
  // v2.1.99：先判方括号与 IP。旧代码 `\/[\s\/:?#@]\/` 在 isIP 之前就把带冒号的 IPv6 字面量全拒了（合法写法
  // `[2001:4860:4860::8888]` 永远存不进去），而方括号包 IPv4 `[1.2.3.4]` 却能过。现在：
  // 带 `[...]` 必须是 IPv6 字面量；不带括号的 IP 交给 isIP；非 IP 域名才禁止冒号。
  const value = String(raw ?? '').trim();
  const bracketed = value.startsWith('[') && value.endsWith(']');
  const host = normalizeMailHost(raw);
  if (!host || host.length > 253) return false;
  const family = isIP(host);
  if (bracketed) return family === 6;
  if (family) return true;
  if (host.includes(':')) return false;
  if (/[\s/?#@]/.test(host)) return false;
  return host.split('.').every((label) => label.length > 0 && label.length <= 63 && /^[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?$/.test(label));
}

function validateEmailAddress(value: string): boolean {
  return value.length <= 254 && /^[^\s@,;]+@[^\s@,;]+$/.test(value) && !/[\r\n\0]/.test(value);
}

function validateMailPort(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && [25, 2525, 465, 587].includes(value);
}

/** Same fail-closed SMTP destination check is used before persisting and testing submitted settings. */
export async function validateSmtpDns(host: string, resolver?: SmtpDnsResolver): Promise<string | null> {
  try { await resolvePublicSmtpAddresses(host, resolver); return null; }
  catch (error) { return error instanceof Error ? error.message : 'SMTP 主机 DNS 安全校验失败'; }
}

export function parseNotificationConfigPatch(current: StoredNotificationConfig, body: unknown, scope: NotificationScope = 'tenant'):
  | { ok: true; data: Partial<StoredNotificationConfig> }
  | { ok: false; error: string } {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return { ok: false, error: '通知配置格式无效' };
  const input = body as Record<string, unknown>;
  const data: Partial<StoredNotificationConfig> = {};
  const telegramEnabled = input.telegramEnabled === undefined ? current.notificationTelegramEnabled : input.telegramEnabled;
  const webhookEnabled = input.webhookEnabled === undefined ? current.notificationWebhookEnabled : input.webhookEnabled;
  if (typeof telegramEnabled !== 'boolean' || typeof webhookEnabled !== 'boolean') return { ok: false, error: '通知渠道开关必须为布尔值' };

  let token = current.notificationTelegramToken;
  let chatId = current.notificationTelegramChatId;
  if (input.clearTelegram === true) {
    token = null;
    chatId = null;
    data.notificationTelegramToken = null;
    data.notificationTelegramChatId = null;
  } else {
    if (input.telegramBotToken !== undefined) {
      if (typeof input.telegramBotToken !== 'string' || input.telegramBotToken.length > 256) return { ok: false, error: 'Telegram Bot Token 格式无效' };
      const next = input.telegramBotToken.trim();
      if (next) {
        if (!/^\d{5,15}:[A-Za-z0-9_-]{20,}$/.test(next)) return { ok: false, error: 'Telegram Bot Token 格式不正确' };
        token = next;
        data.notificationTelegramToken = next;
      }
    }
    if (input.telegramChatId !== undefined) {
      if (typeof input.telegramChatId !== 'string' || input.telegramChatId.trim().length > 100) return { ok: false, error: 'Telegram Chat ID 格式无效' };
      const next = input.telegramChatId.trim();
      if (next) {
        chatId = next;
        data.notificationTelegramChatId = next;
      }
    }
  }
  const telegramConfigChanged = telegramEnabled !== current.notificationTelegramEnabled
    || token !== current.notificationTelegramToken
    || chatId !== current.notificationTelegramChatId;
  if (telegramEnabled && telegramConfigChanged && (!token || !chatId)) return { ok: false, error: '启用 Telegram 前请先配置 Bot Token 与 Chat ID' };
  data.notificationTelegramEnabled = telegramEnabled;

  let webhook = current.notificationWebhookUrl;
  if (input.clearWebhook === true) {
    webhook = null;
    data.notificationWebhookUrl = null;
  } else if (input.webhookUrl !== undefined) {
    if (typeof input.webhookUrl !== 'string' || input.webhookUrl.length > 2048) return { ok: false, error: 'Webhook URL 格式无效' };
    const next = input.webhookUrl.trim();
    if (next) {
      const error = validateWebhookUrl(next);
      if (error) return { ok: false, error };
      webhook = next;
      data.notificationWebhookUrl = next;
    }
  }
  const webhookConfigChanged = webhookEnabled !== current.notificationWebhookEnabled || webhook !== current.notificationWebhookUrl;
  if (webhookEnabled && webhookConfigChanged && !webhook) return { ok: false, error: '启用 Webhook 前请先配置 HTTPS URL' };
  data.notificationWebhookEnabled = webhookEnabled;

  const emailEnabled = input.emailEnabled === undefined ? current.notificationEmailEnabled : input.emailEnabled;
  if (typeof emailEnabled !== 'boolean') return { ok: false, error: '邮件通知开关必须为布尔值' };
  data.notificationEmailEnabled = emailEnabled;

  let smtpHost = current.notificationSmtpHost;
  if (input.smtpHost !== undefined) {
    if (typeof input.smtpHost !== 'string' || input.smtpHost.length > 253) return { ok: false, error: 'SMTP 主机名格式无效' };
    const next = input.smtpHost.trim();
    if (next && !validateMailHost(next)) return { ok: false, error: 'SMTP 主机名格式无效' };
    smtpHost = next || null;
    data.notificationSmtpHost = smtpHost;
  }
  const currentSmtpPort = current.notificationSmtpPort || 587;
  let smtpPort = currentSmtpPort;
  if (input.smtpPort !== undefined) {
    if (!validateMailPort(input.smtpPort)) return { ok: false, error: 'SMTP 端口仅允许 25、2525、465 或 587' };
    smtpPort = input.smtpPort;
    data.notificationSmtpPort = smtpPort;
  }
  let smtpSecure = current.notificationSmtpSecure;
  if (input.smtpSecure !== undefined) {
    if (typeof input.smtpSecure !== 'boolean') return { ok: false, error: 'SMTP SSL/TLS 设置无效' };
    smtpSecure = input.smtpSecure;
    data.notificationSmtpSecure = smtpSecure;
  }
  let smtpUsername = current.notificationSmtpUsername;
  if (input.smtpUsername !== undefined) {
    if (typeof input.smtpUsername !== 'string' || input.smtpUsername.length > 254 || /[\r\n\0]/.test(input.smtpUsername)) return { ok: false, error: 'SMTP 用户名格式无效' };
    smtpUsername = input.smtpUsername.trim() || null;
    data.notificationSmtpUsername = smtpUsername;
  }
  // v2.2.38：只要旧主机存在、新主机为空或不同，都视为“换了主机”。
  // 旧写法要求新旧主机都非空，先 PATCH 清空 smtpHost（密码仍留在库里）再 PATCH 新主机，
  // smtpHostChanged 为 false → 旧密码原样沿用到新主机，测试发信就把旧密码发给了别人。
  const smtpHostChanged =
    Boolean(current.notificationSmtpHost) &&
    (smtpHost || '').toLowerCase() !== current.notificationSmtpHost!.toLowerCase();
  let smtpPassword = current.notificationSmtpPassword;
  let providedNewSmtpPassword = false;
  // v2.2.38：清空 SMTP 主机时同步清空密码，不让旧密码在库里悬空留作下一步沿用。
  if (smtpHostChanged && !smtpHost) {
    smtpPassword = null;
    data.notificationSmtpPassword = null;
  }
  if (input.clearSmtpPassword === true) {
    smtpPassword = null;
    data.notificationSmtpPassword = null;
  } else if (input.smtpPassword !== undefined) {
    if (typeof input.smtpPassword !== 'string' || input.smtpPassword.length > 512 || /[\r\n\0]/.test(input.smtpPassword)) return { ok: false, error: 'SMTP 密码格式无效' };
    if (input.smtpPassword.length > 0) {
      smtpPassword = input.smtpPassword;
      data.notificationSmtpPassword = smtpPassword;
      providedNewSmtpPassword = true;
    }
  }
  if (smtpHostChanged && Boolean(smtpHost) && Boolean(current.notificationSmtpPassword) && input.clearSmtpPassword !== true && !providedNewSmtpPassword) {
    return { ok: false, error: '更换 SMTP 主机时请重新输入密码（为防密码泄露，不允许沿用旧服务器的密码）' };
  }
  let emailFrom = current.notificationEmailFrom;
  if (input.emailFrom !== undefined) {
    if (typeof input.emailFrom !== 'string' || input.emailFrom.length > 254) return { ok: false, error: '邮件发件地址格式无效' };
    const next = input.emailFrom.trim();
    if (next && !validateEmailAddress(next)) return { ok: false, error: '邮件发件地址格式无效' };
    emailFrom = next || null;
    data.notificationEmailFrom = emailFrom;
  }
  let emailTo = current.notificationEmailTo;
  if (input.emailTo !== undefined) {
    if (typeof input.emailTo !== 'string' || input.emailTo.length > 2048) return { ok: false, error: '邮件收件地址格式无效' };
    const recipients = input.emailTo.split(/[;,\n]+/).map((value) => value.trim()).filter(Boolean);
    if (recipients.length > 10 || recipients.some((address) => !validateEmailAddress(address))) return { ok: false, error: '邮件收件地址无效（最多 10 个，以逗号分隔）' };
    emailTo = recipients.length ? [...new Set(recipients)].join(',') : null;
    data.notificationEmailTo = emailTo;
  }
  const emailConfigChanged = emailEnabled !== current.notificationEmailEnabled
    || smtpHost !== current.notificationSmtpHost
    || smtpPort !== currentSmtpPort
    || smtpSecure !== current.notificationSmtpSecure
    || smtpUsername !== current.notificationSmtpUsername
    || smtpPassword !== current.notificationSmtpPassword
    || emailFrom !== current.notificationEmailFrom
    || emailTo !== current.notificationEmailTo;
  if (emailEnabled && emailConfigChanged) {
    if (!smtpHost || !emailTo) return { ok: false, error: '启用邮件通知前请配置 SMTP 主机和收件地址' };
    if (!resolveSmtpSender({ notificationEmailFrom: emailFrom, notificationSmtpUsername: smtpUsername })) return { ok: false, error: '用户名不是邮箱地址时，请填写发件人' };
    if (!validateMailPort(smtpPort)) return { ok: false, error: 'SMTP 端口仅允许 25、2525、465 或 587' };
    const tlsMismatch = smtpTlsModeMismatch(smtpPort, smtpSecure);
    if (tlsMismatch) return { ok: false, error: tlsMismatch };
    if (Boolean(smtpUsername) !== Boolean(smtpPassword)) return { ok: false, error: 'SMTP 用户名与密码必须同时配置；无认证服务器请将两者留空' };
  }

  if (input.events !== undefined) {
    if (!input.events || typeof input.events !== 'object' || Array.isArray(input.events)) return { ok: false, error: '通知事件配置格式无效' };
    const nextEvents = normalizeNotificationEvents({
      ...normalizeNotificationEvents(current.notificationEvents),
      ...(input.events as Record<string, unknown>),
    });
    const allowedEvents = new Set<string>(notificationEventKeys(scope));
    for (const [key, value] of Object.entries(input.events as Record<string, unknown>)) {
      if (!(key in NOTIFICATION_EVENT_DEFAULTS)) return { ok: false, error: `未知通知事件：${key}` };
      if (!allowedEvents.has(key)) return { ok: false, error: `当前通知中心不支持该事件：${key}` };
      if (!value || typeof value !== 'object' || Array.isArray(value)) return { ok: false, error: `通知事件 ${key} 格式无效` };
      const row = value as Record<string, unknown>;
      if (row.enabled !== undefined && typeof row.enabled !== 'boolean') return { ok: false, error: `通知事件 ${key} 的启用状态无效` };
      if (row.severity !== undefined && !isSeverity(row.severity)) return { ok: false, error: `通知事件 ${key} 的紧急程度无效` };
      if (row.template !== undefined && (typeof row.template !== 'string' || row.template.length > 1000)) return { ok: false, error: `通知事件 ${key} 的模板不能超过 1000 字` };
    }
    data.notificationEvents = normalizeNotificationEventsForScope(nextEvents, scope);
  }
  return { ok: true, data };
}

export function validateWebhookUrl(raw: string): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return 'Webhook URL 不是有效地址'; }
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (url.protocol !== 'https:') return 'Webhook 仅允许 HTTPS 地址';
  if (url.username || url.password || url.hash) return 'Webhook URL 不得包含账号、密码或片段';
  if (url.port && url.port !== '443') return 'Webhook 仅允许 HTTPS 默认端口 443';
  if (!host || isIP(host) || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal') || host.endsWith('.test')) {
    return 'Webhook 主机名不允许指向本机、内网或 IP 地址';
  }
  return null;
}

type WebhookResolvedAddress = { address: string; family: number };
type WebhookDnsResolver = (hostname: string) => Promise<WebhookResolvedAddress[]>;

export async function validateWebhookDns(rawUrl: string, resolver?: WebhookDnsResolver): Promise<string | null> {
  const syntaxError = validateWebhookUrl(rawUrl);
  if (syntaxError) return syntaxError;
  const url = new URL(rawUrl);
  try {
    const resolved = await (resolver || ((hostname) => lookup(hostname, { all: true, verbatim: true })))(url.hostname);
    if (!resolved.length || resolved.some((entry) => !isPublicUnicastIp(entry.address))) {
      return 'Webhook DNS 解析到非公网地址或没有可用地址，已阻止保存';
    }
    return null;
  } catch {
    return 'Webhook 域名 DNS 解析失败，无法验证安全目标';
  }
}

export function createPinnedLookup(address: string, family: number): NonNullable<https.RequestOptions['lookup']> {
  return (_hostname, options, callback) => {
    if (options.all) {
      callback(null, [{ address, family }]);
      return;
    }
    callback(null, address, family);
  };
}

function isWeComWebhook(rawUrl: string): boolean {
  try {
    const url = new URL(rawUrl);
    return url.hostname.toLowerCase() === 'qyapi.weixin.qq.com' && url.pathname === '/cgi-bin/webhook/send';
  } catch {
    return false;
  }
}

export function buildWebhookPayload(
  rawUrl: string,
  message: string,
  metadata: { event: string; label: string; severity: string; values?: Record<string, unknown> },
): Record<string, unknown> {
  if (isWeComWebhook(rawUrl)) return { msgtype: 'text', text: { content: message } };
  return {
    event: metadata.event, title: metadata.label, severity: metadata.severity, message,
    timestamp: new Date().toISOString(), data: metadata.values || {},
  };
}

export function validateWebhookResponse(rawUrl: string, statusCode: number | undefined, responseBody: string): string | null {
  if (!statusCode || statusCode < 200 || statusCode >= 300) return `Webhook 返回 HTTP ${statusCode || '未知状态'}`;
  if (!isWeComWebhook(rawUrl)) return null;
  try {
    const response = JSON.parse(responseBody) as { errcode?: unknown };
    if (response.errcode === 0) return null;
    const code = typeof response.errcode === 'number' && Number.isSafeInteger(response.errcode) ? response.errcode : '未知';
    return `Webhook 返回业务错误码 ${code}`;
  } catch {
    return 'Webhook 返回无效响应';
  }
}

export function validateTelegramResponse(statusCode: number | undefined, responseBody: string): string | null {
  if (!statusCode || statusCode < 200 || statusCode >= 300) return `Telegram 返回 HTTP ${statusCode || '未知状态'}`;
  try {
    const response = JSON.parse(responseBody) as { ok?: unknown };
    if (!response || typeof response !== 'object' || Array.isArray(response) || typeof response.ok !== 'boolean') {
      return 'Telegram 返回无效响应';
    }
    return response.ok ? null : 'Telegram 返回业务错误';
  } catch {
    return 'Telegram 返回无效响应';
  }
}

/** Return a useful SMTP failure category without exposing server text, credentials, or message content. */
export function classifySmtpFailure(error: unknown): string {
  const detail = error && typeof error === 'object'
    ? error as { code?: unknown; command?: unknown; responseCode?: unknown; message?: unknown }
    : {};
  const code = typeof detail.code === 'string' ? detail.code.toUpperCase() : '';
  const command = typeof detail.command === 'string' ? detail.command.toUpperCase() : '';
  const responseCode = typeof detail.responseCode === 'number' && Number.isInteger(detail.responseCode)
    ? detail.responseCode
    : undefined;
  // 只用服务器/库返回的文本做分类匹配，绝不原样回显给前端。
  const rawMessage = typeof detail.message === 'string' ? detail.message : '';

  if (code === 'EJH_SMTP_CONFIG' && error instanceof Error) return error.message;
  if (code === 'EAUTH' || responseCode === 534 || responseCode === 535) {
    return 'SMTP 认证失败；请检查用户名和密码。QQ、163、126 等邮箱需填写在网页邮箱设置里生成的「授权码」，不是登录密码';
  }
  // 587 端口误用隐式 TLS 时 OpenSSL 报 wrong version number；465 端口误用 STARTTLS 时服务器直接断开。
  if (/wrong version number|tls_validate_record_header|ssl3_get_record|unknown protocol|packet length too long/i.test(rawMessage)
    || (code === 'ECONNECTION' && /closed unexpectedly/i.test(rawMessage))) {
    return '加密方式与端口不匹配；465 端口请选择「SSL/TLS」，587 端口请选择「STARTTLS」';
  }
  if (command === 'STARTTLS' || code.startsWith('ERR_SSL') || code.startsWith('ERR_TLS') || code.startsWith('CERT_')
    || /certificate|self[- ]signed/i.test(rawMessage)) {
    return 'TLS 握手失败；请核对端口、SSL/TLS 模式和服务器证书';
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return 'SMTP 主机名解析失败；请检查主机名和 DNS';
  }
  if (code === 'ETIMEDOUT') {
    return 'SMTP 连接超时；请检查端口、防火墙和服务器状态（部分网络封锁 25 端口）';
  }
  if (['ECONNECTION', 'ECONNREFUSED', 'ECONNRESET', 'EPIPE', 'ESOCKET'].includes(code)) {
    return 'SMTP 连接失败或被拒绝；请检查主机、端口和网络放行';
  }
  if (command.startsWith('MAIL') && responseCode && responseCode >= 500) {
    return `发件人地址被拒绝（SMTP ${responseCode}）；QQ、163 等邮箱要求发件人与登录账号一致，建议把发件人留空`;
  }
  if (command.startsWith('RCPT') && responseCode && responseCode >= 400) {
    return `收件人地址被拒绝（SMTP ${responseCode}）；请检查收件人地址`;
  }
  if (responseCode && responseCode >= 400 && responseCode < 600) {
    return `邮件服务器拒绝请求（SMTP ${responseCode}）；请检查认证、发件人权限或收件人`;
  }
  return 'SMTP 发送失败；请检查服务器连接、认证或发件人权限，并查看服务器日志';
}

async function postWebhook(rawUrl: string, payload: Record<string, unknown>): Promise<void> {
  const validationError = validateWebhookUrl(rawUrl);
  if (validationError) throw new Error(validationError);
  const url = new URL(rawUrl);
  const resolved = await lookup(url.hostname, { all: true, verbatim: true });
  if (!resolved.length || resolved.some((entry) => !isPublicUnicastIp(entry.address))) throw new Error('Webhook DNS 解析到非公网地址，已阻止发送');
  const pinned = resolved[0];
  const body = Buffer.from(JSON.stringify(payload));
  if (body.length > 16_384) throw new Error('Webhook 消息超过大小限制');
  await new Promise<void>((resolve, reject) => {
    const requestOptions = {
      hostname: url.hostname,
      port: 443,
      path: `${url.pathname}${url.search}`,
      method: 'POST',
      servername: url.hostname,
      autoSelectFamily: false,
      headers: { 'content-type': 'application/json', 'content-length': String(body.length), 'user-agent': 'JH-ERP-Notifications/2.0.9' },
      lookup: createPinnedLookup(pinned.address, pinned.family),
    } as https.RequestOptions;
    const req = https.request(requestOptions, (res) => {
      let received = 0;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => { received += chunk.length; if (received > 4096) res.destroy(new Error('Webhook 响应过大')); else chunks.push(chunk); });
      res.on('end', () => {
        const responseError = validateWebhookResponse(rawUrl, res.statusCode, Buffer.concat(chunks).toString('utf8'));
        if (responseError) reject(new Error(responseError));
        else resolve();
      });
    });
    req.setTimeout(8000, () => req.destroy(new Error('Webhook 请求超时')));
    req.on('error', reject);
    req.end(body);
  });
}

function formatMessage(template: string, values: Record<string, unknown>): string {
  const complete: Record<string, unknown> = { time: new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false }), ...values };
  return template.replace(/\{\{\s*([a-zA-Z0-9_]+)\s*\}\}/g, (_match, key: string) => {
    const value = complete[key];
    return value === undefined || value === null ? '-' : String(value).slice(0, 1000);
  }).slice(0, 8000);
}

const EVENT_LABELS: Record<NotificationEventKey, string> = {
  login_success: '登录成功', login_failed: '多次登录失败', backup_failed: '整库备份失败', backup_sync_failed: '异地备份同步失败', disk_low: '备份磁盘空间不足',
  sales_created: '销售单创建', sales_updated: '销售单修改', sales_voided: '销售单作废',
  purchase_created: '进货单创建', purchase_updated: '进货单修改', purchase_voided: '进货单作废',
  purchase_return_created: '采购退货创建', purchase_return_voided: '采购退货作废',
  stocktake_completed: '库存盘点完成', user_changed: '用户/角色变更', settings_changed: '系统设置变更',
};

export async function sendNotification(
  config: StoredNotificationConfig,
  message: string,
  metadata: { event: string; label: string; severity: string; values?: Record<string, unknown> },
  onlyChannel?: NotificationChannel,
  emailSender: typeof sendSmtpNotification = sendSmtpNotification,
): Promise<{ sent: number; errors: string[] }> {
  const errors: string[] = [];
  let sent = 0;
  const channels = getEnabledNotificationChannels(config, onlyChannel);
  if (onlyChannel && channels.length === 0) {
    const label = onlyChannel === 'telegram' ? 'Telegram' : onlyChannel === 'webhook' ? 'Webhook' : '邮件 SMTP';
    return { sent: 0, errors: [`${label} 未启用或配置不完整`] };
  }
  // v2.2.74：多通知渠道并行派发，将最坏尾延迟从串行 24s 降至单通道上限 8s
  const tasks: Array<Promise<{ ok: true } | { ok: false; error: string }>> = [];
  if (channels.includes('telegram') && hasUsableSecret(config.notificationTelegramToken) && hasUsableSecret(config.notificationTelegramChatId)) {
    const telegramToken = config.notificationTelegramToken;
    const telegramChatId = config.notificationTelegramChatId;
    tasks.push((async () => {
      try {
        const response = await fetch(`https://api.telegram.org/bot${encodeURIComponent(telegramToken)}/sendMessage`, {
          method: 'POST', redirect: 'error', signal: AbortSignal.timeout(8000),
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ chat_id: telegramChatId, text: message, disable_web_page_preview: true }),
        });
        const responseError = validateTelegramResponse(response.status, await response.text());
        if (responseError) throw new Error(responseError);
        return { ok: true as const };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : '';
        const safeDetail = /^Telegram 返回 HTTP \d{3}$/.test(errMsg) || errMsg === 'Telegram 返回业务错误' || errMsg === 'Telegram 返回无效响应'
          ? errMsg
          : '网络发送失败';
        return { ok: false as const, error: `Telegram: ${safeDetail}` };
      }
    })());
  }
  if (channels.includes('webhook') && hasUsableSecret(config.notificationWebhookUrl)) {
    const webhookUrl = config.notificationWebhookUrl;
    tasks.push((async () => {
      try {
        await postWebhook(webhookUrl, buildWebhookPayload(webhookUrl, message, metadata));
        return { ok: true as const };
      } catch (error) {
        const errMsg = error instanceof Error ? error.message : '';
        const safeDetail = /^Webhook 返回 HTTP \d{3}$/.test(errMsg) || /^Webhook 返回业务错误码 -?\d+$/.test(errMsg)
          ? errMsg
          : errMsg === 'Webhook 返回无效响应' ? errMsg : '网络发送失败';
        return { ok: false as const, error: `Webhook: ${safeDetail}` };
      }
    })());
  }
  if (channels.includes('email')) {
    tasks.push((async () => {
      try {
        await emailSender(config, `[JH-ERP][${metadata.severity}] ${metadata.label}`, message);
        return { ok: true as const };
      } catch (error) {
        return { ok: false as const, error: `邮件 SMTP: ${classifySmtpFailure(error)}` };
      }
    })());
  }
  const settled = await Promise.allSettled(tasks);
  for (const item of settled) {
    if (item.status === 'fulfilled') {
      if (item.value.ok) sent += 1;
      else errors.push(item.value.error);
    }
  }
  return { sent, errors };
}

export async function sendTestNotification(
  config: StoredNotificationConfig,
  scopeLabel: string,
  channel: NotificationTestChannel,
  emailSender: typeof sendSmtpNotification = sendSmtpNotification,
) {
  const message = `JH-ERP ${scopeLabel}通知测试\n时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai', hour12: false })}\n如果看到此消息，通知通道已连通。`;
  if (channel === 'email') {
    try {
      await emailSender(config, '[JH-ERP][low] 通知测试', message);
      return { sent: 1, errors: [] as string[] };
    } catch (error) {
      return { sent: 0, errors: [`邮件 SMTP: ${classifySmtpFailure(error)}`] };
    }
  }
  return sendNotification(config, message, { event: 'test', label: '通知测试', severity: 'low' }, channel);
}

export async function dispatchTenantNotification(schema: string, event: TenantNotificationEventKey, values: Record<string, unknown>): Promise<void> {
  try {
    const row = await getPrismaForSchema(schema).systemSetting.findUnique({ where: { id: 1 } });
    if (!row) return;
    await dispatchFromConfig(row as unknown as StoredNotificationConfig, event, values, 'tenant');
  } catch (error) {
    console.warn(`[ERP][NOTIFICATION] tenant event=${event} failed (${error instanceof Error ? error.name : 'error'})`);
  }
}

export type NotificationDispatchResult =
  | { sent: number; skipped: false }
  | { sent: 0; skipped: true; skipReason: 'missing_config' | 'unsupported_event' | 'event_disabled' | 'no_channels' };

export async function dispatchPlatformNotification(event: PlatformNotificationEventKey, values: Record<string, unknown>): Promise<NotificationDispatchResult> {
  try {
    const row = await publicPrisma.platformSetting.findUnique({ where: { id: 1 } });
    if (!row) return { sent: 0, skipped: true, skipReason: 'missing_config' };
    return await dispatchFromConfig(row as unknown as StoredNotificationConfig, event, values, 'platform');
  } catch (error) {
    console.warn(`[ERP][NOTIFICATION] platform event=${event} failed (${error instanceof Error ? error.name : 'error'})`);
    return { sent: 0, skipped: false };
  }
}

async function dispatchFromConfig(config: StoredNotificationConfig, event: NotificationEventKey, values: Record<string, unknown>, scope: NotificationScope): Promise<NotificationDispatchResult> {
  const option = normalizeNotificationEventsForScope(config.notificationEvents, scope)[event];
  if (!option) return { sent: 0, skipped: true, skipReason: 'unsupported_event' };
  if (!option.enabled) return { sent: 0, skipped: true, skipReason: 'event_disabled' };
  if (!config.notificationTelegramEnabled && !config.notificationWebhookEnabled && !config.notificationEmailEnabled) {
    return { sent: 0, skipped: true, skipReason: 'no_channels' };
  }
  const message = formatMessage(option.template, values);
  const result = await sendNotification(config, message, { event, label: EVENT_LABELS[event], severity: option.severity, values });
  if (result.errors.length) console.warn(`[ERP][NOTIFICATION] event=${event}; ${result.errors.join('; ')}`);
  return { sent: result.sent, skipped: false };
}
