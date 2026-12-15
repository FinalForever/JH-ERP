import { publicPrisma } from './prisma';
import { BACKUP_SETTING_DEFAULTS, resolveBackupSettings } from './backup-settings';
import type { BackupSettings } from './backup-settings';
import { DEFAULT_HTTP_ALLOWED_CIDRS, isValidCidrList } from './access-guard';
import { hashProxySharedSecret, isProxySharedSecretHash, isValidProxySharedSecret } from './proxy-shared-secret';
export interface PlatformRuntimeSettings {
  httpAllowedCidrs: string;
  proxySharedSecretConfigured: boolean;
  backup: BackupSettings;
  pdf: {
    exportMaxBodyBytes: number;
    renderConcurrency: number;
    renderQueueMax: number;
    renderQueueTimeoutMs: number;
    renderTimeoutMs: number;
    sanitizeTimeoutMs: number;
  };
  uploadCleanup: {
    enabled: boolean;
    minAgeHours: number;
    trashDays: number;
    intervalMs: number;
  };
}

export interface PlatformRuntimeSettingsRow {
  httpAllowedCidrs: string | null;
  proxySharedSecretHash: string | null;
  backupDiskLowUsedPercent: number | null;
  pdfExportMaxBodyBytes: number | null;
  pdfRenderConcurrency: number | null;
  pdfRenderQueueMax: number | null;
  pdfRenderQueueTimeoutMs: number | null;
  pdfRenderTimeoutMs: number | null;
  pdfSanitizeTimeoutMs: number | null;
  uploadOrphanSweepEnabled: boolean | null;
  uploadOrphanMinAgeHours: number | null;
  uploadOrphanTrashDays: number | null;
  uploadOrphanSweepIntervalMs: number | null;
}

export const PLATFORM_RUNTIME_SETTINGS_SELECT = {
  httpAllowedCidrs: true,
  proxySharedSecretHash: true,
  backupDiskLowUsedPercent: true,
  pdfExportMaxBodyBytes: true,
  pdfRenderConcurrency: true,
  pdfRenderQueueMax: true,
  pdfRenderQueueTimeoutMs: true,
  pdfRenderTimeoutMs: true,
  pdfSanitizeTimeoutMs: true,
  uploadOrphanSweepEnabled: true,
  uploadOrphanMinAgeHours: true,
  uploadOrphanTrashDays: true,
  uploadOrphanSweepIntervalMs: true,
} as const;

const DEFAULTS: PlatformRuntimeSettings = {
  httpAllowedCidrs: DEFAULT_HTTP_ALLOWED_CIDRS,
  proxySharedSecretConfigured: false,
  backup: { ...BACKUP_SETTING_DEFAULTS },
  pdf: {
    exportMaxBodyBytes: 5 * 1024 * 1024,
    renderConcurrency: 2,
    renderQueueMax: 8,
    renderQueueTimeoutMs: 20_000,
    renderTimeoutMs: 40_000,
    sanitizeTimeoutMs: 5_000,
  },
  uploadCleanup: {
    enabled: true,
    minAgeHours: 72,
    trashDays: 30,
    intervalMs: 6 * 60 * 60 * 1000,
  },
};

function isBoundedInteger(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  return isBoundedInteger(value, min, max) ? value : fallback;
}

function envInteger(raw: string | undefined, fallback: number, min: number, max: number): number {
  if (!raw || !/^\d+$/.test(raw)) return fallback;
  return boundedInteger(Number(raw), fallback, min, max);
}

function configuredInteger(rowValue: number | null | undefined, raw: string | undefined, fallback: number, min: number, max: number): number {
  if (rowValue !== null && rowValue !== undefined) return boundedInteger(rowValue, fallback, min, max);
  return envInteger(raw, fallback, min, max);
}

