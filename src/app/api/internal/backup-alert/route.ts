import { NextRequest, NextResponse } from 'next/server';
import { dispatchPlatformNotification } from '@/lib/notifications';
import { verifyBackupAlertSignature } from '@/lib/backup-alert-signature';
import { buildBackupAlertHttpResult } from '@/lib/backup-alert-response';
import { publicPrisma } from '@/lib/prisma';
import { readBodyTextWithLimit, RequestBodyTooLargeError } from '@/lib/request-body-limit';

const noStore = { 'Cache-Control': 'no-store' };
const BACKUP_ALERT_MAX_BODY_BYTES = 4096;

export async function POST(request: NextRequest) {
  const secret = process.env.BACKUP_ALERT_SECRET || '';
  /**
   * v2.1.58：请求体缺失/为空返回 400、超过 4KB 返回 413（客户端错误，不再报 5xx）；先于配置检查。
   * v2.1.91：体积上限改为**流式读取**——旧写法只看 `Content-Length`：
   *   · 不带 `Content-Length` 的 chunked 请求直接被判 400（合法的告警脚本会失败）；
   *   · 伪造一个小的 `Content-Length` 再发大包，`request.text()` 就把整个正文读进内存（限流失效）。
   * 现在先用 `declaredLengthExceeds` 拒绝声明超限的请求，再按 4096 字节边读边计数，超限立刻取消。
   */
  if (request.headers.get('content-length') === null && !request.body) {
    return NextResponse.json({ error: '备份告警请求体不能为空' }, { status: 400, headers: noStore });
  }
  let body: string;
  try {
    body = await readBodyTextWithLimit(request, BACKUP_ALERT_MAX_BODY_BYTES);
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: '备份告警请求体过大' }, { status: 413, headers: noStore });
    }
    return NextResponse.json({ error: '备份告警请求体读取失败' }, { status: 400, headers: noStore });
  }
  if (body.length === 0) {
    return NextResponse.json({ error: '备份告警请求体不能为空' }, { status: 400, headers: noStore });
  }
  // v2.1.58：少于 32 字符或仍是 .env.example 占位值时视为未配置（占位值是公开的，不能用来验签）。
  if (secret.length < 32 || /CHANGE_ME|REPLACE_WITH/i.test(secret)) {
    return NextResponse.json({ error: '备份告警入口未配置' }, { status: 503, headers: noStore });
  }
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
  const result = buildBackupAlertHttpResult(delivery);
  return NextResponse.json(result.body, { status: result.status, headers: noStore });
}
