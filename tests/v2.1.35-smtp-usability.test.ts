import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  classifySmtpFailure,
  isEmailNotificationConfigured,
  parseEmailTestConfig,
  parseNotificationConfigPatch,
  sendTestNotification,
  type StoredNotificationConfig,
} from '../src/lib/notifications';
import { createSmtpPinnedLookup, isPublicSmtpAddress, resolvePublicSmtpAddresses, resolveSmtpSender, sendSmtpNotification, smtpTlsModeMismatch } from '../src/lib/notification-mail';

function config(overrides: Partial<StoredNotificationConfig> = {}): StoredNotificationConfig {
  return {
    notificationTelegramEnabled: false, notificationTelegramToken: null, notificationTelegramChatId: null,
    notificationWebhookEnabled: false, notificationWebhookUrl: null,
    notificationEmailEnabled: true, notificationSmtpHost: 'smtp.qq.com', notificationSmtpPort: 465, notificationSmtpSecure: true,
    notificationSmtpUsername: 'owner@qq.com', notificationSmtpPassword: 'synthetic-auth-code',
    notificationEmailFrom: null, notificationEmailTo: 'boss@foxmail.com', notificationEvents: {},
    ...overrides,
  };
}

test('sender is optional: blank sender falls back to an email-shaped SMTP username', () => {
  assert.equal(resolveSmtpSender({ notificationEmailFrom: null, notificationSmtpUsername: 'owner@qq.com' }), 'owner@qq.com');
  assert.equal(resolveSmtpSender({ notificationEmailFrom: ' alerts@corp.test ', notificationSmtpUsername: 'owner@qq.com' }), 'alerts@corp.test');
  assert.equal(resolveSmtpSender({ notificationEmailFrom: null, notificationSmtpUsername: 'apikey' }), null);
  assert.equal(resolveSmtpSender({ notificationEmailFrom: null, notificationSmtpUsername: null }), null);
  assert.equal(isEmailNotificationConfigured(config()), true);
  assert.equal(isEmailNotificationConfigured(config({ notificationSmtpUsername: 'apikey' })), false);
});

test('saving without sender succeeds when username is an email; non-email username still needs a sender', () => {
  const ok = parseNotificationConfigPatch(config({ notificationEmailEnabled: false }), {
    emailEnabled: true, smtpHost: 'smtp.qq.com', smtpPort: 465, smtpSecure: true,
    smtpUsername: 'owner@qq.com', smtpPassword: 'synthetic-auth-code', emailFrom: '', emailTo: 'boss@foxmail.com',
  });
  assert.equal(ok.ok, true);
  if (ok.ok) assert.equal(ok.data.notificationEmailFrom, null);
  const missing = parseNotificationConfigPatch(config({ notificationEmailEnabled: false }), {
    emailEnabled: true, smtpHost: 'smtp.sendgrid.net', smtpPort: 465, smtpSecure: true,
    smtpUsername: 'apikey', smtpPassword: 'synthetic', emailFrom: '', emailTo: 'boss@foxmail.com',
  });
  assert.deepEqual(missing, { ok: false, error: '用户名不是邮箱地址时，请填写发件人' });
});

test('well-known ports must match the TLS mode on save and on test (587 + implicit TLS was the field failure)', () => {
  assert.match(smtpTlsModeMismatch(587, true) || '', /STARTTLS/);
  assert.match(smtpTlsModeMismatch(25, true) || '', /STARTTLS/);
  assert.match(smtpTlsModeMismatch(465, false) || '', /SSL\/TLS/);
  assert.equal(smtpTlsModeMismatch(465, true), null);
  assert.equal(smtpTlsModeMismatch(587, false), null);
  assert.match(smtpTlsModeMismatch(2525, true) || '', /STARTTLS/);
  assert.equal(smtpTlsModeMismatch(2525, false), null);
  assert.match(smtpTlsModeMismatch(994, true) || '', /仅允许 25、2525、465 或 587/);

  const saved = parseNotificationConfigPatch(config({ notificationEmailEnabled: false }), {
    emailEnabled: true, smtpHost: 'smtp.qq.com', smtpPort: 587, smtpSecure: true,
    smtpUsername: 'owner@qq.com', smtpPassword: 'synthetic-auth-code', emailTo: 'boss@foxmail.com',
  });
  assert.equal(saved.ok, false);
  if (!saved.ok) assert.match(saved.error, /端口 587 的加密方式需选择「STARTTLS」/);

  const tested = parseEmailTestConfig(config(), { smtpPort: 587, smtpSecure: true });
  assert.equal(tested.ok, false);
  if (!tested.ok) assert.match(tested.error, /端口 587 的加密方式需选择「STARTTLS」/);
  assert.equal(isEmailNotificationConfigured(config({ notificationSmtpPort: 587 })), false);
});