export function resolvePlatformRuntimeSettings(
  row: PlatformRuntimeSettingsRow | null | undefined,
  env: NodeJS.ProcessEnv = process.env,
): PlatformRuntimeSettings {
  const stored = row ?? ({} as PlatformRuntimeSettingsRow);
  const backup = resolveBackupSettings(stored, env);
  const rawEnabled = (env.UPLOAD_ORPHAN_SWEEP || '').trim().toLowerCase();
  const envEnabled = rawEnabled === 'off' ? false : rawEnabled === 'on' ? true : DEFAULTS.uploadCleanup.enabled;
  const envCidrs = env.HTTP_ALLOWED_CIDRS ?? DEFAULT_HTTP_ALLOWED_CIDRS;
  return {
    httpAllowedCidrs: stored.httpAllowedCidrs !== null && stored.httpAllowedCidrs !== undefined && isValidCidrList(stored.httpAllowedCidrs)
      ? stored.httpAllowedCidrs
      : (isValidCidrList(envCidrs) ? envCidrs : DEFAULT_HTTP_ALLOWED_CIDRS),
    proxySharedSecretConfigured: isProxySharedSecretHash(stored.proxySharedSecretHash),
    backup,
    pdf: {
      exportMaxBodyBytes: configuredInteger(stored.pdfExportMaxBodyBytes, env.PDF_EXPORT_MAX_BODY_BYTES, DEFAULTS.pdf.exportMaxBodyBytes, 1024 * 1024, 20 * 1024 * 1024),
      renderConcurrency: configuredInteger(stored.pdfRenderConcurrency, env.PDF_RENDER_CONCURRENCY, DEFAULTS.pdf.renderConcurrency, 1, 8),
      renderQueueMax: configuredInteger(stored.pdfRenderQueueMax, env.PDF_RENDER_QUEUE_MAX, DEFAULTS.pdf.renderQueueMax, 0, 64),
      renderQueueTimeoutMs: configuredInteger(stored.pdfRenderQueueTimeoutMs, env.PDF_RENDER_QUEUE_TIMEOUT_MS, DEFAULTS.pdf.renderQueueTimeoutMs, 100, 120_000),
      renderTimeoutMs: configuredInteger(stored.pdfRenderTimeoutMs, env.PDF_RENDER_TIMEOUT_MS, DEFAULTS.pdf.renderTimeoutMs, 1_000, 120_000),
      sanitizeTimeoutMs: configuredInteger(stored.pdfSanitizeTimeoutMs, env.PDF_SANITIZE_TIMEOUT_MS, DEFAULTS.pdf.sanitizeTimeoutMs, 500, 30_000),
    },
    uploadCleanup: {
      enabled: stored.uploadOrphanSweepEnabled ?? envEnabled,
      minAgeHours: configuredInteger(stored.uploadOrphanMinAgeHours, env.UPLOAD_ORPHAN_MIN_AGE_HOURS, DEFAULTS.uploadCleanup.minAgeHours, 24, 8760),
      trashDays: configuredInteger(stored.uploadOrphanTrashDays, env.UPLOAD_ORPHAN_TRASH_DAYS, DEFAULTS.uploadCleanup.trashDays, 1, 3650),
      intervalMs: configuredInteger(stored.uploadOrphanSweepIntervalMs, env.UPLOAD_ORPHAN_SWEEP_INTERVAL_MS, DEFAULTS.uploadCleanup.intervalMs, 60_000, 7 * 24 * 60 * 60 * 1000),
    },
  };
}

export type PlatformRuntimeSettingsPatchResult =
  | { ok: true; data: PlatformRuntimeSettings; proxySharedSecretHashUpdate?: string | null }
  | { ok: false; error: string };

