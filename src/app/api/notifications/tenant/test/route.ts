import { NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth';
import { parseEmailTestConfig, parseNotificationTestChannel, sendTestNotification, type StoredNotificationConfig } from '@/lib/notifications';

export async function POST(request: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (auth.user.isSuperAdmin) return NextResponse.json({ error: '平台超级管理员不能测试账套通知' }, { status: 403 });
  const body = await request.json().catch(() => null);
  const channel = parseNotificationTestChannel(body);
  if (!channel) return NextResponse.json({ error: '请指定测试渠道：telegram、webhook 或 email' }, { status: 400 });
  enterTenantSchema(auth.user.tenantSchema || 'public');
  const row = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  if (!row) return NextResponse.json({ error: '请先保存通知配置' }, { status: 400 });
  try {
    let config = row as unknown as StoredNotificationConfig;
    if (channel === 'email') {
      const parsed = parseEmailTestConfig(config, body);
      if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
      config = parsed.config;
    }
    const result = await sendTestNotification(config, '账套', channel);
    if (result.sent === 0) {
      const message = result.errors.join('；') || '没有启用的通知渠道';
      const isConfigurationError = result.errors.some((error) => error.includes('未启用或配置不完整'));
      return NextResponse.json({ error: message }, { status: isConfigurationError ? 400 : 502 });
    }
    const message = channel === 'email' ? '测试邮件已通过 SMTP 发送，请检查收件箱。' : '测试消息已发送，请检查目标渠道。';
    return NextResponse.json({ ok: true, sent: result.sent, errors: result.errors, message });
  } catch {
    return NextResponse.json({ error: '测试通知发送失败，请检查通道配置和服务器日志' }, { status: 502 });
  }
}
