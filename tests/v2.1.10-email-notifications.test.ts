import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  classifySmtpFailure,
  getEnabledNotificationChannels,
  isEmailNotificationConfigured,
  parseEmailTestConfig,
  parseNotificationConfigPatch,
  parseNotificationTestChannel,
  sendTestNotification,
  sendNotification,
  serializeNotificationConfig,
  type StoredNotificationConfig,
} from '../src/lib/notifications';
import { sendSmtpNotification, type NotificationMailConfig } from '../src/lib/notification-mail';
import { ENC_PREFIX, encryptWriteData, isEncryptedField } from '../src/lib/crypto-field';

function config(overrides: Partial<StoredNotificationConfig> = {}): StoredNotificationConfig {
  return {
    notificationTelegramEnabled: false,
    notificationTelegramToken: null,
    notificationTelegramChatId: null,
    notificationWebhookEnabled: false,
    notificationWebhookUrl: null,
    notificationEmailEnabled: false,
    notificationSmtpHost: null,
    notificationSmtpPort: 587,
    notificationSmtpSecure: false,
    notificationSmtpUsername: null,
    notificationSmtpPassword: null,
    notificationEmailFrom: null,
    notificationEmailTo: null,
    notificationEvents: {},
    ...overrides,
  };
}

const configuredEmail = config({
  notificationEmailEnabled: true,
  notificationSmtpHost: 'mail.example.test',
  notificationSmtpPort: 587,
  notificationSmtpSecure: false,
  notificationSmtpUsername: 'alerts@example.test',
  notificationSmtpPassword: 'synthetic-smtp-password',
  notificationEmailFrom: 'alerts@example.test',
  notificationEmailTo: 'ops@example.test,owner@example.test',
});

test('email test target is explicit and does not broaden dispatch channel selection', () => {
  assert.equal(parseNotificationTestChannel({ channel: 'email' }), 'email');
  assert.equal(parseNotificationTestChannel({ channel: 'imap' }), null);
  assert.equal(parseNotificationTestChannel({ channel: 'all' }), null);
  assert.deepEqual(getEnabledNotificationChannels(configuredEmail), ['email']);
  assert.deepEqual(getEnabledNotificationChannels({ ...configuredEmail, notificationEmailEnabled: false }), []);
  assert.deepEqual(getEnabledNotificationChannels(configuredEmail, 'email'), ['email']);
});

test('SMTP settings validate hosts, ports, recipients, and enabled requirements', () => {
  const saved = parseNotificationConfigPatch(config(), {
    emailEnabled: true,
    smtpHost: 'smtp.example.test',
    smtpPort: 587,
    smtpSecure: false,
    smtpUsername: 'notify@example.test',
    smtpPassword: 'synthetic-smtp-password',
    emailFrom: 'notify@example.test',
    emailTo: 'ops@example.test; owner@example.test',
  }, 'tenant');
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal(saved.data.notificationEmailEnabled, true);
    assert.equal(saved.data.notificationSmtpHost, 'smtp.example.test');
    assert.equal(saved.data.notificationSmtpPassword, 'synthetic-smtp-password');
    assert.equal(saved.data.notificationEmailTo, 'ops@example.test,owner@example.test');
  }

  assert.equal(parseNotificationConfigPatch(config(), { emailEnabled: true }, 'tenant').ok, false);
  assert.equal(parseNotificationConfigPatch(config(), { smtpHost: 'https://smtp.example.test' }, 'tenant').ok, false);
  assert.equal(parseNotificationConfigPatch(config(), { smtpPort: 65536 }, 'tenant').ok, false);
  assert.equal(parseNotificationConfigPatch(config(), { emailTo: 'valid@example.test,not-an-email' }, 'tenant').ok, false);
  assert.equal(parseNotificationConfigPatch(config(), { emailEnabled: true, smtpHost: 'smtp.example.test', emailFrom: 'from@example.test', emailTo: 'to@example.test', smtpUsername: 'notify@example.test' }, 'tenant').ok, false);
});

