export const BACKUP_SETTING_DEFAULTS = {
  diskLowUsedPercent: 85,
} as const;

export interface BackupSettings {
  diskLowUsedPercent: number;
}

export interface PlatformBackupSettingsRow {
  backupDiskLowUsedPercent: number | null;
}

function integerInRange(value: unknown, min: number, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= min && value <= max;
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
  return {
    diskLowUsedPercent: row.backupDiskLowUsedPercent ?? envInteger(env.BACKUP_DISK_LOW_USED_PERCENT, BACKUP_SETTING_DEFAULTS.diskLowUsedPercent, 1, 99),
  };
}
