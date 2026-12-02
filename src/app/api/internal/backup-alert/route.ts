import { NextRequest, NextResponse } from 'next/server';
import { dispatchPlatformNotification } from '@/lib/notifications';
import { verifyBackupAlertSignature } from '@/lib/backup-alert-signature';
import { publicPrisma } from '@/lib/prisma';

const noStore = { 'Cache-Control': 'no-store' };

export async function POST(request: NextRequest) {
  const secret = process.env.BACKUP_ALERT_SECRET || '';
  const contentLength = Number(request.headers.get('content-length'));
  if (secret.length < 32 || !Number.isInteger(contentLength) || contentLength < 1 || contentLength > 4096) {
    return NextResponse.json({ error: '备份告警入口未配置或请求过大' }, { status: 503, headers: noStore });
  }
  const body = await request.text();
  const timestamp = request.headers.get('x-jh-backup-timestamp');
  const nonce = request.headers.get('x-jh-backup-nonce');
  const signature = request.headers.get('x-jh-backup-signature');
  const valid = await verifyBackupAlertSignature({ secret, timestamp, nonce, signature, body });
  if (!valid || !nonce) return NextResponse.json({ error: '备份告警请求签名无效或已过期' }, { status: 401, headers: noStore });

  let input: unknown;
  try { input = JSON.parse(body); } catch { return NextResponse.json({ error: '备份告警内容格式无效' }, { status: 400, headers: noStore }); }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return NextResponse.json({ error: '备份告警内容格式无效' }, { status: 400, headers: noStore });
  const data = input as Record<string, unknown>;
  if ((data.event !== 'backup_failed' && data.event !== 'backup_sync_failed' && data.event !== 'disk_low') ||
      typeof data.detail !== 'string' || data.detail.length > 1000 || typeof data.runId !== 'string' || data.runId.length > 100) {
    return NextResponse.json({ error: '备份告警事件字段无效' }, { status: 400, headers: noStore });
  }
  if (data.event === 'disk_low' && (
    typeof data.mountPoint !== 'string' || data.mountPoint.length < 1 || data.mountPoint.length > 120 || /[\u0000-\u001f\u007f]/.test(data.mountPoint) ||
    !Number.isSafeInteger(data.availableKb) || Number(data.availableKb) < 0 ||
    !Number.isInteger(data.usedPercent) || Number(data.usedPercent) < 0 || Number(data.usedPercent) > 100 ||
    !Number.isInteger(data.thresholdPercent) || Number(data.thresholdPercent) < 1 || Number(data.thresholdPercent) > 99 ||
    Number(data.usedPercent) < Number(data.thresholdPercent)
  )) {
    return NextResponse.json({ error: '低磁盘告警字段无效' }, { status: 400, headers: noStore });
  }
  const detail = data.detail.replace(/[\u0000-\u001f\u007f]/g, ' ').slice(0, 500);
  const now = new Date();
  try {
    await publicPrisma.backupAlertNonce.deleteMany({ where: { expiresAt: { lte: now } } });
    await publicPrisma.backupAlertNonce.create({ data: { nonce, expiresAt: new Date(now.getTime() + 120_000) } });
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && error.code === 'P2002') {
      return NextResponse.json({ error: '重复的备份告警请求' }, { status: 409, headers: noStore });
    }
    console.error('[ERP][BACKUP_ALERT] replay protection storage unavailable');
    return NextResponse.json({ error: '备份告警去重存储不可用' }, { status: 503, headers: noStore });
  }
  const values: Record<string, unknown> = { detail, runId: data.runId };
  if (data.event === 'disk_low') {
    values.mountPoint = (data.mountPoint as string).slice(0, 120);
    values.availableKb = data.availableKb;
    values.usedPercent = data.usedPercent;
    values.thresholdPercent = data.thresholdPercent;
  }
  const delivery = await dispatchPlatformNotification(data.event, values);
  if (delivery.sent === 0) {
    return NextResponse.json({ error: '告警未送达：请检查平台通知渠道和事件开关' }, { status: 502, headers: noStore });
  }
  return NextResponse.json({ ok: true }, { status: 202, headers: noStore });
}
