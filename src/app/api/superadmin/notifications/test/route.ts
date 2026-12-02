import { NextResponse } from 'next/server';
import { publicPrisma } from '@/lib/prisma';
import { requireSuperAdmin } from '@/lib/auth';
import { parseNotificationTestChannel, sendTestNotification, type StoredNotificationConfig } from '@/lib/notifications';

export async function POST(request: Request) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const body = await request.json().catch(() => null);
  const channel = parseNotificationTestChannel(body);
  if (!channel) return NextResponse.json({ error: '请指定测试渠道：telegram、webhook 或 email' }, { status: 400 });
  const row = await publicPrisma.platformSetting.findUnique({ where: { id: 1 } });
  if (!row) return NextResponse.json({ error: '请先保存通知配置' }, { status: 400 });
  try {
    const result = await sendTestNotification(row as unknown as StoredNotificationConfig, '平台', channel);
    if (result.sent === 0) return NextResponse.json({ error: result.errors.join('；') || '没有启用的通知渠道' }, { status: 400 });
    const message = channel === 'email' ? '测试邮件已通过 SMTP 发送，请检查收件箱。' : '测试消息已发送，请检查目标渠道。';
    return NextResponse.json({ ok: true, sent: result.sent, errors: result.errors, message });
  } catch {
    return NextResponse.json({ error: '测试通知发送失败，请检查通道配置和服务器日志' }, { status: 502 });
  }
}
