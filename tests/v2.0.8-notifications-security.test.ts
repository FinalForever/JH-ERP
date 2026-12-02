import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  NOTIFICATION_EVENT_DEFAULTS,
  normalizeNotificationEvents,
  parseNotificationConfigPatch,
  serializeNotificationConfig,
  validateWebhookUrl,
} from '@/lib/notifications';

test('notification configuration never serializes Telegram token, chat ID, or webhook URL', () => {
  const result = serializeNotificationConfig({
    notificationTelegramEnabled: true,
    notificationTelegramToken: '123456:very-secret-token-value',
    notificationTelegramChatId: '-1001234567890',
    notificationWebhookEnabled: true,
    notificationWebhookUrl: 'https://hooks.example.invalid/secret-path',
    notificationEmailEnabled: false,
    notificationSmtpHost: null,
    notificationSmtpPort: 587,
    notificationSmtpSecure: false,
    notificationSmtpUsername: null,
    notificationSmtpPassword: null,
    notificationEmailFrom: null,
    notificationEmailTo: null,
    notificationEvents: {},
  });
  assert.equal(result.telegramConfigured, true);
  assert.equal(result.webhookConfigured, true);
  assert.equal(result.telegramChatId, '');
  assert.equal(result.webhookUrl, '（已配置）');
  assert.equal(JSON.stringify(result).includes('very-secret-token-value'), false);
  assert.equal(JSON.stringify(result).includes('-1001234567890'), false);
  assert.equal(JSON.stringify(result).includes('secret-path'), false);
});

test('notification event normalization provides safe defaults and rejects invalid severities', () => {
  const events = normalizeNotificationEvents({
    login_success: { enabled: false, severity: 'unexpected', template: '登录 {{username}}' },
    invented_event: { enabled: true, severity: 'critical', template: 'x' },
  });
  assert.equal(events.login_success.enabled, false);
  assert.equal(events.login_success.severity, NOTIFICATION_EVENT_DEFAULTS.login_success.severity);
  assert.equal(events.login_success.template, '登录 {{username}}');
  assert.equal('invented_event' in events, false);
  assert.equal(events.backup_failed.severity, 'critical');
  assert.equal(events.purchase_return_created.enabled, true);
  assert.equal(events.purchase_return_voided.severity, 'critical');
});

test('important tenant business routes dispatch their configured notification events', () => {
  const routes = [
    ['src/app/api/sales/route.ts', 'sales_created'],
    ['src/app/api/sales/[id]/route.ts', 'sales_voided'],
    ['src/app/api/purchases/route.ts', 'purchase_created'],
    ['src/app/api/purchases/[id]/route.ts', 'purchase_voided'],
    ['src/app/api/purchases/returns/route.ts', 'purchase_return_created'],
    ['src/app/api/purchases/returns/[id]/route.ts', 'purchase_return_voided'],
    ['src/app/api/inventory/route.ts', 'stocktake_completed'],
    ['src/app/api/users/route.ts', 'user_changed'],
    ['src/app/api/roles/route.ts', 'user_changed'],
    ['src/app/api/settings/route.ts', 'settings_changed'],
    ['src/app/api/settings/system-init/route.ts', 'settings_changed'],
  ] as const;
  for (const [path, event] of routes) {
    assert.match(readFileSync(path, 'utf8'), new RegExp(`dispatchTenantNotification[\\s\\S]*?['"]${event}['"]`), path);
  }
});

test('notification patch preserves existing chat ID when the masked/empty field is left untouched', () => {
  const current = {
    notificationTelegramEnabled: true,
    notificationTelegramToken: '123456:very-secret-token-value',
    notificationTelegramChatId: '-1001234567890',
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
  };
  const result = parseNotificationConfigPatch(current, { telegramEnabled: true, telegramChatId: '' });
  assert.equal(result.ok, true);
  if (result.ok) {
    assert.equal('notificationTelegramChatId' in result.data, false);
    assert.equal('notificationTelegramToken' in result.data, false);
  }
});

test('webhook URL validator rejects non-HTTPS, credentials, IP literals and local suffixes', () => {
  assert.equal(validateWebhookUrl('http://hooks.example.com/callback'), 'Webhook 仅允许 HTTPS 地址');
  assert.equal(validateWebhookUrl('https://user:pass@hooks.example.com/callback'), 'Webhook URL 不得包含账号、密码或片段');
  assert.match(validateWebhookUrl('https://127.0.0.1/callback') || '', /本机、内网或 IP/);
  assert.match(validateWebhookUrl('https://service.internal/callback') || '', /本机、内网或 IP/);
  assert.equal(validateWebhookUrl('https://hooks.example.com/callback'), null);
});