test('sender rejects a mismatched TLS mode before opening any connection and reports the reason', async () => {
  let opened = false;
  const result = await sendTestNotification(config({ notificationSmtpPort: 587, notificationSmtpSecure: true }), '账套', 'email', async (settings, subject, text) => {
    await sendSmtpNotification(settings, subject, text, () => { opened = true; return { sendMail: async () => undefined, close: () => undefined }; });
  });
  assert.equal(opened, false);
  assert.equal(result.sent, 0);
  assert.match(result.errors.join(''), /端口 587 的加密方式需选择「STARTTLS」/);
});

test('blank sender is sent as the login account with a display name', async () => {
  let from: unknown;
  // 注入可控 DNS：单测不依赖外网解析，沙箱/离线环境也能稳定跑（生产仍用真实 lookup）
  const resolver = async () => [{ address: '8.8.8.8', family: 4 }];
  await sendSmtpNotification(config(), 'subject', 'body', () => ({ sendMail: async (m) => { from = m.from; }, close: () => undefined }), resolver);
  assert.deepEqual(from, { name: '嘉恒进销存', address: 'owner@qq.com' });
});

test('real-world SMTP faults map to actionable, non-leaking hints', () => {
  // nodemailer 10 against smtp.qq.com, observed on 2026-12-09:
  const wrongVersion = classifySmtpFailure({ code: 'ESOCKET', command: 'CONN', message: 'A0B3:error:0A00010B:SSL routines:tls_validate_record_header:wrong version number' });
  assert.match(wrongVersion, /加密方式与端口不匹配/);
  assert.doesNotMatch(wrongVersion, /0A00010B/);
  assert.match(classifySmtpFailure({ code: 'ECONNECTION', command: 'CONN', message: 'Connection closed unexpectedly' }), /加密方式与端口不匹配/);
  assert.match(classifySmtpFailure({ code: 'EAUTH', responseCode: 535, command: 'AUTH PLAIN', message: '535 Login fail' }), /授权码/);
  const fromRejected = classifySmtpFailure({ code: 'EENVELOPE', responseCode: 501, command: 'MAIL FROM', message: 'mail from address must be same as authorization user' });
  assert.match(fromRejected, /发件人地址被拒绝（SMTP 501）/);
  assert.doesNotMatch(fromRejected, /authorization user/);
  assert.match(classifySmtpFailure({ code: 'EENVELOPE', responseCode: 550, command: 'RCPT TO', message: 'x' }), /收件人地址被拒绝/);
});

test('test routes no longer answer channel failures with a gateway status that proxies may rewrite', () => {
  for (const path of ['src/app/api/notifications/tenant/test/route.ts', 'src/app/api/superadmin/notifications/test/route.ts']) {
    const route = readFileSync(path, 'utf8');
    assert.doesNotMatch(route, /status: 50[24]/);
    assert.doesNotMatch(route, /: 502 \}/);
  }
  const panel = readFileSync('src/components/notifications/NotificationCenterPanel.tsx', 'utf8');
  assert.match(panel, /测试失败（HTTP \$\{r\.status\}）/);
  assert.match(panel, /role="tablist"/);
  assert.match(panel, /port === 587 \|\| port === 2525 \|\| port === 25/);
  assert.doesNotMatch(panel, /style=\{/);
});


