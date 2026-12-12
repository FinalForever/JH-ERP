import { NextRequest, NextResponse } from 'next/server';
import { getClientIp, requireSuperAdmin } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { readJsonBody } from '@/lib/request-json';
import {
  invalidatePlatformRuntimeSettingsCache,
  parsePlatformRuntimeSettingsPatch,
  PLATFORM_RUNTIME_SETTINGS_SELECT,
  resolvePlatformRuntimeSettings,
} from '@/lib/platform-runtime-settings';

export const dynamic = 'force-dynamic';

export async function GET() {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const row = await publicPrisma.platformSetting.upsert({ where: { id: 1 }, update: {}, create: { id: 1 }, select: PLATFORM_RUNTIME_SETTINGS_SELECT });
  return NextResponse.json({ settings: resolvePlatformRuntimeSettings(row) }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;
  const parsed = parsePlatformRuntimeSettingsPatch(parsedBody.body);
  if (!parsed.ok) return NextResponse.json({ error: parsed.error }, { status: 400 });

  const { backup, pdf, uploadCleanup } = parsed.data;
  const data = {
    httpAllowedCidrs: parsed.data.httpAllowedCidrs,
    backupRetentionDays: backup.retentionDays,
    backupDiskLowUsedPercent: backup.diskLowUsedPercent,
    backupCron: backup.cron,
    backupRemote: backup.remote,
    pdfExportMaxBodyBytes: pdf.exportMaxBodyBytes,
    pdfRenderConcurrency: pdf.renderConcurrency,
    pdfRenderQueueMax: pdf.renderQueueMax,
    pdfRenderQueueTimeoutMs: pdf.renderQueueTimeoutMs,
    pdfRenderTimeoutMs: pdf.renderTimeoutMs,
    pdfSanitizeTimeoutMs: pdf.sanitizeTimeoutMs,
    uploadOrphanSweepEnabled: uploadCleanup.enabled,
    uploadOrphanMinAgeHours: uploadCleanup.minAgeHours,
    uploadOrphanTrashDays: uploadCleanup.trashDays,
    uploadOrphanSweepIntervalMs: uploadCleanup.intervalMs,
    ...(parsed.proxySharedSecretHashUpdate !== undefined
      ? { proxySharedSecretHash: parsed.proxySharedSecretHashUpdate }
      : {}),
  };
  const saved = await publicPrisma.platformSetting.upsert({
    where: { id: 1 },
    create: { id: 1, ...data },
    update: data,
    select: PLATFORM_RUNTIME_SETTINGS_SELECT,
  });
  invalidatePlatformRuntimeSettingsCache();
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'PLATFORM_RUNTIME_SETTINGS_UPDATE',
    entityType: 'PlatformSetting',
    entityId: '1',
    ipAddress: getClientIp(req),
    summary: '超级管理员更新平台运行设置及代理共享密钥；审计未记录密钥或远端凭据',
  });
  return NextResponse.json({ settings: resolvePlatformRuntimeSettings(saved) }, { headers: { 'Cache-Control': 'no-store' } });
}
