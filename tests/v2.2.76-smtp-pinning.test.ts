import assert from 'node:assert/strict';
import { isIP } from 'node:net';
import test from 'node:test';
import { sendSmtpNotification, type NotificationMailConfig } from '../src/lib/notification-mail';

type CapturedOptions = {
  host: string;
  port: number;
  secure: boolean;
  requireTLS: boolean;
  connectionTimeout: number;
  greetingTimeout: number;
  socketTimeout: number;
  tls: { rejectUnauthorized: boolean; servername?: string };
  auth?: { user: string; pass: string };
  lookup?: unknown;
};

type CapturedMessage = { from: { name: string; address: string }; to: string[]; subject: string; text: string };

function config(overrides: Partial<NotificationMailConfig> = {}): NotificationMailConfig {
  return {
    notificationSmtpHost: 'smtp.example.com',
    notificationSmtpPort: 587,
    notificationSmtpSecure: false,
    notificationSmtpUsername: 'owner@example.com',
    notificationSmtpPassword: 'synthetic-password',
    notificationEmailFrom: 'owner@example.com',
    notificationEmailTo: 'ops@example.com',
    ...overrides,
  };
}

function connectRefused(): Error {
  return Object.assign(new Error('connect ECONNREFUSED'), {
    code: 'ESOCKET',
    originalCode: 'ECONNREFUSED',
    command: 'CONN',
  });
}

test('v2.2.76 SMTP pinning: a domain host connects to the validated public IP with TLS servername and no lookup option', async () => {
  let resolverCalls = 0;
  const captured: CapturedOptions[] = [];
  const sent: CapturedMessage[] = [];
  let closes = 0;
  await sendSmtpNotification(
    config(),
    '测试主题',
    '正文',
    (options) => {
      captured.push(options as unknown as CapturedOptions);
      return {
        sendMail: async (message) => { sent.push(message as unknown as CapturedMessage); },
        close: () => { closes += 1; },
      };
    },
    async () => {
      resolverCalls += 1;
      return [{ address: '93.184.216.34', family: 4 }];
    },
  );

  assert.equal(resolverCalls, 1, '每次发送只解析一次 DNS');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].host, '93.184.216.34', '传给 nodemailer 的 host 必须是已验证的公网 IP，不能再是域名');
  assert.equal(isIP(captured[0].host), 4);
  assert.deepEqual(captured[0].tls, { rejectUnauthorized: true, servername: 'smtp.example.com' });
  assert.equal('lookup' in captured[0], false, 'nodemailer 忽略顶层 lookup，不能保留误导性的死参数');
  assert.equal(captured[0].port, 587);
  assert.equal(captured[0].secure, false);
  assert.equal(captured[0].requireTLS, true);
  assert.equal(captured[0].connectionTimeout, 8000);
  assert.equal(captured[0].greetingTimeout, 8000);
  assert.equal(captured[0].socketTimeout, 8000);
  assert.deepEqual(captured[0].auth, { user: 'owner@example.com', pass: 'synthetic-password' });
  assert.equal(sent.length, 1);
  assert.deepEqual(sent[0], {
    from: { name: '嘉恒进销存', address: 'owner@example.com' },
    to: ['ops@example.com'],
    subject: '测试主题',
    text: '正文',
  });
  assert.equal(closes, 1);
});

test('v2.2.76 SMTP pinning: port 465 implicit TLS pins the IP and still verifies the certificate against the domain', async () => {
  const captured: CapturedOptions[] = [];
  await sendSmtpNotification(
    config({ notificationSmtpPort: 465, notificationSmtpSecure: true }),
    'subject',
    'body',
    (options) => {
      captured.push(options as unknown as CapturedOptions);
      return { sendMail: async () => undefined, close: () => undefined };
    },
    async () => [{ address: '2606:4700:4700::1111', family: 6 }],
  );

  assert.equal(captured.length, 1);
  assert.equal(captured[0].host, '2606:4700:4700::1111');
  assert.equal(captured[0].secure, true);
  assert.equal(captured[0].requireTLS, false);
  assert.equal(captured[0].port, 465);
  assert.deepEqual(captured[0].tls, { rejectUnauthorized: true, servername: 'smtp.example.com' });
  assert.equal('lookup' in captured[0], false);
});