test('saving SMTP does not revalidate unchanged broken channels, but newly enabling one still requires configuration', () => {
  const current = config({
    notificationTelegramEnabled: true,
    notificationWebhookEnabled: true,
    notificationWebhookUrl: 'https://hooks.example.test/callback',
  });
  const saved = parseNotificationConfigPatch(current, {
    telegramEnabled: true,
    telegramChatId: '',
    webhookEnabled: true,
    emailEnabled: false,
    smtpHost: 'smtp.example.test',
    smtpPort: 587,
    smtpSecure: false,
    smtpUsername: '',
    emailFrom: 'from@example.test',
    emailTo: 'to@example.test',
  }, 'tenant');
  assert.equal(saved.ok, true);

  const newlyEnabled = parseNotificationConfigPatch(config(), { telegramEnabled: true }, 'tenant');
  assert.deepEqual(newlyEnabled, { ok: false, error: '启用 Telegram 前请先配置 Bot Token 与 Chat ID' });
});

test('blank passwords preserve stored credentials; explicit clear is required and GET serialization never returns secrets', () => {
  const saved = parseNotificationConfigPatch(configuredEmail, { smtpPassword: '' }, 'tenant');
  assert.equal(saved.ok, true);
  if (saved.ok) {
    assert.equal('notificationSmtpPassword' in saved.data, false);
  }
  const cleared = parseNotificationConfigPatch(configuredEmail, { emailEnabled: false, smtpUsername: '', clearSmtpPassword: true }, 'tenant');
  assert.equal(cleared.ok, true);
  if (cleared.ok) {
    assert.equal(cleared.data.notificationSmtpPassword, null);
  }
  const response = serializeNotificationConfig(configuredEmail, 'tenant');
  assert.equal(response.emailConfigured, true);
  assert.equal(response.smtpPasswordConfigured, true);
  assert.equal(JSON.stringify(response).includes('synthetic-smtp-password'), false);
});

test('email test merges unsaved SMTP form data, keeps blank saved password on same host, and blocks reusing password on changed host', async () => {
  const stored = config({ ...configuredEmail, notificationEmailEnabled: false, notificationSmtpHost: 'old.example.test' });
  const changedHostForm = { channel: 'email', smtpHost: 'new.example.test', smtpPort: 465, smtpSecure: true, smtpUsername: 'alerts@example.test', smtpPassword: '', emailFrom: 'new-from@example.test', emailTo: 'new-to@example.test' };
  const blocked = parseEmailTestConfig(stored, changedHostForm);
  assert.equal(blocked.ok, false);
  const sameHostForm = { ...changedHostForm, smtpHost: 'old.example.test' };
  const parsed = parseEmailTestConfig(stored, sameHostForm);
  assert.equal(parsed.ok, true);
  if (!parsed.ok) return;
  assert.equal(parsed.config.notificationEmailEnabled, false);
  assert.equal(parsed.config.notificationSmtpHost, 'old.example.test');
  assert.equal(parsed.config.notificationSmtpPassword, 'synthetic-smtp-password');
  let passed: NotificationMailConfig | undefined;
  const result = await sendTestNotification(parsed.config, '账套', 'email', async (settings) => { passed = settings; });
  assert.deepEqual(result, { sent: 1, errors: [] });
  assert.equal(passed?.notificationSmtpHost, 'old.example.test');
  assert.equal(passed?.notificationSmtpPassword, 'synthetic-smtp-password');
});

test('email test applies clear-password only to the transient draft and rejects incomplete authentication', () => {
  const stored = { ...configuredEmail };
  const cleared = parseEmailTestConfig(stored, { smtpUsername: '', smtpPassword: '', clearSmtpPassword: true });
  assert.deepEqual(cleared, { ok: true, config: { ...configuredEmail, notificationEmailEnabled: false, notificationSmtpUsername: null, notificationSmtpPassword: null } });
  assert.equal(stored.notificationSmtpPassword, 'synthetic-smtp-password');
  assert.deepEqual(parseEmailTestConfig(stored, { clearSmtpPassword: true }), {
    ok: false,
    error: 'SMTP 用户名与密码必须同时配置；无认证服务器请将两者留空',
  });
});

test('SMTP completeness includes a valid port and paired authentication credentials', () => {
  assert.equal(isEmailNotificationConfigured(configuredEmail), true);
  assert.equal(isEmailNotificationConfigured({ ...configuredEmail, notificationSmtpPassword: null }), false);
  assert.equal(isEmailNotificationConfigured({ ...configuredEmail, notificationSmtpUsername: null }), false);
  assert.equal(isEmailNotificationConfigured({ ...configuredEmail, notificationSmtpPort: 0 }), false);
  assert.deepEqual(getEnabledNotificationChannels({ ...configuredEmail, notificationSmtpPassword: null }), []);
});

