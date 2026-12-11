import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { buildBackupAlertHttpResult } from '../src/lib/backup-alert-response';

const notDelivered = { error: '告警未送达：请检查平台通知渠道和事件开关' };

test('an explicitly disabled backup event is accepted and marked as intentionally skipped', () => {
  assert.deepEqual(
    buildBackupAlertHttpResult({ sent: 0, skipped: true, skipReason: 'event_disabled' }),
    { status: 202, body: { ok: true, skipped: true, reason: 'event_disabled' } },
  );
  const route = readFileSync('src/app/api/internal/backup-alert/route.ts', 'utf8');
  assert.match(route, /buildBackupAlertHttpResult\(delivery\)/);
});

test('missing configuration and no enabled channels remain delivery failures', () => {
  assert.deepEqual(
    buildBackupAlertHttpResult({ sent: 0, skipped: true, skipReason: 'missing_config' }),
    { status: 502, body: notDelivered },
  );
  assert.deepEqual(
    buildBackupAlertHttpResult({ sent: 0, skipped: true, skipReason: 'no_channels' }),
    { status: 502, body: notDelivered },
  );
});

test('channel send failures remain 502 while any successful channel returns 202', () => {
  assert.deepEqual(
    buildBackupAlertHttpResult({ sent: 0, skipped: false }),
    { status: 502, body: notDelivered },
  );
  assert.deepEqual(
    buildBackupAlertHttpResult({ sent: 1, skipped: false }),
    { status: 202, body: { ok: true } },
  );
});
