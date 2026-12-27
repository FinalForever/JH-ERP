import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { Prisma } from '@/generated/prisma/client';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { getClientIp, requireSuperAdmin, verifyElevatedAccess } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { parseNotificationConfigPatch, serializeNotificationConfig, validateSmtpDns, validateWebhookDns, type StoredNotificationConfig } from '@/lib/notifications';
import { readJsonBody } from '@/lib/request-json';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';

export async function GET() {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);
  const row = await publicPrisma.platformSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  return noStoreJson({ config: serializeNotificationConfig(row as unknown as StoredNotificationConfig, 'platform') });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return withNoStore(auth.error);
  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const body = jsonBody.body;
  if (!(await verifyElevatedAccess(auth.user))) {
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip: getClientIp(req),
      password: body.password,
      totpCode: body.totpCode,
      actionLabel: '修改平台通知配置',
    });
    if (reauthError) return withNoStore(reauthError);
  }
  const current = await publicPrisma.platformSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 } });
  const parsed = parseNotificationConfigPatch(current as unknown as StoredNotificationConfig, body, 'platform');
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
   * v2.1.91：与账套通知配置同一口径——按「本次 PATCH 之后 webhook 是否开启」判定，
   * 不再只看请求体里有没有带 `notificationWebhookEnabled`（只改 URL 时旧写法会整段跳过 DNS/内网地址校验）。
   */
  const effectiveWebhookEnabled = parsed.data.notificationWebhookEnabled ?? current.notificationWebhookEnabled;
  const webhookChanged = parsed.data.notificationWebhookUrl !== undefined && parsed.data.notificationWebhookUrl !== current.notificationWebhookUrl;
  const webhookNewlyEnabled = effectiveWebhookEnabled === true && current.notificationWebhookEnabled !== true;
  if ((webhookChanged || webhookNewlyEnabled) && effectiveWebhook) {
    const dnsError = await validateWebhookDns(effectiveWebhook);
    if (dnsError) return noStoreJson({ error: dnsError }, { status: 400 });
  }
  const update = { ...parsed.data } as Record<string, unknown>;
  if (update.notificationEvents) update.notificationEvents = update.notificationEvents as Prisma.InputJsonValue;
  const saved = await publicPrisma.platformSetting.update({ where: { id: 1 }, data: update as Prisma.PlatformSettingUpdateInput });
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username, action: 'PLATFORM_NOTIFICATION_SETTINGS_UPDATE', entityType: 'PlatformSetting', entityId: '1',
    ipAddress: getClientIp(req), summary: '超级管理员更新平台通知渠道、事件或模板配置（未记录凭据）',
  });
  return noStoreJson({ config: serializeNotificationConfig(saved as unknown as StoredNotificationConfig, 'platform') });
}
