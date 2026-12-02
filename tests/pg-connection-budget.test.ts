import assert from 'node:assert/strict';
import test from 'node:test';
import {
  createPgConnectionBudget,
  getPgPoolMax,
  PG_CONNECTION_BUDGET_CANCELLED,
  PG_CONNECTION_BUDGET_TIMEOUT,
} from '../src/lib/pg-connection-budget';

// v2.0.7：等待超时计时器在生产中 unref()，不阻止进程退出；测试里若没有其他句柄，
// Node 22 会在计时器触发前判定事件循环已空并取消后续用例（cancelled 不计入 fail，易被忽视）。
// 用一个 ref 的保活计时器让超时用例真正执行完。
const keepEventLoopAlive = setInterval(() => {}, 1_000);
test.after(() => clearInterval(keepEventLoopAlive));

test('PG connection budget never grants more permits than its limit and hands permits off FIFO', async () => {
  const budget = createPgConnectionBudget(2);
  const first = await budget.acquire().promise;
  const second = await budget.acquire().promise;
  const thirdRequest = budget.acquire();
  const fourthRequest = budget.acquire();
  const granted: number[] = [];
  const thirdPromise = thirdRequest.promise.then((lease) => {
    granted.push(3);
    return lease;
  });
  const fourthPromise = fourthRequest.promise.then((lease) => {
    granted.push(4);
    return lease;
  });

  assert.equal(budget.activeCount, 2);
  assert.equal(budget.waitingCount, 2);
  first.release();
  const third = await thirdPromise;
  assert.deepEqual(granted, [3]);
  assert.equal(budget.activeCount, 2);
  second.release();
  const fourth = await fourthPromise;
  assert.deepEqual(granted, [3, 4]);
  assert.equal(budget.activeCount, 2);

  third.release();
  fourth.release();
  assert.equal(budget.activeCount, 0);
  assert.equal(budget.waitingCount, 0);
});

test('cancelled PG connection waiters are removed and do not consume a permit', async () => {
  const budget = createPgConnectionBudget(1);
  const active = await budget.acquire().promise;
  const waiting = budget.acquire();
  const rejected = assert.rejects(waiting.promise, (error: NodeJS.ErrnoException) =>
    error.code === PG_CONNECTION_BUDGET_CANCELLED && /cancelled/.test(error.message));

  waiting.cancel();
  await rejected;
  assert.equal(budget.waitingCount, 0);
  active.release();
  assert.equal(budget.activeCount, 0);

  const next = await budget.acquire().promise;
  assert.equal(budget.activeCount, 1);
  next.release();
  assert.equal(budget.activeCount, 0);
});

test('timed out waiters are removed and FIFO successors can still acquire permits', async () => {
  const budget = createPgConnectionBudget(1, 100);
  const active = await budget.acquire().promise;
  const timedOut = budget.acquire();
  const successor = budget.acquire();
  const rejection = assert.rejects(timedOut.promise, (error: NodeJS.ErrnoException) =>
    error.code === PG_CONNECTION_BUDGET_TIMEOUT && /100ms/.test(error.message));

  await rejection;
  assert.equal(budget.waitingCount, 1);
  active.release();
  const granted = await successor.promise;
  assert.equal(budget.activeCount, 1);
  granted.release();
  assert.equal(budget.activeCount, 0);
  assert.equal(budget.waitingCount, 0);
});

test('PG connection wait timeout injection enforces the documented range', () => {
  for (const value of [99, 20000, 1.5, Number.NaN]) {
    assert.throws(() => createPgConnectionBudget(1, value), /PG_CONNECTION_WAIT_TIMEOUT_MS.*100.*19999/);
  }
  assert.doesNotThrow(() => createPgConnectionBudget(1, 100));
  assert.doesNotThrow(() => createPgConnectionBudget(1, 19999));
});

test('PG connection budget rejects invalid limits and releases each lease at most once', async () => {
  assert.throws(() => createPgConnectionBudget(0), /positive integer/);
  assert.throws(() => createPgConnectionBudget(1.5), /positive integer/);

  const budget = createPgConnectionBudget(1);
  const lease = await budget.acquire().promise;
  lease.release();
  lease.release();
  assert.equal(budget.activeCount, 0);
});

test('per-schema pool maxima reserve tenant capacity under small process budgets', () => {
  assert.deepEqual([getPgPoolMax('public', 1), getPgPoolMax('tenant', 1)], [1, 1]);
  assert.deepEqual([getPgPoolMax('public', 2), getPgPoolMax('tenant', 2)], [1, 1]);
  assert.deepEqual([getPgPoolMax('public', 3), getPgPoolMax('tenant', 3)], [1, 2]);
  assert.deepEqual([getPgPoolMax('public', 4), getPgPoolMax('tenant', 4)], [2, 2]);
  assert.deepEqual([getPgPoolMax('public', 40), getPgPoolMax('tenant', 40)], [10, 5]);
  assert.throws(() => getPgPoolMax('tenant', 0), /positive integer/);
});
