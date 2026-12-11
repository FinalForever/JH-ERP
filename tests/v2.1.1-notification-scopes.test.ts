import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  normalizeNotificationEventsForScope,
  notificationEventKeys,
  serializeNotificationConfig,
} from '../src/lib/notifications';

const storedConfig = {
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
  notificationEvents: {
    login_success: { enabled: true, severity: 'medium', template: 'login' },
    backup_failed: { enabled: true, severity: 'critical', template: 'backup' },
    backup_sync_failed: { enabled: true, severity: 'high', template: 'sync' },
    sales_created: { enabled: true, severity: 'low', template: 'sale' },
    purchase_return_voided: { enabled: true, severity: 'critical', template: 'return' },
  },
};

test('platform notification events match platform operations rather than tenant business documents', () => {
  assert.deepEqual(notificationEventKeys('platform'), [
    'login_success', 'login_failed', 'backup_failed', 'backup_sync_failed', 'disk_low',
  ]);
  const config = serializeNotificationConfig(storedConfig, 'platform');
  assert.equal('backup_failed' in config.events, true);
  assert.equal('backup_sync_failed' in config.events, true);
  assert.equal('sales_created' in config.events, false);
  assert.equal('purchase_return_voided' in config.events, false);
  const platformCenter = readFileSync('src/components/superadmin/PlatformNotificationCenter.tsx', 'utf8');
  assert.match(platformCenter, /\['backup_failed','整库备份失败'\]/);
});

test('tenant notification events include business and account administration but exclude backup operations', () => {
  assert.deepEqual(notificationEventKeys('tenant'), [
    'login_success', 'login_failed', 'sales_created', 'sales_updated', 'sales_voided',
    'purchase_created', 'purchase_updated', 'purchase_voided', 'purchase_return_created',
    'purchase_return_voided', 'stocktake_completed', 'user_changed', 'settings_changed',
  ]);
  const config = serializeNotificationConfig(storedConfig, 'tenant');
  assert.equal('sales_created' in config.events, true);
  assert.equal('purchase_return_voided' in config.events, true);
  assert.equal('backup_failed' in config.events, false);
  assert.equal('backup_sync_failed' in config.events, false);
  assert.equal('disk_low' in config.events, false);
});

test('scope normalization filters legacy cross-scope events while retaining defaults for allowed events', () => {
  const platformEvents = normalizeNotificationEventsForScope(storedConfig.notificationEvents, 'platform');
  const tenantEvents = normalizeNotificationEventsForScope(storedConfig.notificationEvents, 'tenant');
  assert.equal('sales_created' in platformEvents, false);
  assert.equal('backup_failed' in tenantEvents, false);
  assert.equal(platformEvents.disk_low?.enabled, true);
  assert.equal(tenantEvents.sales_updated?.enabled, false);
});

test('notification APIs and dispatchers explicitly enforce the corresponding scope', () => {
  const tenantRoute = readFileSync('src/app/api/notifications/tenant/route.ts', 'utf8');
  const platformRoute = readFileSync('src/app/api/superadmin/notifications/route.ts', 'utf8');
  const notifications = readFileSync('src/lib/notifications.ts', 'utf8');
  assert.match(tenantRoute, /parseNotificationConfigPatch\([\s\S]*?, 'tenant'\)/);
  assert.match(tenantRoute, /serializeNotificationConfig\([\s\S]*?, 'tenant'\)/);
  assert.match(platformRoute, /parseNotificationConfigPatch\([\s\S]*?, 'platform'\)/);
  assert.match(platformRoute, /serializeNotificationConfig\([\s\S]*?, 'platform'\)/);
  assert.match(notifications, /normalizeNotificationEventsForScope\(config\.notificationEvents, scope\)/);
  assert.match(notifications, /if \(!option\) return \{ sent: 0, skipped: true, skipReason: 'unsupported_event' \}/);
  assert.match(notifications, /skipReason: 'event_disabled'/);
  assert.match(notifications, /skipReason: 'no_channels'/);
});
