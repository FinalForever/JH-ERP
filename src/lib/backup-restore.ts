import { SETTINGS_FIELD_NAMES, validateSettingsPatch } from '@/lib/settings-validation';
import { DEFAULT_SALES_PRICE_HINT_FIELDS } from '@/lib/sales-price-hint';
import { currentPrintTemplateLayoutError } from '@/lib/print-template';
import { isValidAttachmentUploadReference, isValidImageUploadReference } from '@/lib/upload-reference.mjs';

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
  'purchaseReturns',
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
  data: Record<(typeof BACKUP_DATA_COLLECTIONS)[number], BackupRow[]> & {
    customerOpeningDebts?: BackupRow[];
  };
};

const NON_RESTORABLE_SETTINGS = new Set(['orgAccount', 'orgEmail']);

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isRowArray(value: unknown): value is BackupRow[] {
  return Array.isArray(value) && value.every(isRecord);
}

/** Select only settings fields that the regular settings API permits restoring. */
export function getRestorableBackupSettingsPatch(settings: BackupRow): Record<string, unknown> {
  const patch: Record<string, unknown> = {};
  for (const field of SETTINGS_FIELD_NAMES) {
    if (NON_RESTORABLE_SETTINGS.has(field)) continue;
    if (Object.prototype.hasOwnProperty.call(settings, field)) {
      patch[field] = field === 'salesPriceHintFields' && settings[field] === null
        ? [...DEFAULT_SALES_PRICE_HINT_FIELDS]
        : settings[field];
    }
  }
  return patch;
}

