import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  getEnabledNotificationChannels,
  parseNotificationConfigPatch,
  parseNotificationTestChannel,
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
  let capturedMessage: { from: string; to: string[]; subject: string; text: string } | undefined;
  let closed = false;
  await sendSmtpNotification(configuredEmail, '[JH-ERP][high] 测试', 'synthetic body', (options) => {
    capturedOptions = options;
    return {
      sendMail: async (message) => { capturedMessage = message; },
      close: () => { closed = true; },
    };
  });
  assert.equal(capturedOptions?.requireTLS, true);
  assert.equal(capturedOptions?.secure, false);
  assert.deepEqual(capturedMessage, {
    from: 'alerts@example.test',
    to: ['ops@example.test', 'owner@example.test'],
    subject: '[JH-ERP][high] 测试',
    text: 'synthetic body',
  });
  assert.equal(closed, true);
});

test('platform and tenant APIs keep email settings, tests, and dispatchers inside their existing scope', () => {
  const tenantConfig = readFileSync('src/app/api/notifications/tenant/route.ts', 'utf8');
  const tenantTest = readFileSync('src/app/api/notifications/tenant/test/route.ts', 'utf8');
  const platformConfig = readFileSync('src/app/api/superadmin/notifications/route.ts', 'utf8');
  const platformTest = readFileSync('src/app/api/superadmin/notifications/test/route.ts', 'utf8');
  const notifications = readFileSync('src/lib/notifications.ts', 'utf8');
  assert.match(tenantConfig, /requireAdmin\(\)/);
  assert.match(tenantConfig, /enterTenantSchema\(auth\.user\.tenantSchema/);
  assert.match(tenantTest, /requireAdmin\(\)/);
  assert.match(platformConfig, /requireSuperAdmin\(\)/);
  assert.match(platformConfig, /publicPrisma\.platformSetting/);
  assert.match(platformTest, /requireSuperAdmin\(\)/);
  assert.match(platformTest, /publicPrisma\.platformSetting/);
  assert.match(notifications, /dispatchTenantNotification[\s\S]*?getPrismaForSchema\(schema\)/);
  assert.match(notifications, /dispatchPlatformNotification[\s\S]*?publicPrisma\.platformSetting/);
});
