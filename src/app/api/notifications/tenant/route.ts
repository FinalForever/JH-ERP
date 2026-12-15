import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { getClientIp, requireAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { parseNotificationConfigPatch, serializeNotificationConfig, validateSmtpDns, validateWebhookDns, type StoredNotificationConfig } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';

export async function GET() {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员不能访问账套通知配置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);
  const row = await prisma.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  return noStoreJson({ config: serializeNotificationConfig(row as unknown as StoredNotificationConfig, 'tenant') });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireAdmin();
  if (auth.error) return withNoStore(auth.error);
  if (auth.user.isSuperAdmin) return noStoreJson({ error: '平台超级管理员不能访问账套通知配置' }, { status: 403 });
  enterTenantSchema(auth.user.tenantSchema);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  const current = await prisma.systemSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  const parsed = parseNotificationConfigPatch(current as unknown as StoredNotificationConfig, body, 'tenant');
  if (!parsed.ok) return noStoreJson({ error: parsed.error }, { status: 400 });
  const effectiveSmtpHost = parsed.data.notificationSmtpHost === undefined ? current.notificationSmtpHost : parsed.data.notificationSmtpHost;
  const effectiveSmtpEnabled = parsed.data.notificationEmailEnabled ?? current.notificationEmailEnabled;
  const smtpHostChanged = parsed.data.notificationSmtpHost !== undefined && parsed.data.notificationSmtpHost !== current.notificationSmtpHost;
  const smtpNewlyEnabled = effectiveSmtpEnabled === true && current.notificationEmailEnabled !== true;
  if ((smtpHostChanged || smtpNewlyEnabled) && effectiveSmtpHost) {
    const dnsError = await validateSmtpDns(effectiveSmtpHost);
    if (dnsError) return noStoreJson({ error: dnsError }, { status: 400 });
  }
  const effectiveWebhook = parsed.data.notificationWebhookUrl === undefined ? current.notificationWebhookUrl : parsed.data.notificationWebhookUrl;
  /**
   * v2.1.91：用「这次 PATCH 之后到底开不开 webhook」判定，而不是只看请求体里有没有 `notificationWebhookEnabled`。
   * 旧写法改了 URL 但没在 body 里重复带 `notificationWebhookEnabled: true`（库里本来就是 true）时，
   * `webhookChanged && parsed.data.notificationWebhookEnabled === true` 为假，DNS/内网地址校验整段跳过——
   * 只需改一个 URL 就能把 webhook 指向 127.0.0.1 / 内网段，绕过 SSRF 闸门。
   */
  const effectiveWebhookEnabled = parsed.data.notificationWebhookEnabled ?? current.notificationWebhookEnabled;
  const webhookChanged = parsed.data.notificationWebhookUrl !== undefined && parsed.data.notificationWebhookUrl !== current.notificationWebhookUrl;
  const webhookNewlyEnabled = effectiveWebhookEnabled === true && current.notificationWebhookEnabled !== true;
  if ((webhookChanged || webhookNewlyEnabled) && effectiveWebhookEnabled === true && effectiveWebhook) {
    const dnsError = await validateWebhookDns(effectiveWebhook);
    if (dnsError) return noStoreJson({ error: dnsError }, { status: 400 });
  }
  const update = { ...parsed.data } as Record<string, unknown>;
  if (update.notificationEvents) update.notificationEvents = update.notificationEvents as Prisma.InputJsonValue;
  const saved = await prisma.systemSetting.update({ where: { id: 1 }, data: update as Prisma.SystemSettingUpdateInput });
  await writeAuditLog({
    userId: auth.user.userId, username: auth.user.username, action: 'NOTIFICATION_SETTINGS_UPDATE', entityType: 'SystemSetting', entityId: '1',
    ipAddress: getClientIp(req), summary: '管理员更新账套通知渠道、事件或模板配置（未记录凭据）',
  });
  return noStoreJson({ config: serializeNotificationConfig(saved as unknown as StoredNotificationConfig, 'tenant') });
}
