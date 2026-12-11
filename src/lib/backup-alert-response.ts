import type { NotificationDispatchResult } from './notifications';

export type BackupAlertHttpResult =
  | { status: 202; body: { ok: true } }
  | { status: 202; body: { ok: true; skipped: true; reason: 'event_disabled' } }
  | { status: 502; body: { error: string } };

/** Map notification delivery outcomes without treating an explicitly disabled event as a transport failure. */
export function buildBackupAlertHttpResult(delivery: NotificationDispatchResult): BackupAlertHttpResult {
  if (delivery.skipped && delivery.skipReason === 'event_disabled') {
    return { status: 202, body: { ok: true, skipped: true, reason: 'event_disabled' } };
  }
  if (delivery.sent === 0) {
    return { status: 502, body: { error: '告警未送达：请检查平台通知渠道和事件开关' } };
  }
  return { status: 202, body: { ok: true } };
}