test('email test reports precise required SMTP fields and incomplete authentication', () => {
  assert.deepEqual(parseEmailTestConfig(config(), { channel: 'email' }), { ok: false, error: '请填写 SMTP 主机名' });
  assert.deepEqual(parseEmailTestConfig(config({ notificationSmtpHost: 'smtp.example.test' }), { channel: 'email' }), { ok: false, error: '用户名不是邮箱地址时，请填写发件人' });
  assert.deepEqual(parseEmailTestConfig(config({ notificationSmtpHost: 'smtp.example.test', notificationEmailFrom: 'from@example.test' }), { channel: 'email' }), { ok: false, error: '请填写邮件收件地址' });
  assert.deepEqual(parseEmailTestConfig(config({ notificationSmtpHost: 'smtp.example.test', notificationEmailFrom: 'from@example.test', notificationEmailTo: 'to@example.test' }), { smtpUsername: 'user@example.test' }), { ok: false, error: 'SMTP 用户名与密码必须同时配置；无认证服务器请将两者留空' });
});

test('SMTP credentials are in the transparent encryption allowlist for both scopes', () => {
  for (const [model, field] of [
    ['SystemSetting', 'notificationSmtpPassword'],
    ['PlatformSetting', 'notificationSmtpPassword'],
  ]) assert.equal(isEncryptedField(model, field), true);

  const tenantValues = { notificationSmtpPassword: 'synthetic-smtp-password' };
  const platformValues = { ...tenantValues };
  encryptWriteData('SystemSetting', tenantValues);
  encryptWriteData('PlatformSetting', platformValues);
  assert.match(tenantValues.notificationSmtpPassword, new RegExp(`^${ENC_PREFIX}`));
  assert.match(platformValues.notificationSmtpPassword, new RegExp(`^${ENC_PREFIX}`));
});

test('email event dispatch uses the configured SMTP sender and sanitizes delivery errors', async () => {
  const sent: Array<{ subject: string; text: string }> = [];
  const sender = async (_settings: NotificationMailConfig, subject: string, text: string) => { sent.push({ subject, text }); };
  const result = await sendNotification(configuredEmail, '销售单 SYN-100 已创建', { event: 'sales_created', label: '销售单创建', severity: 'high' }, 'email', sender);
  assert.deepEqual(result, { sent: 1, errors: [] });
  assert.deepEqual(sent, [{ subject: '[JH-ERP][high] 销售单创建', text: '销售单 SYN-100 已创建' }]);

  const failed = await sendNotification(configuredEmail, 'synthetic message', { event: 'test', label: '测试', severity: 'low' }, 'email', async () => { throw new Error('secret server response'); });
  assert.equal(failed.sent, 0);
  assert.equal(failed.errors.join('').includes('secret server response'), false);
});

test('SMTP sender uses STARTTLS on non-implicit-TLS ports and sends to each configured recipient', async () => {
  let capturedOptions: Record<string, unknown> | undefined;
  let capturedMessage: { from: { name: string; address: string }; to: string[]; subject: string; text: string } | undefined;
  let closed = false;
  await sendSmtpNotification({ ...configuredEmail, notificationSmtpHost: '8.8.8.8' }, '[JH-ERP][high] 测试', 'synthetic body', (options) => {
    capturedOptions = options;
    return {
      sendMail: async (message) => { capturedMessage = message; },
      close: () => { closed = true; },
    };
  });
  assert.equal(capturedOptions?.requireTLS, true);
  assert.equal(capturedOptions?.secure, false);
  assert.deepEqual(capturedMessage, {
    from: { name: '嘉恒进销存', address: 'alerts@example.test' },
    to: ['ops@example.test', 'owner@example.test'],
    subject: '[JH-ERP][high] 测试',
    text: 'synthetic body',
  });
  assert.equal(closed, true);
});

test('SMTP sender uses implicit TLS on port 465 when selected', async () => {
  let capturedOptions: Record<string, unknown> | undefined;
  await sendSmtpNotification({ ...configuredEmail, notificationSmtpHost: '8.8.8.8', notificationSmtpPort: 465, notificationSmtpSecure: true }, '[JH-ERP] TLS test', 'synthetic body', (options) => {
    capturedOptions = options;
    return { sendMail: async () => undefined, close: () => undefined };
  });
  assert.equal(capturedOptions?.secure, true);
  assert.equal(capturedOptions?.requireTLS, false);
  assert.equal(capturedOptions?.port, 465);
});

