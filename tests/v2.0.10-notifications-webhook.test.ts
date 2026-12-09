import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  buildWebhookPayload,
  getEnabledNotificationChannels,
  parseNotificationTestChannel,
  validateTelegramResponse,
  validateWebhookResponse,
  type StoredNotificationConfig,
} from '../src/lib/notifications';

const bothChannelsConfigured: StoredNotificationConfig = {
  notificationTelegramEnabled: true,
  notificationTelegramToken: '123456:synthetic-token-value-which-is-not-real',
  notificationTelegramChatId: '-1001234567890',
  notificationWebhookEnabled: true,
  notificationWebhookUrl: 'https://hooks.example.com/callback',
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

test('notification test request accepts only an explicit send channel', () => {
  assert.equal(parseNotificationTestChannel({ channel: 'telegram' }), 'telegram');
  assert.equal(parseNotificationTestChannel({ channel: 'webhook' }), 'webhook');
  assert.equal(parseNotificationTestChannel({ channel: 'email' }), 'email');
  assert.equal(parseNotificationTestChannel({ channel: 'imap' }), null);
  assert.equal(parseNotificationTestChannel(null), null);
  assert.equal(parseNotificationTestChannel({}), null);
  assert.equal(parseNotificationTestChannel({ channel: 'all' }), null);
  assert.equal(parseNotificationTestChannel(['webhook']), null);
});

test('a targeted notification test selects only its requested configured channel', () => {
  assert.deepEqual(getEnabledNotificationChannels(bothChannelsConfigured), ['telegram', 'webhook']);
  assert.deepEqual(getEnabledNotificationChannels(bothChannelsConfigured, 'telegram'), ['telegram']);
  assert.deepEqual(getEnabledNotificationChannels(bothChannelsConfigured, 'webhook'), ['webhook']);
  assert.deepEqual(getEnabledNotificationChannels({ ...bothChannelsConfigured, notificationWebhookEnabled: false }, 'webhook'), []);
});

test('WeCom robot URL receives the required text message payload', () => {
  const payload = buildWebhookPayload(
    'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=synthetic-key',
    'JH-ERP 测试消息',
    { event: 'test', label: '通知测试', severity: 'low', values: { sample: true } },
  );
  assert.deepEqual(payload, { msgtype: 'text', text: { content: 'JH-ERP 测试消息' } });
});

test('generic Webhook keeps its existing payload shape', () => {
  const payload = buildWebhookPayload(
    'https://hooks.example.com/callback',
    'sample message',
    { event: 'sales_created', label: '销售单创建', severity: 'medium', values: { docNo: 'SYNTHETIC-1' } },
  );
  assert.equal(payload.event, 'sales_created');
  assert.equal(payload.title, '销售单创建');
  assert.equal(payload.severity, 'medium');
  assert.equal(payload.message, 'sample message');
  assert.deepEqual(payload.data, { docNo: 'SYNTHETIC-1' });
  assert.equal(typeof payload.timestamp, 'string');
});

test('WeCom HTTP 200 succeeds only when its business errcode is zero', () => {
  const url = 'https://qyapi.weixin.qq.com/cgi-bin/webhook/send?key=synthetic-key';
  assert.equal(validateWebhookResponse(url, 200, '{"errcode":0,"errmsg":"ok"}'), null);
  assert.equal(validateWebhookResponse(url, 200, '{"errcode":93000,"errmsg":"invalid"}'), 'Webhook 返回业务错误码 93000');
  assert.equal(validateWebhookResponse(url, 200, 'not-json'), 'Webhook 返回无效响应');
  assert.equal(validateWebhookResponse(url, 502, ''), 'Webhook 返回 HTTP 502');
  assert.equal(validateWebhookResponse('https://hooks.example.com/callback', 200, 'accepted'), null);
});

test('Telegram HTTP 200 succeeds only when Bot API JSON reports ok=true', () => {
  assert.equal(validateTelegramResponse(200, '{"ok":true,"result":{"message_id":1}}'), null);
  assert.equal(validateTelegramResponse(200, '{"ok":false,"error_code":400,"description":"Bad Request"}'), 'Telegram 返回业务错误');
  assert.equal(validateTelegramResponse(200, '{"result":{}}'), 'Telegram 返回无效响应');
  assert.equal(validateTelegramResponse(200, 'not-json'), 'Telegram 返回无效响应');
  assert.equal(validateTelegramResponse(502, ''), 'Telegram 返回 HTTP 502');
});

test('platform and tenant test endpoints pass the requested channel to the sender', () => {
  const routes = [
    'src/app/api/notifications/tenant/test/route.ts',
    'src/app/api/superadmin/notifications/test/route.ts',
  ];
  for (const path of routes) {
    const source = readFileSync(path, 'utf8');
    assert.match(source, /parseNotificationTestChannel\(body\)/);
    assert.match(source, /let config = row as unknown as StoredNotificationConfig/);
    assert.match(source, /if \(channel === 'email'\)[\s\S]*?parseEmailTestConfig\(config, body\)/);
    assert.match(source, /sendTestNotification\(config, '(?:账套|平台)', channel\)/);
  }
});