test('v2.2.76 SMTP pinning: a public IP literal host is used as-is and never gets an invalid tls.servername', async () => {
  let resolverCalls = 0;
  const captured: CapturedOptions[] = [];
  await sendSmtpNotification(
    config({ notificationSmtpHost: '8.8.8.8', notificationSmtpPort: 465, notificationSmtpSecure: true }),
    'subject',
    'body',
    (options) => {
      captured.push(options as unknown as CapturedOptions);
      return { sendMail: async () => undefined, close: () => undefined };
    },
    async () => {
      resolverCalls += 1;
      return [];
    },
  );

  assert.equal(resolverCalls, 0, 'IP 字面量不触发 DNS 解析');
  assert.equal(captured.length, 1);
  assert.equal(captured[0].host, '8.8.8.8');
  assert.deepEqual(captured[0].tls, { rejectUnauthorized: true });
  assert.equal('servername' in captured[0].tls, false);
  assert.equal('lookup' in captured[0], false);
});

test('v2.2.76 SMTP pinning: an IPv6 literal in brackets is normalized and sent as a literal without tls.servername', async () => {
  const captured: CapturedOptions[] = [];
  await sendSmtpNotification(
    config({ notificationSmtpHost: '[2606:4700:4700::1111]' }),
    'subject',
    'body',
    (options) => {
      captured.push(options as unknown as CapturedOptions);
      return { sendMail: async () => undefined, close: () => undefined };
    },
    async () => [],
  );

  assert.equal(captured.length, 1);
  assert.equal(captured[0].host, '2606:4700:4700::1111');
  assert.equal(isIP(captured[0].host), 6);
  assert.deepEqual(captured[0].tls, { rejectUnauthorized: true });
  assert.equal('servername' in captured[0].tls, false);
});

test('v2.2.76 SMTP pinning: multiple validated addresses are tried in resolver order after connect-phase failures', async () => {
  const attempts: CapturedOptions[] = [];
  const closed: string[] = [];
  let resolverCalls = 0;
  const failures = [
    connectRefused(),
    Object.assign(new Error('Connection timeout'), { code: 'ETIMEDOUT', timeoutType: 'CONNECT_TIMEOUT', command: 'CONN' }),
    Object.assign(new Error('Error initiating TLS'), { code: 'ETLS', command: 'CONN' }),
  ];
  let mailSent = 0;
  await sendSmtpNotification(
    config(),
    'subject',
    'body',
    (options) => {
      const captured = options as unknown as CapturedOptions;
      attempts.push(captured);
      return {
        sendMail: async () => {
          if (attempts.length <= failures.length) throw failures[attempts.length - 1];
          mailSent += 1;
        },
        close: () => { closed.push(captured.host); },
      };
    },
    async () => {
      resolverCalls += 1;
      return [
        { address: '93.184.216.34', family: 4 },
        { address: '2606:4700:4700::1111', family: 6 },
        { address: '8.8.4.4', family: 4 },
        { address: '1.1.1.1', family: 4 },
      ];
    },
  );

  assert.equal(resolverCalls, 1, '多 IP 重试过程中不重新解析 DNS，始终只用第一次校验过的地址');
  assert.deepEqual(attempts.map((entry) => entry.host), ['93.184.216.34', '2606:4700:4700::1111', '8.8.4.4', '1.1.1.1']);
  for (const entry of attempts) {
    assert.deepEqual(entry.tls, { rejectUnauthorized: true, servername: 'smtp.example.com' });
    assert.equal('lookup' in entry, false);
  }
  assert.deepEqual(closed, attempts.map((entry) => entry.host), '每次尝试的 transport 都要关闭');
  assert.equal(mailSent, 1, '只有最后一个地址成功投递一次');
});

