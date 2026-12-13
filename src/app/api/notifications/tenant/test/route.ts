import { NextResponse } from 'next/server';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { requireAdmin } from '@/lib/auth';
import { parseEmailTestConfig, parseNotificationTestChannel, sendTestNotification, validateSmtpDns, type StoredNotificationConfig } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';

export async function POST(request: Request) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (auth.user.isSuperAdmin) return NextResponse.json({ error: '平台超级管理员不能测试账套通知' }, { status: 403 });
  const jsonBody = await readJsonBody(request);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const channel = parseNotificationTestChannel(body);
  if (!channel) return NextResponse.json({ error: '请指定测试渠道：telegram、webhook 或 email' }, { status: 400 });
  enterTenantSchema(auth.user.tenantSchema);
  const row = await prisma.systemSetting.findUnique({ where: { id: 1 } });
  if (!row) return NextResponse.json({ error: '请先保存通知配置' }, { status: 400 });
  try {
    let config = row as unknown as StoredNotificationConfig;
    if (channel === 'email') {
      const parsed = parseEmailTestConfig(config, body);
      if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
      config = parsed.config;
      const dnsError = await validateSmtpDns(config.notificationSmtpHost!);
      if (dnsError) return NextResponse.json({ error: dnsError }, { status: 400 });
    }
    const result = await sendTestNotification(config, '账套', channel);
    if (result.sent === 0) {
      const message = result.errors.join('；') || '没有启用的通知渠道';
      const isConfigurationError = result.errors.some((error) => error.includes('未启用或配置不完整'));
      return NextResponse.json({ error: message }, { status: isConfigurationError ? 400 : 422 } /* 通道业务失败用 422，避免被反向代理改写 */);
    }
    const message = channel === 'email' ? '测试邮件已通过 SMTP 发送，请检查收件箱。' : '测试消息已发送，请检查目标渠道。';
    return NextResponse.json({ ok: true, sent: result.sent, errors: result.errors, message });
  } catch (error) {
    console.error('[ERP][NOTIFICATION] test failed:', error instanceof Error ? error.name : 'error');
    // 不用 502/504：反向代理（NAS、Nginx、Cloudflare）可能把网关类状态码替换成自己的错误页，前端就看不到原因。
    return NextResponse.json({ error: '测试通知发送失败，请检查通道配置和服务器日志' }, { status: 500 });
  }
}
