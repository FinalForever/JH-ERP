import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  createPinnedLookup,
  NOTIFICATION_EVENT_DEFAULTS,
  normalizeNotificationEvents,
  parseNotificationConfigPatch,
  validateWebhookDns,
} from '../src/lib/notifications';

test('login_failed and disk_low events have configurable, high-priority defaults', () => {
  assert.equal(NOTIFICATION_EVENT_DEFAULTS.login_failed.enabled, true);
  assert.equal(NOTIFICATION_EVENT_DEFAULTS.login_failed.severity, 'high');
  assert.equal(NOTIFICATION_EVENT_DEFAULTS.disk_low.enabled, true);
  assert.equal(NOTIFICATION_EVENT_DEFAULTS.disk_low.severity, 'high');
  const events = normalizeNotificationEvents({});
  assert.match(events.login_failed.template, /\{\{failedCount\}\}/);
  assert.match(events.disk_low.template, /\{\{availableKb\}\}/);
});

test('notification PATCH enforces distinct platform and tenant event scopes', () => {
  const current = {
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
  };
  const tenant = parseNotificationConfigPatch(current, {
    events: {
      login_failed: { enabled: false, severity: 'critical', template: 'failed {{failedCount}}' },
      sales_created: { enabled: true, severity: 'low', template: 'sale {{docNo}}' },
    },
  }, 'tenant');
  assert.equal(tenant.ok, true);
  if (tenant.ok) {
    const events = tenant.data.notificationEvents as Record<string, { enabled: boolean; severity: string; template: string }>;
    assert.equal(events.login_failed.enabled, false);
    assert.equal(events.login_failed.severity, 'critical');
    assert.equal(events.sales_created.template, 'sale {{docNo}}');
    assert.equal('backup_failed' in events, false);
  }
  const tenantBackup = parseNotificationConfigPatch(current, {
    events: { backup_failed: { enabled: true, severity: 'critical', template: 'backup {{detail}}' } },
  }, 'tenant');
  assert.equal(tenantBackup.ok, false);
  if (!tenantBackup.ok) assert.match(tenantBackup.error, /不支持该事件/);

  const platform = parseNotificationConfigPatch(current, {
    events: { disk_low: { enabled: true, severity: 'high', template: 'disk {{availableKb}}' } },
  }, 'platform');
  assert.equal(platform.ok, true);
  if (platform.ok) {
    const events = platform.data.notificationEvents as Record<string, { enabled: boolean; severity: string; template: string }>;
    assert.equal(events.disk_low.template, 'disk {{availableKb}}');
    assert.equal('sales_created' in events, false);
  }
  const platformSales = parseNotificationConfigPatch(current, {
    events: { sales_created: { enabled: true, severity: 'low', template: 'sale {{docNo}}' } },
  }, 'platform');
  assert.equal(platformSales.ok, false);
});

test('pinned Webhook DNS lookup follows Node 24 all:true array and single-address callback forms', () => {
  const lookup = createPinnedLookup('93.184.216.34', 4);
  let allValue: unknown;
  lookup('hooks.example.invalid', { all: true }, (_error, address) => { allValue = address; });
  assert.deepEqual(allValue, [{ address: '93.184.216.34', family: 4 }]);

  let singleValue: unknown;
  let singleFamily: number | undefined;
  lookup('hooks.example.invalid', { family: 4 }, (_error, address, family) => {
    singleValue = address;
    singleFamily = family;
  });
  assert.equal(singleValue, '93.184.216.34');
  assert.equal(singleFamily, 4);
});

test('login failure notification is emitted only when the existing lockout threshold is reached', () => {
  const route = readFileSync('src/app/api/auth/login/route.ts', 'utf8');
  const helper = route.slice(route.indexOf('function notifyLoginFailureAtLockout'), route.indexOf('export async function POST'));
  assert.match(helper, /if \(!input\.lockedNow\) return/);
  assert.match(helper, /dispatchPlatformNotification\('login_failed'/);
  assert.match(helper, /dispatchTenantNotification\(input\.tenantSchema, 'login_failed'/);
  assert.doesNotMatch(helper, /password|totpSecret/i);
  const failures = route.match(/await recordLoginFailure\(ip, lockKey\)/g) || [];
  const notifications = route.match(/notifyLoginFailureAtLockout\(\{ lockedNow: fail\.lockedNow/g) || [];
  assert.equal(failures.length, 7);
  assert.equal(notifications.length, failures.length);
});

test('both notification centers expose their relevant new events', () => {
  const tenant = readFileSync('src/components/modules/NotificationCenter.tsx', 'utf8');
  const platform = readFileSync('src/components/superadmin/PlatformNotificationCenter.tsx', 'utf8');
  assert.match(tenant, /\['login_failed','多次登录失败'\]/);
  assert.match(platform, /\['login_failed','平台多次登录失败'\]/);
  assert.match(platform, /\['disk_low','备份磁盘空间不足'\]/);
  assert.doesNotMatch(platform, /\['sales_created'/);
  assert.doesNotMatch(platform, /\['purchase_created'/);
  assert.doesNotMatch(tenant, /\['backup_failed'/);
  assert.doesNotMatch(tenant, /\['backup_sync_failed'/);
  assert.doesNotMatch(tenant, /\['disk_low'/);
});

test('Webhook DNS validation rejects private targets at save time and accepts public addresses', async () => {
  const privateError = await validateWebhookDns('https://hooks.example.com/callback', async () => [
    { address: '10.10.10.10', family: 4 },
  ]);
  assert.match(privateError || '', /非公网地址/);
  const publicError = await validateWebhookDns('https://hooks.example.com/callback', async () => [
    { address: '93.184.216.34', family: 4 },
  ]);
  assert.equal(publicError, null);
  const emptyError = await validateWebhookDns('https://hooks.example.com/callback', async () => []);
  assert.match(emptyError || '', /没有可用地址/);
  const tenantRoute = readFileSync('src/app/api/notifications/tenant/route.ts', 'utf8');
  const platformRoute = readFileSync('src/app/api/superadmin/notifications/route.ts', 'utf8');
  assert.match(tenantRoute, /validateWebhookDns\(effectiveWebhook\)/);
  assert.match(platformRoute, /validateWebhookDns\(effectiveWebhook\)/);
});

test('signed backup alert endpoint validates disk_low fields and retains nonce replay protection', () => {
  const route = readFileSync('src/app/api/internal/backup-alert/route.ts', 'utf8');
  assert.match(route, /data\.event === 'disk_low'/);
  assert.match(route, /Number\.isSafeInteger\(data\.availableKb\)/);
  assert.match(route, /data\.thresholdPercent/);
  assert.match(route, /publicPrisma\.backupAlertNonce\.create/);
  assert.match(route, /expiresAt: \{ lte: now \}/);
});
