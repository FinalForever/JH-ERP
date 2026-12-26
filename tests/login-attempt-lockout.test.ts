import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { nextLoginAttemptFailureState } from '../src/lib/login-attempts';

const root = process.cwd();
const read = (path: string) => readFileSync(`${root}/${path}`, 'utf8');

test('failed-attempt state reaches the threshold once and creates a fixed lock window', () => {
  const now = new Date('2026-12-01T12:00:00.000Z');
  let state = { failCount: 0, lockedUntil: null as Date | null, windowStart: now };
  for (let attempt = 1; attempt < 5; attempt += 1) {
    const next = nextLoginAttemptFailureState(state, now, 5, 15);
    assert.equal(next.failCount, attempt);
    assert.equal(next.locked, false);
    assert.equal(next.lockedUntil, null);
    state = next;
  }
  const locked = nextLoginAttemptFailureState(state, now, 5, 15);
  assert.equal(locked.failCount, 5);
  assert.equal(locked.locked, true);
  assert.equal(locked.lockedUntil?.toISOString(), '2026-12-01T12:15:00.000Z');
});

test('a request already in flight cannot clear or shorten a live lock', () => {
  const now = new Date('2026-12-01T12:05:00.000Z');
  const lockedUntil = new Date('2026-12-01T12:15:00.000Z');
  const windowStart = new Date('2026-12-01T12:00:00.000Z');
  const next = nextLoginAttemptFailureState({ failCount: 5, lockedUntil, windowStart }, now, 5, 15);
  assert.deepEqual(next, { failCount: 5, lockedUntil, windowStart, locked: true, changed: false });
});

test('the first failure after a lock expires starts a fresh window', () => {
  const now = new Date('2026-12-01T12:16:00.000Z');
  const next = nextLoginAttemptFailureState(
    { failCount: 10, lockedUntil: new Date('2026-12-01T12:15:00.000Z'), windowStart: new Date('2026-12-01T12:00:00.000Z') },
    now,
    10,
    15,
  );
  assert.equal(next.failCount, 1);
  assert.equal(next.locked, false);
  assert.equal(next.lockedUntil, null);
});

test('login and invitation failures share one PostgreSQL row-lock transaction', () => {
  const helper = read('src/lib/login-attempts.ts');
  assert.match(helper, /publicPrisma\.\$transaction\(async \(tx\)/);
  assert.match(helper, /pg_advisory_xact_lock\(hashtextextended\(\$\{key\}, 0\)\)/);
  assert.ok(helper.indexOf('pg_advisory_xact_lock') < helper.indexOf('tx.loginAttempt.upsert'));
  assert.match(helper, /SELECT "fail_count", "locked_until"[\s\S]*FOR UPDATE/);
  assert.match(read('src/lib/auth.ts'), /recordLoginAttemptFailure\(key, lockThresholdForKey\(key\), LOCK_MINUTES, LOCK_WINDOW_MINUTES\)/);
  assert.match(read('src/lib/registration-invite.ts'), /recordLoginAttemptFailure\(key, INVITE_FAIL_LIMIT, INVITE_LOCK_MINUTES, INVITE_LOCK_MINUTES\)/);
  assert.doesNotMatch(read('src/lib/auth.ts'), /existing\.failCount \+ 1/);
  assert.doesNotMatch(read('src/lib/registration-invite.ts'), /existing\.failCount \+ 1/);
});

test('deployment backfills only NULL login window starts before public schema sync', () => {
  const backfill = read('scripts/backfill-login-attempt-window-start.mjs');
  assert.match(backfill, /information_schema\.tables/);
  assert.match(backfill, /information_schema\.columns/);
  assert.match(backfill, /UPDATE public\.login_attempts[\s\S]*WHERE window_start IS NULL/);
  assert.match(backfill, /tableExists \|\| !columnExists/);
  const entrypoint = read('docker-entrypoint.sh');
  assert.match(entrypoint, /SERVICE_MODE.*provisioner.*ERP_SCHEMA_PROVISIONER_URL/s);
  assert.ok(entrypoint.indexOf('backfill-login-attempt-window-start.mjs') < entrypoint.indexOf('node ./node_modules/prisma/build/index.js db push'));
});
