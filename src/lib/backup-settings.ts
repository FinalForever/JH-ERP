export const BACKUP_SETTING_DEFAULTS = {
  retentionDays: 30,
  diskLowUsedPercent: 85,
  cron: '0 3 * * *',
  remote: '',
} as const;

export interface BackupSettings {
  retentionDays: number;
  diskLowUsedPercent: number;
  cron: string;
  remote: string;
}

export interface PlatformBackupSettingsRow {
  backupRetentionDays: number | null;
  backupDiskLowUsedPercent: number | null;
  backupCron: string | null;
  backupRemote: string | null;
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
}

function validCronField(field: string, min: number, max: number, allowSundaySeven = false): boolean {
  if (!/^[0-9*,/\-]+$/.test(field)) return false;
  const parts = field.split(',');
  if (!parts.length || parts.some((part) => !part)) return false;

  return parts.every((part) => {
    const slashParts = part.split('/');
    if (slashParts.length > 2) return false;
    const base = slashParts[0];
    const stepText = slashParts[1];
    if (stepText !== undefined && (!/^\d+$/.test(stepText) || Number(stepText) < 1 || Number(stepText) > max - min + 1)) return false;

    if (base === '*') return true;
    const range = /^(\d+)-(\d+)$/.exec(base);
    if (range) {
      const start = Number(range[1]);
      const end = Number(range[2]);
      const allowedMax = allowSundaySeven ? 7 : max;
      return start >= min && start <= allowedMax && end >= min && end <= allowedMax && start <= end;
    }
    if (!/^\d+$/.test(base)) return false;
    const value = Number(base);
    const allowedMax = allowSundaySeven ? 7 : max;
    return value >= min && value <= allowedMax;
  });
}

export function isValidBackupCron(expression: string): boolean {
  const fields = expression.trim().split(/\s+/);
  return fields.length === 5
    && validCronField(fields[0], 0, 59)
    && validCronField(fields[1], 0, 23)
    && validCronField(fields[2], 1, 31)
    && validCronField(fields[3], 1, 12)
    && validCronField(fields[4], 0, 6, true);
}

export function isValidBackupRemote(remote: string): boolean {
  if (!remote) return true;
  return remote.length <= 512 && /^[A-Za-z0-9_.-]+:[^\u0000-\u001f\u007f]*$/.test(remote);
}

function envInteger(value: string | undefined, fallback: number, min: number, max: number): number {
  if (!value || !/^\d+$/.test(value)) return fallback;
  const parsed = Number(value);
  return integerInRange(parsed, min, max) ? parsed : fallback;
}

export function resolveBackupSettings(
  row: PlatformBackupSettingsRow,
  env: NodeJS.ProcessEnv = process.env,
): BackupSettings {
  const envCron = env.BACKUP_CRON?.trim() || BACKUP_SETTING_DEFAULTS.cron;
  const envRemote = env.RCLONE_REMOTE?.trim() || '';
  return {
    retentionDays: row.backupRetentionDays ?? envInteger(env.BACKUP_RETENTION_DAYS, BACKUP_SETTING_DEFAULTS.retentionDays, 1, 3650),
    diskLowUsedPercent: row.backupDiskLowUsedPercent ?? envInteger(env.BACKUP_DISK_LOW_USED_PERCENT, BACKUP_SETTING_DEFAULTS.diskLowUsedPercent, 1, 99),
    cron: row.backupCron && isValidBackupCron(row.backupCron) ? row.backupCron : (isValidBackupCron(envCron) ? envCron : BACKUP_SETTING_DEFAULTS.cron),
    remote: row.backupRemote ?? (isValidBackupRemote(envRemote) ? envRemote : ''),
  };
}

export type BackupSettingsPatchResult = { ok: true; data: BackupSettings } | { ok: false; error: string };

export function parseBackupSettingsPatch(input: unknown): BackupSettingsPatchResult {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { ok: false, error: '请求数据格式错误。' };
  const body = input as Record<string, unknown>;
  if (!integerInRange(body.retentionDays, 1, 3650)) return { ok: false, error: '本地保留天数需为 1–3650 的整数。' };
  if (!integerInRange(body.diskLowUsedPercent, 1, 99)) return { ok: false, error: '低磁盘告警阈值需为 1–99 的整数。' };
  if (typeof body.cron !== 'string' || body.cron.length > 128 || !isValidBackupCron(body.cron)) {
    return { ok: false, error: 'Cron 表达式无效；请填写 5 段数字格式，例如 0 3 * * *。' };
  }
  if (typeof body.remote !== 'string' || !isValidBackupRemote(body.remote)) {
    return { ok: false, error: '远端目标格式无效；请使用 remote-name:path，留空表示仅保留本地备份。' };
  }
  return {
    ok: true,
    data: {
      retentionDays: body.retentionDays,
      diskLowUsedPercent: body.diskLowUsedPercent,
      cron: body.cron.trim(),
      remote: body.remote.trim(),
    },
  };
}