test('SMTP failure diagnostics classify common faults without leaking server response text', () => {
  assert.match(classifySmtpFailure({ code: 'EAUTH', message: 'password=synthetic-secret' }), /认证失败/);
  assert.match(classifySmtpFailure({ code: 'ENOTFOUND', message: 'private-host.local' }), /解析失败/);
  assert.match(classifySmtpFailure({ code: 'ETIMEDOUT' }), /连接超时/);
  assert.match(classifySmtpFailure({ command: 'STARTTLS', code: 'ESOCKET', message: 'synthetic private server response' }), /TLS 握手失败/);
  const safe = classifySmtpFailure({ responseCode: 550, response: 'recipient details and private response' });
  assert.match(safe, /SMTP 550/);
  assert.doesNotMatch(safe, /recipient details|private response/);
  assert.match(classifySmtpFailure(new Error('secret server response')), /查看服务器日志/);
});

test('platform and tenant APIs keep email settings, tests, and dispatchers inside their existing scope', () => {
  const tenantConfig = readFileSync('src/app/api/notifications/tenant/route.ts', 'utf8');
  const tenantTest = readFileSync('src/app/api/notifications/tenant/test/route.ts', 'utf8');
  const platformConfig = readFileSync('src/app/api/superadmin/notifications/route.ts', 'utf8');
  const platformTest = readFileSync('src/app/api/superadmin/notifications/test/route.ts', 'utf8');
  const notifications = readFileSync('src/lib/notifications.ts', 'utf8');
  const tenantCenter = readFileSync('src/components/modules/NotificationCenter.tsx', 'utf8');
  const platformCenter = readFileSync('src/components/superadmin/PlatformNotificationCenter.tsx', 'utf8');
  // v2.1.35：两个通知中心共用 NotificationCenterPanel，各自只传 API 路径与事件清单。
  const panel = readFileSync('src/components/notifications/NotificationCenterPanel.tsx', 'utf8');
  assert.match(tenantCenter, /apiBase="\/api\/notifications\/tenant"/);
  assert.match(platformCenter, /apiBase="\/api\/superadmin\/notifications"/);
  assert.match(tenantConfig, /requireAdmin\(\)/);
  assert.match(tenantConfig, /enterTenantSchema\(auth\.user\.tenantSchema/);
  assert.match(tenantConfig, /webhookNewlyEnabled[\s\S]*validateWebhookDns\(effectiveWebhook\)/);
  assert.match(tenantTest, /requireAdmin\(\)/);
  assert.match(tenantTest, /parseEmailTestConfig\(config, body\)/);
  assert.match(tenantTest, /isConfigurationError \? 400 : 422/);
  assert.doesNotMatch(tenantTest, /\.update\(|\.upsert\(/);
  assert.match(platformConfig, /requireSuperAdmin\(\)/);
  assert.match(platformConfig, /publicPrisma\.platformSetting/);
  assert.match(platformConfig, /webhookNewlyEnabled[\s\S]*validateWebhookDns\(effectiveWebhook\)/);
  assert.match(platformTest, /requireSuperAdmin\(\)/);
  assert.match(platformTest, /publicPrisma\.platformSetting/);
  assert.match(platformTest, /isConfigurationError \? 400 : 422/);
  assert.doesNotMatch(platformTest, /\.update\(|\.upsert\(/);
  for (const center of [panel]) {
    assert.match(center, /smtpHost: config\.smtpHost[\s\S]*emailFrom: config\.smtpFrom[\s\S]*emailTo: config\.emailTo/);
    assert.match(center, /const savedConfig = d\.config as Config \| undefined[\s\S]*setConfig\(savedConfig\)/);
    assert.match(center, /type="button" onClick=\{\(\) => void save\(\)\}/);
    assert.match(center, /if \(clearSmtpPassword\) body\.clearSmtpPassword = true/);
    assert.match(center, /SSL\/TLS（通常 465）/);
    assert.match(center, /STARTTLS（通常 587）/);
    assert.match(center, /测试使用当前表单内容，不会保存/);
  }
  assert.match(platformTest, /parseEmailTestConfig\(config, body\)/);
  assert.match(notifications, /dispatchTenantNotification[\s\S]*?getPrismaForSchema\(schema\)/);
  assert.match(notifications, /dispatchPlatformNotification[\s\S]*?publicPrisma\.platformSetting/);
});
