import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import {
  isLoginAttemptBusyError,
  isRetryableLoginAttemptError,
  LOGIN_ATTEMPT_TX_MAX_ATTEMPTS,
  LoginAttemptBusyError,
  loginAttemptBusyResponse,
  withLoginAttemptRetry,
} from '../src/lib/login-attempts';

const read = (p: string) => readFileSync(p, 'utf8');
const noSleep = async () => {};

test('v2.1.58 可重试错误识别：P2028/P2034/P2024、PG 40001/40P01/55P03、adapter 包装、消息', () => {
  assert.ok(isRetryableLoginAttemptError({ code: 'P2028', message: 'Transaction API error: Unable to start a transaction in the given time.' }));
  assert.ok(isRetryableLoginAttemptError({ code: 'P2034' }));
  assert.ok(isRetryableLoginAttemptError({ code: 'P2024' }));
  assert.ok(isRetryableLoginAttemptError({ code: '40001' }));
  assert.ok(isRetryableLoginAttemptError({ code: 'P2010', meta: { driverAdapterError: { cause: { originalCode: '40P01' } } } }));
  assert.ok(isRetryableLoginAttemptError({ message: 'x', cause: { code: '55P03' } }));
  assert.ok(isRetryableLoginAttemptError(new Error('Unable to start a transaction in the given time.')));
  assert.equal(isRetryableLoginAttemptError({ code: 'P2002' }), false);
  assert.equal(isRetryableLoginAttemptError(new Error('boom')), false);
  assert.equal(isRetryableLoginAttemptError(null), false);
});

test('v2.1.58 有限次重试：可重试错误在上限内成功；超过上限抛 LoginAttemptBusyError；不可重试错误立即抛出', async () => {
  let calls = 0;
  const ok = await withLoginAttemptRetry(async () => {
    calls += 1;
    if (calls < 3) throw { code: 'P2028' };
    return 'done';
  }, { sleepFn: noSleep });
  assert.equal(ok, 'done');
  assert.equal(calls, 3);

  calls = 0;
  await assert.rejects(
    withLoginAttemptRetry(async () => { calls += 1; throw { code: 'P2028' }; }, { sleepFn: noSleep }),
    (err) => isLoginAttemptBusyError(err),
  );
  assert.equal(calls, LOGIN_ATTEMPT_TX_MAX_ATTEMPTS);

  calls = 0;
  await assert.rejects(
    withLoginAttemptRetry(async () => { calls += 1; throw new Error('boom'); }, { sleepFn: noSleep }),
    /boom/,
  );
  assert.equal(calls, 1, '不可重试错误不重试');

  const waits: number[] = [];
  await assert.rejects(withLoginAttemptRetry(async () => { throw { code: '40001' }; }, { sleepFn: async (ms) => { waits.push(ms); }, random: () => 0 }));
  assert.deepEqual(waits, [100, 200], '指数退避');
});

test('v2.1.58 繁忙响应为 503 + Retry-After，不是 500', async () => {
  const res = loginAttemptBusyResponse();
  assert.equal(res.status, 503);
  assert.ok(Number(res.headers.get('Retry-After')) > 0);
  assert.equal((await res.json()).busy, true);
  assert.ok(new LoginAttemptBusyError() instanceof Error);
});

test('v2.1.58 计数事务设置 maxWait/timeout 并包在重试里；所有调用点把繁忙映射为 503', () => {
  const lib = read('src/lib/login-attempts.ts');
  assert.match(lib, /withLoginAttemptRetry\(\(\) => publicPrisma\.\$transaction\(/);
  assert.match(lib, /\{ maxWait: LOGIN_ATTEMPT_TX_MAX_WAIT_MS, timeout: LOGIN_ATTEMPT_TX_TIMEOUT_MS \}/);
  // advisory lock + FOR UPDATE 的原子计数保持不变
  assert.match(lib, /pg_advisory_xact_lock\(hashtextextended/);
  assert.match(lib, /FOR UPDATE/);
  for (const file of ['src/lib/sensitive-credential-guard.ts', 'src/app/api/auth/login/route.ts', 'src/app/api/auth/desktop-unlock/route.ts', 'src/lib/superadmin-reauth.ts', 'src/app/api/tenants/register/route.ts']) {
    const src = read(file);
    // v2.1.92：部分调用点把 503 响应再包 withNoStore，繁忙映射语义不变
    assert.match(src, /isLoginAttemptBusyError\([a-z]+\)\) return (?:withNoStore\()?loginAttemptBusyResponse\(\)/, file);
  }
});