export function parsePlatformRuntimeSettingsPatch(input: unknown): PlatformRuntimeSettingsPatchResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '请求数据格式错误。' };
  const body = input as Record<string, unknown>;
  const retiredBackupFields = ['backupRetentionDays', 'backupCron', 'rcloneRemote', 'retentionDays', 'cron', 'remote'] as const;
  const backupCandidate = body.backup;
  const containsRetiredBackupField = retiredBackupFields.some((key) =>
    Object.prototype.hasOwnProperty.call(body, key) ||
    (backupCandidate && typeof backupCandidate === 'object' && !Array.isArray(backupCandidate) && Object.prototype.hasOwnProperty.call(backupCandidate, key)),
  );
  if (containsRetiredBackupField) {
    return { ok: false, error: '备份保留期、Cron 和远端目标不支持通过此 API 修改；请在部署 .env 中设置 BACKUP_RETENTION_DAYS、BACKUP_CRON、RCLONE_REMOTE 后重建 backup 容器。' };
  }
  if (!body.backup || typeof body.backup !== 'object' || Array.isArray(body.backup)) return { ok: false, error: '缺少备份设置。' };
  if (!body.pdf || typeof body.pdf !== 'object' || Array.isArray(body.pdf)) return { ok: false, error: '缺少 PDF 导出设置。' };
  if (!body.uploadCleanup || typeof body.uploadCleanup !== 'object' || Array.isArray(body.uploadCleanup)) return { ok: false, error: '缺少上传清理设置。' };
  if (typeof body.httpAllowedCidrs !== 'string' || !isValidCidrList(body.httpAllowedCidrs)) return { ok: false, error: 'HTTP 来源白名单格式错误；请填写最多 64 个有效 IPv4/IPv6 CIDR，逗号分隔。' };
  if (body.clearProxySharedSecret !== undefined && typeof body.clearProxySharedSecret !== 'boolean') return { ok: false, error: '代理共享密钥清除选项格式错误。' };
  if (body.proxySharedSecret !== undefined && typeof body.proxySharedSecret !== 'string') return { ok: false, error: '代理共享密钥格式错误。' };
  const clearProxySharedSecret = body.clearProxySharedSecret === true;
  const proxySharedSecret = body.proxySharedSecret as string | undefined;
  if (clearProxySharedSecret && proxySharedSecret) return { ok: false, error: '不能同时设置和清除代理共享密钥。' };
  let proxySharedSecretHashUpdate: string | null | undefined;
  if (clearProxySharedSecret) {
    proxySharedSecretHashUpdate = null;
  } else if (proxySharedSecret) {
    if (!isValidProxySharedSecret(proxySharedSecret)) return { ok: false, error: '代理共享密钥需为 24–512 个字符，且不能包含首尾空格或控制字符。' };
    proxySharedSecretHashUpdate = hashProxySharedSecret(proxySharedSecret);
  }

  const backupBody = body.backup as Record<string, unknown>;
  const pdf = body.pdf as Record<string, unknown>;
  const upload = body.uploadCleanup as Record<string, unknown>;
  const diskLowUsedPercent = backupBody.diskLowUsedPercent;
  if (!isBoundedInteger(diskLowUsedPercent, 1, 99)) return { ok: false, error: '低磁盘告警阈值需为 1–99 的整数。' };

  const pdfValues = [
    ['exportMaxBodyBytes', pdf.exportMaxBodyBytes, 1024 * 1024, 20 * 1024 * 1024, 'PDF 单次请求体上限需为 1–20 MiB 的整数。'],
    ['renderConcurrency', pdf.renderConcurrency, 1, 8, 'PDF 同时渲染数需为 1–8 的整数。'],
    ['renderQueueMax', pdf.renderQueueMax, 0, 64, 'PDF 排队数需为 0–64 的整数。'],
    ['renderQueueTimeoutMs', pdf.renderQueueTimeoutMs, 100, 120_000, 'PDF 队列等待时间需为 100–120000 毫秒。'],
    ['renderTimeoutMs', pdf.renderTimeoutMs, 1_000, 120_000, 'PDF 渲染超时需为 1000–120000 毫秒。'],
    ['sanitizeTimeoutMs', pdf.sanitizeTimeoutMs, 500, 30_000, 'PDF HTML 净化超时需为 500–30000 毫秒。'],
  ] as const;
  for (const [, value, min, max, message] of pdfValues) {
    if (!isBoundedInteger(value, min, max)) return { ok: false, error: message };
  }
  if (typeof upload.enabled !== 'boolean') return { ok: false, error: '孤儿上传清理开关格式错误。' };
  if (!isBoundedInteger(upload.minAgeHours, 24, 8760)) return { ok: false, error: '孤儿文件最短存放时间需为 24–8760 小时。' };
  if (!isBoundedInteger(upload.trashDays, 1, 3650)) return { ok: false, error: '回收站保留天数需为 1–3650 天。' };
  if (!isBoundedInteger(upload.intervalMs, 60_000, 7 * 24 * 60 * 60 * 1000)) return { ok: false, error: '清理检查间隔需为 1 分钟至 7 天。' };

  return {
    ok: true,
    data: {
      httpAllowedCidrs: body.httpAllowedCidrs.trim(),
      proxySharedSecretConfigured: false,
      backup: {
        diskLowUsedPercent: diskLowUsedPercent as number,
      },
      pdf: {
        exportMaxBodyBytes: pdf.exportMaxBodyBytes as number,
        renderConcurrency: pdf.renderConcurrency as number,
        renderQueueMax: pdf.renderQueueMax as number,
        renderQueueTimeoutMs: pdf.renderQueueTimeoutMs as number,
        renderTimeoutMs: pdf.renderTimeoutMs as number,
        sanitizeTimeoutMs: pdf.sanitizeTimeoutMs as number,
      },
      uploadCleanup: {
        enabled: upload.enabled,
        minAgeHours: upload.minAgeHours as number,
        trashDays: upload.trashDays as number,
        intervalMs: upload.intervalMs as number,
      },
    },
    ...(proxySharedSecretHashUpdate !== undefined ? { proxySharedSecretHashUpdate } : {}),
  };
}

