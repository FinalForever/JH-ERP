import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { serializeSystemSettingsForClient, SYSTEM_SETTINGS_PUBLIC_SELECT } from '../src/lib/system-settings-response';

test('settings response keeps the exact UI allowlist and omits credentials and future Prisma fields', () => {
  const source = {
    ...Object.fromEntries(Object.keys(SYSTEM_SETTINGS_PUBLIC_SELECT).map((key) => [key, null])),
    shopName: '合成店铺',
    allowNegativeStock: false,
    productFieldConfig: { customAttributes: [{ id: 'a1', name: '颜色', type: 'input', options: [], enabled: true }] },
    notificationTelegramToken: 'sentinel-telegram-token',
    notificationTelegramChatId: 'sentinel-chat-id',
    notificationWebhookUrl: 'https://hooks.example.invalid/sentinel-path',
    notificationEvents: { login_success: { enabled: true } },
    notificationTelegramEnabled: true,
    notificationWebhookEnabled: true,
    maxPcDevices: 5,
    maxMobileDevices: 10,
    id: 1,
    updatedAt: new Date('2026-12-01T00:00:00Z'),
    futureSensitiveField: 'sentinel-future-field',
  };

  const result = serializeSystemSettingsForClient(source);
  assert.deepEqual(Object.keys(result).sort(), Object.keys(SYSTEM_SETTINGS_PUBLIC_SELECT).sort());
  assert.equal(result.shopName, '合成店铺');
  assert.deepEqual(result.productFieldConfig, source.productFieldConfig);
  for (const key of [
    'notificationTelegramToken', 'notificationTelegramChatId', 'notificationWebhookUrl',
    'notificationEvents', 'notificationTelegramEnabled', 'notificationWebhookEnabled',
    'maxPcDevices', 'maxMobileDevices', 'id', 'updatedAt', 'futureSensitiveField',
  ]) assert.equal(key in result, false, `${key} must not reach the client`);
  for (const sentinel of ['sentinel-telegram-token', 'sentinel-chat-id', 'sentinel-path', 'sentinel-future-field']) {
    assert.equal(JSON.stringify(result).includes(sentinel), false);
  }
});

test('/api/settings reads remain authenticated and GET/PATCH responses both project through the allowlist', () => {
  const route = readFileSync('src/app/api/settings/route.ts', 'utf8');
  assert.match(route, /export async function GET\(\)[\s\S]*?requireAuth\(\)/);
  // v2.1.91：PATCH 改为 requireAuth + 字段级 settings.edit / products.settings.edit 校验（主账号类字段仍仅管理员）
  assert.match(route, /export async function PATCH\(req: NextRequest\)[\s\S]*?requireAuth\(\)/);
  assert.match(route, /settingsPatchPermissionGap\(Object\.keys\(data\)/);
  assert.match(route, /select: SYSTEM_SETTINGS_PUBLIC_SELECT/);
  assert.match(route, /serializeSystemSettingsForClient\(settings\)/);
  assert.match(route, /serializeSystemSettingsForClient\(updated\)/);
  assert.doesNotMatch(route, /return NextResponse\.json\(\{ settings \}\)/);
});
