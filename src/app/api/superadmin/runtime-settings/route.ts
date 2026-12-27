import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { getClientIp, requireSuperAdmin, verifyElevatedAccess } from '@/lib/auth';
import { verifySuperAdminReauth } from '@/lib/superadmin-reauth';
import { writeAuditLog } from '@/lib/audit';
import { enterTenantSchema, publicPrisma } from '@/lib/prisma';
import { readJsonBody } from '@/lib/request-json';
import { INTERNAL_CLIENT_IP_HEADER, INTERNAL_HTTPS_HEADER, ipInCidrs, parseCidrList } from '@/lib/access-guard';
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
  return noStoreJson({ settings: resolvePlatformRuntimeSettings(row) }, { headers: { 'Cache-Control': 'no-store' } });
}

export async function PATCH(req: NextRequest) {
  const auth = await requireSuperAdmin();
  if (auth.error) return auth.error;
  const parsedBody = await readJsonBody(req);
  if (!parsedBody.ok) return parsedBody.response;
  // v2.2.76：修改全局 HTTP 白名单、代理共享密钥、PDF/备份/清理运行参数前强制超管二次验证
  if (!(await verifyElevatedAccess(auth.user))) {
    const reauthError = await verifySuperAdminReauth({
      userId: auth.user.userId,
      ip: getClientIp(req),
      password: parsedBody.body.password,
      totpCode: parsedBody.body.totpCode,
      actionLabel: '修改平台运行设置',
    });
    if (reauthError) return withNoStore(reauthError);
  }
  const parsed = parsePlatformRuntimeSettingsPatch(parsedBody.body);
  if (!parsed.ok) return noStoreJson({ error: parsed.error }, { status: 400 });

  // 拒绝会把正在保存的管理员自己锁在外面的明文 HTTP 白名单（锁死后只能进数据库终端改 SQL 恢复）。
  // v2.1.91：守卫是否生效必须与 `src/proxy.ts` 的运行时判定一致——`httpAllowedCidrs === ''` 时 proxy 会
  // 强制打开守卫（`HTTP_ACCESS_GUARD: ... ? 'on' : ...`），旧写法只要环境变量 `HTTP_ACCESS_GUARD=off`
  // 就认为「没守卫」，于是允许把白名单清空；保存后 proxy 立刻按「空白名单 = 全拒」把人锁在门外。
  const viaHttps = req.headers.get(INTERNAL_HTTPS_HEADER) === '1';
  const requesterIp = req.headers.get(INTERNAL_CLIENT_IP_HEADER)?.trim() || '';
  const guardActive = parsed.data.httpAllowedCidrs === ''
    || (process.env.HTTP_ACCESS_GUARD || '').trim().toLowerCase() !== 'off';
  if (!viaHttps && guardActive && requesterIp && !ipInCidrs(requesterIp, parseCidrList(parsed.data.httpAllowedCidrs))) {
    return noStoreJson({ error: `新的 HTTP 来源白名单不包含您当前的访问地址 ${requesterIp}，保存后您会立即被拒绝访问。请把该地址所在网段加入白名单后再保存。` }, { status: 400 });
  }
  const previous = await publicPrisma.platformSetting.findUnique({ where: { id: 1 }, select: PLATFORM_RUNTIME_SETTINGS_SELECT });
  const { backup, pdf, uploadCleanup } = parsed.data;
  const data = {
    httpAllowedCidrs: parsed.data.httpAllowedCidrs,
    backupDiskLowUsedPercent: backup.diskLowUsedPercent,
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
  const before = resolvePlatformRuntimeSettings(previous);
  const after = resolvePlatformRuntimeSettings(saved);
  const changes: string[] = [];
  if (before.httpAllowedCidrs !== after.httpAllowedCidrs) changes.push(`HTTP 白名单 ${before.httpAllowedCidrs} → ${after.httpAllowedCidrs}`);
  if (before.backup.diskLowUsedPercent !== after.backup.diskLowUsedPercent) changes.push(`低磁盘阈值 ${before.backup.diskLowUsedPercent}% → ${after.backup.diskLowUsedPercent}%`);
  if (JSON.stringify(before.pdf) !== JSON.stringify(after.pdf)) changes.push('PDF 导出限制已修改');
  if (JSON.stringify(before.uploadCleanup) !== JSON.stringify(after.uploadCleanup)) changes.push(`孤儿上传清理 ${after.uploadCleanup.enabled ? '开启' : '关闭'}，最短 ${after.uploadCleanup.minAgeHours} 小时，回收站 ${after.uploadCleanup.trashDays} 天`);
  if (parsed.proxySharedSecretHashUpdate !== undefined) changes.push(parsed.proxySharedSecretHashUpdate === null ? '代理共享密钥已清除' : '代理共享密钥已设置/轮换');
  enterTenantSchema('public');
  await writeAuditLog({
    username: auth.user.username,
    action: 'PLATFORM_RUNTIME_SETTINGS_UPDATE',
    entityType: 'PlatformSetting',
    entityId: '1',
    ipAddress: getClientIp(req),
    summary: `超级管理员更新平台运行设置${changes.length ? '：' + changes.join('；') : '（无变化）'}；审计未记录密钥明文或摘要`.slice(0, 1000),
  });
  return noStoreJson({ settings: resolvePlatformRuntimeSettings(saved) }, { headers: { 'Cache-Control': 'no-store' } });
}
