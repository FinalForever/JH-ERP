import { NextRequest, NextResponse } from 'next/server';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { parseNotificationConfigPatch, serializeNotificationConfig, validateSmtpDns, validateWebhookDns, type StoredNotificationConfig } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (auth.user.isSuperAdmin) return NextResponse.json({ error: '平台超级管理员不能访问账套通知配置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);
  const row = await prisma.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  return NextResponse.json({ config: serializeNotificationConfig(row as unknown as StoredNotificationConfig, 'tenant') });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return auth.error;
  if (auth.user.isSuperAdmin) return NextResponse.json({ error: '平台超级管理员不能访问账套通知配置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return jsonBody.response;
  const body = jsonBody.body;
  const current = await prisma.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  const parsed = parseNotificationConfigPatch(current as unknown as StoredNotificationConfig, body, 'tenant');
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });
  const effectiveSmtpHost = parsed.data.notificationSmtpHost === undefined ? current.notificationSmtpHost : parsed.data.notificationSmtpHost;
  const smtpHostChanged = parsed.data.notificationSmtpHost !== undefined && parsed.data.notificationSmtpHost !== current.notificationSmtpHost;
  const smtpNewlyEnabled = parsed.data.notificationEmailEnabled === true && current.notificationEmailEnabled !== true;
  if ((smtpHostChanged || smtpNewlyEnabled) && effectiveSmtpHost) {
    const dnsError = await validateSmtpDns(effectiveSmtpHost);
    if (dnsError) return NextResponse.json({ error: dnsError }, { status: 400 });
  }
  const effectiveWebhook = parsed.data.notificationWebhookUrl === undefined ? current.notificationWebhookUrl : parsed.data.notificationWebhookUrl;
  const webhookChanged = parsed.data.notificationWebhookUrl !== undefined && parsed.data.notificationWebhookUrl !== current.notificationWebhookUrl;
  const webhookNewlyEnabled = parsed.data.notificationWebhookEnabled === true && current.notificationWebhookEnabled !== true;
  if ((webhookChanged || webhookNewlyEnabled) && parsed.data.notificationWebhookEnabled === true && effectiveWebhook) {
    const dnsError = await validateWebhookDns(effectiveWebhook);
    if (dnsError) return NextResponse.json({ error: dnsError }, { status: 400 });
  }
  const update = { ...parsed.data } as Record<string, unknown>;
  if (update.notificationEvents) update.notificationEvents = update.notificationEvents as Prisma.InputJsonValue;
  const saved = await prisma.systemSetting.update({ where: { id: 1 }, data: update as Prisma.SystemSettingUpdateInput });
  await writeAuditLog({
    userId: auth.user.userId, username: auth.user.username, action: 'NOTIFICATION_SETTINGS_UPDATE', entityType: 'SystemSetting', entityId: '1',
    ipAddress: getClientIp(req), summary: '管理员更新账套通知渠道、事件或模板配置（未记录凭据）',
  });
  return NextResponse.json({ config: serializeNotificationConfig(saved as unknown as StoredNotificationConfig, 'tenant') });
}