test('SMTP accepts only public IPs and rejects reserved, private, metadata, and internal targets', async () => {
  for (const ip of ['127.0.0.1', '10.0.0.1', '169.254.169.254', '192.168.1.2', '100.64.0.1', '240.0.0.1', '::1', 'fe80::1', 'fc00::1', '2001:db8::1', '::ffff:127.0.0.1']) {
    assert.equal(isPublicSmtpAddress(ip), false, ip);
    await assert.rejects(resolvePublicSmtpAddresses(ip));
  }
  for (const host of ['localhost', 'smtp.local', 'x.internal', 'x.test', 'x.invalid']) await assert.rejects(resolvePublicSmtpAddresses(host));
  assert.equal(isPublicSmtpAddress('8.8.8.8'), true);
  assert.equal(isPublicSmtpAddress('2606:4700:4700::1111'), true);
});

test('SMTP DNS validation rejects mixed answers and pins validated addresses', async () => {
  await assert.rejects(resolvePublicSmtpAddresses('smtp.example.com', async () => [{ address: '8.8.8.8', family: 4 }, { address: '10.0.0.7', family: 4 }]));
  const records = [{ address: '8.8.8.8', family: 4 }, { address: '2606:4700:4700::1111', family: 6 }];
  const result = await resolvePublicSmtpAddresses('smtp.example.com', async () => records);
  assert.deepEqual(result, records);
  const lookup = createSmtpPinnedLookup(result) as unknown as (host: string, options: { all?: boolean; family?: number }, cb: (...args: unknown[]) => void) => void;
  let args: unknown[] = [];
  lookup('smtp.example.com', {}, (...values) => { args = values; });
  assert.deepEqual(args, [null, '8.8.8.8', 4]);
  lookup('smtp.example.com', { all: true }, (...values) => { args = values; });
  assert.deepEqual(args, [null, records]);
  lookup('smtp.example.com', { family: 6 }, (...values) => { args = values; });
  assert.deepEqual(args, [null, records[1].address, 6]);
});

test('SMTP port allowlist is enforced on save and temporary-test parsing', () => {
  for (const port of [1, 994, 65535]) {
    assert.equal(parseNotificationConfigPatch(config({ notificationEmailEnabled: false }), { emailEnabled: true, smtpPort: port, smtpHost: 'smtp.qq.com', emailTo: 'to@example.com' }).ok, false);
    assert.equal(parseEmailTestConfig(config(), { smtpPort: port }).ok, false);
  }
  for (const port of [25, 2525, 465, 587]) assert.equal(parseEmailTestConfig(config(), { smtpPort: port, smtpSecure: port === 465 }).ok, true);
});

test('platform SMTP settings validate DNS before persistence and test sends still reject private targets', async () => {
  const platformRoute = readFileSync('src/app/api/superadmin/notifications/route.ts', 'utf8');
  const dnsCheckIndex = platformRoute.indexOf('await validateSmtpDns(effectiveSmtpHost)');
  const saveIndex = platformRoute.indexOf('publicPrisma.platformSetting.update');
  assert.ok(dnsCheckIndex > 0 && saveIndex > dnsCheckIndex);
  // v2.1.92：平台通知路由统一 noStoreJson（清单 7.7/8.9），状态码与响应体未变
  assert.match(platformRoute, /if \(dnsError\) return noStoreJson\(\{ error: dnsError \}, \{ status: 400 \}\)/);

  const superAdminTestRoute = readFileSync('src/app/api/superadmin/notifications/test/route.ts', 'utf8');
  assert.match(superAdminTestRoute, /sendTestNotification\(config, '平台', channel\)/);
  const tenantTestRoute = readFileSync('src/app/api/notifications/tenant/test/route.ts', 'utf8');
  assert.match(tenantTestRoute, /validateSmtpDns\(config\.notificationSmtpHost!/);

  const result = await sendTestNotification(config({ notificationSmtpHost: '127.0.0.1' }), '平台', 'email');
  assert.equal(result.sent, 0);
  assert.match(result.errors.join(''), /不是公网地址，已阻止连接/);
});