/** Backups retain tenant identity and validated general settings, never notification config or device caps. */
export function projectSystemSettingsForBackup(settings: BackupRow): BackupRow {
  const projected: BackupRow = {
    id: settings.id,
    orgAccount: settings.orgAccount,
  };
  if (Object.prototype.hasOwnProperty.call(settings, 'orgEmail')) projected.orgEmail = settings.orgEmail;
  return { ...projected, ...getRestorableBackupSettingsPatch(settings) };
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

  const normalizedData: Record<string, unknown> = { ...value.data };
  // 早期全量备份未包含采购退货；它们表示账套中没有可恢复的采购退货记录。
  if (normalizedData.purchaseReturns === undefined) normalizedData.purchaseReturns = [];
  for (const key of BACKUP_DATA_COLLECTIONS) {
    if (!isRowArray(normalizedData[key])) {
      return { ok: false, error: `备份数据不完整或格式错误：${key}` };
    }
  }
  if (normalizedData.customerOpeningDebts !== undefined && !isRowArray(normalizedData.customerOpeningDebts)) {
    return { ok: false, error: '备份数据不完整或格式错误：customerOpeningDebts' };
  }

  const data = normalizedData as unknown as FullBackupPayload['data'];
  if (data.systemSettings.length !== 1 || data.systemSettings[0].id !== 1) {
    return { ok: false, error: '备份文件缺少唯一的系统设置记录，无法作为全量备份恢复' };
  }
  if (typeof data.systemSettings[0].orgAccount !== 'string') {
    return { ok: false, error: '备份文件缺少账套标识，已拒绝恢复' };
  }
  const settingsPatch = validateSettingsPatch(getRestorableBackupSettingsPatch(data.systemSettings[0]));
  if (!settingsPatch.success) {
    return { ok: false, error: `备份系统设置无效：${settingsPatch.error}` };
  }
  // Remove legacy/protected fields from the in-memory payload too, not just from new exports.
  data.systemSettings = [projectSystemSettingsForBackup(data.systemSettings[0])];

  for (const template of data.printTemplates) {
    const layoutError = currentPrintTemplateLayoutError(template.layoutJson);
    if (layoutError) return { ok: false, error: `备份打印模板布局无效：${layoutError}` };
  }
  for (const product of data.products) {
    if (product.images !== undefined && product.images !== null
      && (!Array.isArray(product.images) || !product.images.every(isValidImageUploadReference))) {
      return { ok: false, error: '备份商品图片必须使用本站上传的 JPG、PNG 或 WebP 图片' };
    }
  }
  for (const variant of data.productVariants) {
    if (variant.image !== undefined && variant.image !== null && variant.image !== ''
      && !isValidImageUploadReference(variant.image)) {
      return { ok: false, error: '备份规格图片必须使用本站上传的 JPG、PNG 或 WebP 图片' };
    }
  }
  for (const [collection, label] of [
    ['salesOrders', '销售单'], ['purchaseOrders', '进货单'], ['purchaseReturns', '采购退货单'], ['fundFlows', '财务流水'],
  ] as const) {
    for (const row of data[collection]) {
      const attachments = row.attachments;
      if (attachments === undefined || attachments === null) continue;
      if (!Array.isArray(attachments) || !attachments.every(isValidAttachmentUploadReference)) {
        return { ok: false, error: `备份${label}附件必须使用本站上传的图片或 PDF 文件` };
      }
    }
  }

  const MAX_BACKUP_IMPORT_ROWS = 200_000;
  let totalRows = 0;
  for (const rows of Object.values(data)) {
    if (!Array.isArray(rows)) continue;
    totalRows += rows.length;
    if (totalRows > MAX_BACKUP_IMPORT_ROWS) {
      return { ok: false, error: `备份记录总数超过单次导入上限（${MAX_BACKUP_IMPORT_ROWS} 条）` };
    }
  }
  const requiredIds = [
    'printTemplates', 'fundAccounts', 'products', 'productVariants', 'customers',
    'customerPrices', 'suppliers', 'salesOrders', 'purchaseOrders', 'purchaseReturns',
    'inventoryLogs', 'stocktakeOrders', 'fundFlows', 'paymentAllocations',
  ] as const;
  for (const key of requiredIds) {
    if (data[key].some((row) => typeof row.id !== 'string' || !row.id)) {
      return { ok: false, error: `备份数据中的 ${key} 记录缺少有效 ID` };
    }
  }
  const openingDebts = (data as unknown as { customerOpeningDebts?: unknown }).customerOpeningDebts;
  if (openingDebts !== undefined) {
    if (!Array.isArray(openingDebts) || !openingDebts.every(isRecord) || openingDebts.some((row) => typeof row.id !== 'string' || !row.id)) {
      return { ok: false, error: '备份数据中的 customerOpeningDebts 记录缺少有效 ID' };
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
  if (data.purchaseReturns.some((row) => !Array.isArray(row.items) || !row.items.every(isRecord)
    || !Array.isArray(row.allocations) || !row.allocations.every(isRecord))) {
    return { ok: false, error: '备份数据中的 purchaseReturns 明细或欠款分摊格式错误' };
  }
  if (data.purchaseReturns.some((row) =>
    (row.items as BackupRow[]).some((item) => typeof item.id !== 'string' || !item.id)
    || (row.allocations as BackupRow[]).some((allocation) => typeof allocation.id !== 'string' || !allocation.id))) {
    return { ok: false, error: '备份数据中的 purchaseReturns 子记录缺少有效 ID' };
  }

  // v2.2.75：同步累加嵌套明细与欠款分摊行，防止通过超大子表明细绕过 20 万行导入上限
  for (const key of ['salesOrders', 'purchaseOrders', 'stocktakeOrders'] as const) {
    for (const row of data[key]) {
      totalRows += (row.items as BackupRow[]).length;
      if (totalRows > MAX_BACKUP_IMPORT_ROWS) {
        return { ok: false, error: `备份记录总数超过单次导入上限（${MAX_BACKUP_IMPORT_ROWS} 条）` };
      }
    }
  }
  for (const row of data.purchaseReturns) {
    totalRows += (row.items as BackupRow[]).length + (row.allocations as BackupRow[]).length;
    if (totalRows > MAX_BACKUP_IMPORT_ROWS) {
      return { ok: false, error: `备份记录总数超过单次导入上限（${MAX_BACKUP_IMPORT_ROWS} 条）` };
    }
  }

  return { ok: true, payload: { meta: value.meta, data } };
}

export function backupMatchesCurrentTenant(
  payload: FullBackupPayload,
  currentSetting: { orgAccount: string } | null,
): boolean {
  if (!currentSetting) return false;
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