type LoadedRuntimeSettings = { settings: PlatformRuntimeSettings; proxySharedSecretHash: string | null; databaseUnavailable: boolean; generation: number };

/**
 * 运行时设置缓存必须挂在 `globalThis` 上（v2.1.80，与 prisma 连接池、搜索缓存同一做法）：
 * Next.js 生产构建会把本模块打进多个路由 chunk，每个 chunk 一份模块作用域。若缓存与代次
 * 是模块级变量，平台设置在 A chunk 修改后由 B chunk 调 `invalidatePlatformRuntimeSettingsCache()`
 * 只能清到 B 自己那份，A chunk 仍会用旧值返回 HTTP 白名单、PDF 并发与上传清理参数。
 */
interface PlatformRuntimeSettingsCache {
  cached: { expiresAt: number; settings: PlatformRuntimeSettings; proxySharedSecretHash: string | null; databaseUnavailable: boolean } | null;
  pending: Promise<LoadedRuntimeSettings> | null;
  generation: number;
}

const globalForPlatformRuntimeSettings = globalThis as unknown as {
  __jhErpPlatformRuntimeSettings?: PlatformRuntimeSettingsCache;
};

const runtimeSettingsCache = (globalForPlatformRuntimeSettings.__jhErpPlatformRuntimeSettings ??= {
  cached: null,
  pending: null,
  generation: 0,
});

export function invalidatePlatformRuntimeSettingsCache(): void {
  runtimeSettingsCache.generation += 1;
  runtimeSettingsCache.cached = null;
  runtimeSettingsCache.pending = null;
}

async function loadCachedPlatformRuntimeSettings(): Promise<NonNullable<PlatformRuntimeSettingsCache['cached']>> {
  const now = Date.now();
  if (!runtimeSettingsCache.cached || runtimeSettingsCache.cached.expiresAt <= now) {
    if (!runtimeSettingsCache.pending) {
      const generation = runtimeSettingsCache.generation;
      runtimeSettingsCache.pending = (async () => {
        let row: PlatformRuntimeSettingsRow | null = null;
        let databaseUnavailable = false;
        try {
          row = await publicPrisma.platformSetting.findUnique({ where: { id: 1 }, select: PLATFORM_RUNTIME_SETTINGS_SELECT });
        } catch {
          databaseUnavailable = true;
        }
        const proxySharedSecretHash = isProxySharedSecretHash(row?.proxySharedSecretHash) ? row.proxySharedSecretHash : null;
        return { settings: resolvePlatformRuntimeSettings(row, process.env), proxySharedSecretHash, databaseUnavailable, generation };
      })();
    }
    const pending = runtimeSettingsCache.pending;
    try {
      const loaded = await pending;
      if (loaded.generation === runtimeSettingsCache.generation) {
        runtimeSettingsCache.cached = { expiresAt: Date.now() + 1_000, ...loaded };
      }
    } finally {
      if (runtimeSettingsCache.pending === pending) runtimeSettingsCache.pending = null;
    }
    if (!runtimeSettingsCache.cached || runtimeSettingsCache.cached.expiresAt <= Date.now()) return loadCachedPlatformRuntimeSettings();
  }
  return runtimeSettingsCache.cached!;
}

export async function getPlatformRuntimeAccessSettings(options: { failClosedHttpOnDatabaseError?: boolean } = {}): Promise<{
  settings: PlatformRuntimeSettings;
  proxySharedSecretHash: string | null;
  databaseUnavailable: boolean;
}> {
  const cached = await loadCachedPlatformRuntimeSettings();
  const failClosed = options.failClosedHttpOnDatabaseError && cached.databaseUnavailable;
  return {
    settings: failClosed
      ? { ...cached.settings, httpAllowedCidrs: '', proxySharedSecretConfigured: false }
      : cached.settings,
    proxySharedSecretHash: cached.databaseUnavailable ? null : cached.proxySharedSecretHash,
    databaseUnavailable: cached.databaseUnavailable,
  };
}

export async function getPlatformRuntimeSettings(options: { failClosedHttpOnDatabaseError?: boolean } = {}): Promise<PlatformRuntimeSettings> {
  const accessSettings = await getPlatformRuntimeAccessSettings(options);
  return accessSettings.settings;
}
