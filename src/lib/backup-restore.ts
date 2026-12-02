export const BACKUP_DATA_COLLECTIONS = [
  'systemSettings',
  'printTemplates',
  'fundAccounts',
  'products',
  'productVariants',
  'customers',
  'customerPrices',
  'suppliers',
  'salesOrders',
  'purchaseOrders',
  'inventoryLogs',
  'stocktakeOrders',
  'fundFlows',
  'paymentAllocations',
  'docSequences',
] as const;

export const MAX_FULL_BACKUP_BYTES = 100 * 1024 * 1024;

export type BackupRow = Record<string, unknown>;
export type FullBackupPayload = {
  meta: Record<string, unknown>;
  data: Record<(typeof BACKUP_DATA_COLLECTIONS)[number], BackupRow[]>;
};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRowArray(value: unknown): value is BackupRow[] {
  return Array.isArray(value) && value.every(isRecord);
}

export function validateFullBackupPayload(value: unknown):
  | { ok: true; payload: FullBackupPayload }
  | { ok: false; error: string } {
  if (!isRecord(value) || !isRecord(value.meta) || !isRecord(value.data)) {
    return { ok: false, error: '文件不是有效的全量备份 JSON（缺少 meta 或 data）' };
  }
  if (value.meta.app !== '嘉恒进销存') {
    return { ok: false, error: '备份文件来源不匹配，仅支持嘉恒进销存全量备份' };
  }
  if (typeof value.meta.exportedAt !== 'string' || !Number.isFinite(Date.parse(value.meta.exportedAt))) {
    return { ok: false, error: '备份文件缺少有效的导出时间，文件可能已损坏' };
  }

  for (const key of BACKUP_DATA_COLLECTIONS) {
    if (!isRowArray(value.data[key])) {
      return { ok: false, error: `备份数据不完整或格式错误：${key}` };
    }
  }

  const data = value.data as Record<(typeof BACKUP_DATA_COLLECTIONS)[number], BackupRow[]>;
  if (data.systemSettings.length !== 1 || data.systemSettings[0].id !== 1) {
    return { ok: false, error: '备份文件缺少唯一的系统设置记录，无法作为全量备份恢复' };
  }
  if (typeof data.systemSettings[0].orgAccount !== 'string') {
    return { ok: false, error: '备份文件缺少账套标识，已拒绝恢复' };
  }

  const requiredIds = [
    'printTemplates', 'fundAccounts', 'products', 'productVariants', 'customers',
    'customerPrices', 'suppliers', 'salesOrders', 'purchaseOrders', 'inventoryLogs',
    'stocktakeOrders', 'fundFlows', 'paymentAllocations',
  ] as const;
  for (const key of requiredIds) {
    if (data[key].some((row) => typeof row.id !== 'string' || !row.id)) {
      return { ok: false, error: `备份数据中的 ${key} 记录缺少有效 ID` };
    }
  }
  if (data.docSequences.some((row) => typeof row.prefix !== 'string' || typeof row.dateStr !== 'string')) {
    return { ok: false, error: '备份数据中的单据流水号记录不完整' };
  }

  for (const key of ['salesOrders', 'purchaseOrders', 'stocktakeOrders'] as const) {
    if (data[key].some((row) => !Array.isArray(row.items) || !row.items.every(isRecord))) {
      return { ok: false, error: `备份数据中的 ${key} 明细格式错误` };
    }
    if (data[key].some((row) => (row.items as BackupRow[]).some((item) => typeof item.id !== 'string' || !item.id))) {
      return { ok: false, error: `备份数据中的 ${key} 明细缺少有效 ID` };
    }
  }

  return { ok: true, payload: { meta: value.meta, data } };
}

export function backupMatchesCurrentTenant(
  payload: FullBackupPayload,
  currentSetting: { orgAccount: string } | null,
): boolean {
  if (!currentSetting) return true;
  const backupAccount = payload.data.systemSettings[0]?.orgAccount;
  return typeof backupAccount === 'string' && backupAccount.trim() === currentSetting.orgAccount.trim();
}

export function isTotpValidIfEnabled(
  enabled: boolean,
  secret: string | null,
  code: string,
  verify: (token: string, secret: string) => boolean,
): boolean {
  if (!enabled) return true;
  return Boolean(secret && code.trim() && verify(code.trim(), secret));
}