test('v2.2.76 SMTP pinning: authentication and envelope errors are not retried on another address', async () => {
  let factoryCalls = 0;
  let closes = 0;
  const authError = Object.assign(new Error('Invalid login: 535 Authentication failed'), {
    code: 'EAUTH',
    command: 'AUTH PLAIN',
    responseCode: 535,
    response: '535 Authentication failed',
  });
  await assert.rejects(
    sendSmtpNotification(
      config(),
      'subject',
      'body',
      () => {
        factoryCalls += 1;
        return {
          sendMail: async () => { throw authError; },
          close: () => { closes += 1; },
        };
      },
      async () => [{ address: '93.184.216.34', family: 4 }, { address: '8.8.4.4', family: 4 }],
    ),
    (error: unknown) => error === authError,
  );
  assert.equal(factoryCalls, 1, 'SMTP 会话已推进后的错误不换 IP 重试');
  assert.equal(closes, 1);
});

test('v2.2.76 SMTP pinning: socket timeouts after the session started are not retried (no duplicate mail)', async () => {
  let factoryCalls = 0;
  const timeoutDuringData = Object.assign(new Error('Timeout'), {
    code: 'ETIMEDOUT',
    timeoutType: 'SOCKET_TIMEOUT',
    command: 'CONN',
  });
  await assert.rejects(
    sendSmtpNotification(
      config(),
      'subject',
      'body',
      () => {
        factoryCalls += 1;
        return {
          sendMail: async () => { throw timeoutDuringData; },
          close: () => undefined,
        };
      },
      async () => [{ address: '93.184.216.34', family: 4 }, { address: '8.8.4.4', family: 4 }],
    ),
    (error: unknown) => error === timeoutDuringData,
  );
  assert.equal(factoryCalls, 1, '可能已进入 DATA 的超时不重试，避免重复发信');
});

test('v2.2.76 SMTP pinning: a server response (421 closing) is not treated as a connect failure', async () => {
  let factoryCalls = 0;
  const closing = Object.assign(new Error('Server closed the connection: 421 closing'), {
    code: 'ECONNECTION',
    command: 'CONN',
    responseCode: 421,
    response: '421 4.7.0 closing',
  });
  await assert.rejects(
    sendSmtpNotification(
      config(),
      'subject',
      'body',
      () => {
        factoryCalls += 1;
        return {
          sendMail: async () => { throw closing; },
          close: () => undefined,
        };
      },
      async () => [{ address: '93.184.216.34', family: 4 }, { address: '8.8.4.4', family: 4 }],
    ),
    (error: unknown) => error === closing,
  );
  assert.equal(factoryCalls, 1, '服务器已经应答的错误不换 IP 重试');
});

test('v2.2.76 SMTP pinning: when every address fails at connect phase, the last error is thrown after trying all', async () => {
  const attempted: string[] = [];
  let closes = 0;
  const errors = [connectRefused(), Object.assign(new Error('connect EHOSTUNREACH'), { code: 'ESOCKET', originalCode: 'EHOSTUNREACH', command: 'CONN' })];
  await assert.rejects(
    sendSmtpNotification(
      config(),
      'subject',
      'body',
      (options) => {
        const host = (options as unknown as CapturedOptions).host;
        attempted.push(host);
        const error = errors[attempted.length - 1];
        return {
          sendMail: async () => { throw error; },
          close: () => { closes += 1; },
        };
      },
      async () => [{ address: '93.184.216.34', family: 4 }, { address: '8.8.4.4', family: 4 }],
    ),
    (error: unknown) => error === errors[1],
  );
  assert.deepEqual(attempted, ['93.184.216.34', '8.8.4.4']);
  assert.equal(closes, 2);
});

test('v2.2.76 SMTP pinning: a mixed public/private DNS answer is rejected before any transport is created', async () => {
  let factoryCalls = 0;
  await assert.rejects(
    sendSmtpNotification(
      config(),
      'subject',
      'body',
      () => {
        factoryCalls += 1;
        return { sendMail: async () => undefined, close: () => undefined };
      },
      async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
    ),
    /非公网地址/,
  );
  assert.equal(factoryCalls, 0);
});
