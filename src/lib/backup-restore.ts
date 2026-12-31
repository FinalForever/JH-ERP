import { SETTINGS_FIELD_NAMES, validateSettingsPatch } from '@/lib/settings-validation';
import { DEFAULT_SALES_PRICE_HINT_FIELDS } from '@/lib/sales-price-hint';
import { currentPrintTemplateLayoutError } from '@/lib/print-template';
import { isValidAttachmentUploadReference, isValidImageUploadReference } from '@/lib/upload-reference.mjs';
import { toScaledBigInt } from '@/lib/money';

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

  // v2.2.78（L10）：在结构校验之外补关键业务表的行级类型/范围/枚举/日期校验，
  // 避免损坏或恶意备份绕过结构检查后在写库阶段 500 或写入越界金额、非法枚举等脏数据。
  const rowError = validateBackupBusinessRows(data);
  if (rowError) return { ok: false, error: rowError };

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

// ================================================================ v2.2.78（L10）行级业务校验

const BACKUP_DECIMAL_MAX = 9_999_999_999.99;
const BACKUP_DECIMAL_TEXT = /^[+-]?\d+(?:\.\d+)?$/;
const BACKUP_ENUMS = {
  orderStatus: new Set(['DRAFT', 'COMPLETED', 'VOIDED']),
  orderType: new Set(['SALE', 'RETURN', 'QUOTE']),
  paymentStatus: new Set(['UNPAID', 'PARTIAL', 'PAID']),
  invoiceStatus: new Set(['UNINVOICED', 'INVOICED']),
  printStatus: new Set(['UNPRINTED', 'PRINTED']),
  accountType: new Set(['CASH', 'WECHAT', 'ALIPAY', 'BANK']),
  inventoryBizType: new Set(['INIT', 'SALE', 'SALE_EDIT', 'SALE_VOID', 'RETURN', 'PURCHASE', 'PURCHASE_VOID', 'PURCHASE_RETURN', 'PURCHASE_RETURN_VOID', 'STOCKTAKE']),
  fundFlowType: new Set(['SALE_RECEIPT', 'CUSTOMER_RECEIPT', 'SUPPLIER_PAYMENT', 'PURCHASE_PAYMENT', 'SUPPLIER_REFUND', 'SALE_REFUND', 'OTHER_IN', 'OTHER_OUT', 'TRANSFER']),
  fundDirection: new Set(['IN', 'OUT']),
} as const;

function decimalNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'string' && BACKUP_DECIMAL_TEXT.test(value.trim())) {
    const n = Number(value.trim());
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function checkDecimalField(row: BackupRow, field: string, label: string, opts: { allowNull?: boolean; min?: number; exclusiveMin?: boolean; max?: number } = {}): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, field) || row[field] === undefined) return null;
  const value = row[field];
  if (value === null) return opts.allowNull ? null : `${label} ${field} 不能为空`;
  const n = decimalNumber(value);
  if (n === null) return `${label} ${field} 必须为有限数值或合法十进制字符串`;
  const max = opts.max ?? BACKUP_DECIMAL_MAX;
  if (Math.abs(n) > max) return `${label} ${field} 超出可处理范围`;
  if (opts.min !== undefined) {
    if (opts.exclusiveMin ? n <= opts.min : n < opts.min) {
      return `${label} ${field} 必须${opts.exclusiveMin ? '大于' : '不小于'} ${opts.min}`;
    }
  }
  return null;
}

function checkIntegerField(row: BackupRow, field: string, label: string, min?: number): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, field) || row[field] === undefined) return null;
  const value = row[field];
  if (typeof value !== 'number' || !Number.isInteger(value)) return `${label} ${field} 必须为整数`;
  if (min !== undefined && value < min) return `${label} ${field} 必须不小于 ${min}`;
  return null;
}

function checkBooleanField(row: BackupRow, field: string, label: string): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, field) || row[field] === undefined) return null;
  if (typeof row[field] !== 'boolean') return `${label} ${field} 必须为布尔值`;
  return null;
}

function checkEnumField(row: BackupRow, field: string, label: string, allowed: Set<string>, opts: { allowNull?: boolean } = {}): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, field) || row[field] === undefined) return null;
  const value = row[field];
  if (value === null) return opts.allowNull ? null : `${label} ${field} 不能为空`;
  if (typeof value !== 'string' || !allowed.has(value)) return `${label} ${field} 不在允许的枚举范围内`;
  return null;
}

function checkDateField(row: BackupRow, field: string, label: string, opts: { allowNull?: boolean } = {}): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, field) || row[field] === undefined) return null;
  const value = row[field];
  if (value === null) return opts.allowNull ? null : `${label} ${field} 不能为空`;
  if (typeof value !== 'string' || !Number.isFinite(Date.parse(value))) return `${label} ${field} 必须为合法日期时间字符串`;
  return null;
}

function checkStringField(row: BackupRow, field: string, label: string, opts: { allowNull?: boolean; maxLength?: number } = {}): string | null {
  if (!Object.prototype.hasOwnProperty.call(row, field) || row[field] === undefined) return null;
  const value = row[field];
  if (value === null) return opts.allowNull ? null : `${label} ${field} 不能为空`;
  if (typeof value !== 'string') return `${label} ${field} 必须为字符串`;
  if (opts.maxLength && value.length > opts.maxLength) return `${label} ${field} 过长`;
  return null;
}

function firstRowError(checks: Array<string | null>): string | null {
  for (const error of checks) if (error) return error;
  return null;
}

function validateItemRows(items: BackupRow[], label: string, kind: 'sales' | 'purchase' | 'purchaseReturn' | 'stocktake'): string | null {
  for (let i = 0; i < items.length; i++) {
    const row = items[i];
    const where = `${label}第 ${i + 1} 行`;
    const checks: Array<string | null> = [
      checkIntegerField(row, 'lineNo', where, 1),
      checkStringField(row, 'productName', where, { maxLength: 200 }),
      checkStringField(row, 'spec', where, { allowNull: true }),
      checkStringField(row, 'skuCode', where, { allowNull: true }),
      checkStringField(row, 'barcode', where, { allowNull: true }),
      checkStringField(row, 'remark', where, { allowNull: true }),
    ];
    if (kind === 'stocktake') {
      checks.push(
        checkDecimalField(row, 'bookQty', where),
        checkDecimalField(row, 'actualQty', where),
        checkDecimalField(row, 'diffQty', where),
      );
    } else {
      checks.push(
        checkDecimalField(row, 'qty', where, { min: 0, exclusiveMin: true }),
        checkDecimalField(row, 'unitRate', where, { min: 0, exclusiveMin: true }),
        checkDecimalField(row, 'unitPrice', where, { min: 0 }),
        checkDecimalField(row, 'amount', where, { min: 0 }),
      );
      if (kind === 'sales') {
        checks.push(
          checkDecimalField(row, 'discountPercent', where, { min: 0, max: 100 }),
          checkDecimalField(row, 'unitCost', where, { min: 0 }),
          checkDecimalField(row, 'costAmount', where, { min: 0 }),
          checkDecimalField(row, 'grossProfit', where),
        );
      }
      if (kind === 'purchase') {
        checks.push(
          checkDecimalField(row, 'inventoryQtyBefore', where, { allowNull: true }),
          checkDecimalField(row, 'stockCostBefore', where, { allowNull: true }),
          checkDecimalField(row, 'purchasePriceBefore', where, { allowNull: true }),
        );
      }
    }
    const err = firstRowError(checks);
    if (err) return err;
  }
  return null;
}

function validateBackupBusinessRows(data: FullBackupPayload['data']): string | null {
  const validators: Array<() => string | null> = [];
  const pushRows = <T extends BackupRow>(label: string, rows: T[], fn: (row: T, where: string) => Array<string | null>) => {
    validators.push(() => {
      for (let i = 0; i < rows.length; i++) {
        const err = firstRowError(fn(rows[i], `${label}第 ${i + 1} 行`));
        if (err) return err;
      }
      return null;
    });
  };

  pushRows('备份商品', data.products, (row, w) => [
    checkStringField(row, 'name', w, { maxLength: 200 }),
    checkStringField(row, 'spec', w, { allowNull: true }),
    checkStringField(row, 'skuCode', w, { allowNull: true }),
    checkStringField(row, 'barcode', w, { allowNull: true }),
    checkDecimalField(row, 'stockQty', w),
    checkDecimalField(row, 'initialStock', w),
    checkDecimalField(row, 'minStock', w),
    checkDecimalField(row, 'purchasePrice', w, { min: 0 }),
    checkDecimalField(row, 'retailPrice', w, { min: 0 }),
    checkDecimalField(row, 'wholesalePrice', w, { min: 0 }),
    checkDecimalField(row, 'customPrice', w, { min: 0 }),
    checkDecimalField(row, 'costPrice', w, { min: 0 }),
    checkDecimalField(row, 'initialCost', w, { min: 0 }),
    checkBooleanField(row, 'isActive', w),
    checkBooleanField(row, 'hasMultiSpec', w),
    checkBooleanField(row, 'stockAlertEnabled', w),
    checkDateField(row, 'createdAt', w),
    checkDateField(row, 'updatedAt', w),
  ]);

  pushRows('备份商品规格', data.productVariants, (row, w) => [
    checkStringField(row, 'specName', w, { maxLength: 200 }),
    checkStringField(row, 'skuCode', w, { allowNull: true }),
    checkStringField(row, 'barcode', w, { allowNull: true }),
    checkDecimalField(row, 'stockQty', w),
    checkDecimalField(row, 'initialStock', w),
    checkDecimalField(row, 'purchasePrice', w, { min: 0 }),
    checkDecimalField(row, 'retailPrice', w, { min: 0 }),
    checkDecimalField(row, 'wholesalePrice', w, { min: 0 }),
    checkDecimalField(row, 'initialCost', w, { min: 0 }),
    checkIntegerField(row, 'sortOrder', w, 0),
    checkBooleanField(row, 'isDisabled', w),
  ]);

  pushRows('备份客户', data.customers, (row, w) => [
    checkStringField(row, 'name', w, { maxLength: 200 }),
    checkDecimalField(row, 'creditLimit', w, { min: 0 }),
    checkDecimalField(row, 'debtBalance', w),
    checkBooleanField(row, 'isDefaultWalkIn', w),
    checkBooleanField(row, 'isDefaultWholesale', w),
    checkBooleanField(row, 'isActive', w),
    checkBooleanField(row, 'isEnabled', w),
    checkDateField(row, 'createdAt', w),
    checkDateField(row, 'updatedAt', w),
  ]);

  pushRows('备份供应商', data.suppliers, (row, w) => [
    checkStringField(row, 'name', w, { maxLength: 200 }),
    checkDecimalField(row, 'payableBalance', w),
    checkBooleanField(row, 'isActive', w),
    checkDateField(row, 'createdAt', w),
    checkDateField(row, 'updatedAt', w),
  ]);

  pushRows('备份资金账户', data.fundAccounts, (row, w) => [
    checkStringField(row, 'name', w, { maxLength: 100 }),
    checkEnumField(row, 'type', w, BACKUP_ENUMS.accountType),
    checkDecimalField(row, 'balance', w),
    checkBooleanField(row, 'isDefault', w),
    checkBooleanField(row, 'isActive', w),
    checkDateField(row, 'createdAt', w),
  ]);

  pushRows('备份客户价格', data.customerPrices, (row, w) => [
    checkDecimalField(row, 'customPrice', w, { allowNull: true, min: 0 }),
    checkDecimalField(row, 'lastSalePrice', w, { allowNull: true, min: 0 }),
    checkDecimalField(row, 'lastDiscount', w, { min: 0, max: 100 }),
    checkDecimalField(row, 'minSalePrice', w, { allowNull: true, min: 0 }),
    checkDecimalField(row, 'maxSalePrice', w, { allowNull: true, min: 0 }),
    checkDateField(row, 'updatedAt', w),
  ]);

  pushRows('备份销售单', data.salesOrders, (row, w) => [
    checkEnumField(row, 'orderType', w, BACKUP_ENUMS.orderType),
    checkEnumField(row, 'status', w, BACKUP_ENUMS.orderStatus),
    checkEnumField(row, 'paymentStatus', w, BACKUP_ENUMS.paymentStatus),
    checkEnumField(row, 'invoiceStatus', w, BACKUP_ENUMS.invoiceStatus),
    checkEnumField(row, 'printStatus', w, BACKUP_ENUMS.printStatus),
    checkStringField(row, 'orderNo', w, { maxLength: 80 }),
    checkStringField(row, 'customerName', w, { maxLength: 200 }),
    checkDecimalField(row, 'totalQty', w, { min: 0 }),
    checkDecimalField(row, 'goodsAmount', w, { min: 0 }),
    checkDecimalField(row, 'discountPercent', w, { min: 0, max: 100 }),
    checkDecimalField(row, 'discountedAmount', w, { min: 0 }),
    checkDecimalField(row, 'freightAmount', w, { min: 0 }),
    checkDecimalField(row, 'receivableAmount', w, { min: 0 }),
    checkDecimalField(row, 'receivedAmount', w, { min: 0 }),
    checkDecimalField(row, 'unpaidAmount', w, { min: 0 }),
    checkDecimalField(row, 'costAmount', w, { min: 0 }),
    checkDecimalField(row, 'grossProfit', w),
    checkBooleanField(row, 'ledgerApplied', w),
    checkDateField(row, 'orderDate', w),
    checkDateField(row, 'createdAt', w),
    checkDateField(row, 'updatedAt', w),
    checkDateField(row, 'voidedAt', w, { allowNull: true }),
  ]);

  pushRows('备份进货单', data.purchaseOrders, (row, w) => [
    checkEnumField(row, 'status', w, BACKUP_ENUMS.orderStatus),
    checkEnumField(row, 'paymentStatus', w, BACKUP_ENUMS.paymentStatus),
    checkStringField(row, 'orderNo', w, { maxLength: 80 }),
    checkStringField(row, 'supplierName', w, { maxLength: 200 }),
    checkDecimalField(row, 'totalQty', w, { min: 0 }),
    checkDecimalField(row, 'payableAmount', w, { min: 0 }),
    checkDecimalField(row, 'paidAmount', w, { min: 0 }),
    checkDecimalField(row, 'unpaidAmount', w, { min: 0 }),
    checkDateField(row, 'orderDate', w),
    checkDateField(row, 'createdAt', w),
    checkDateField(row, 'updatedAt', w),
    checkDateField(row, 'voidedAt', w, { allowNull: true }),
  ]);

  pushRows('备份采购退货单', data.purchaseReturns, (row, w) => [
    checkEnumField(row, 'status', w, BACKUP_ENUMS.orderStatus),
    checkStringField(row, 'returnNo', w, { maxLength: 80 }),
    checkDecimalField(row, 'totalAmount', w, { min: 0 }),
    checkDecimalField(row, 'debtOffsetAmount', w, { min: 0 }),
    checkDecimalField(row, 'cashRefundAmount', w, { min: 0 }),
    checkDateField(row, 'orderDate', w),
    checkDateField(row, 'createdAt', w),
    checkDateField(row, 'voidedAt', w, { allowNull: true }),
  ]);

  pushRows('备份库存流水', data.inventoryLogs, (row, w) => [
    checkEnumField(row, 'bizType', w, BACKUP_ENUMS.inventoryBizType),
    checkDecimalField(row, 'changeQty', w),
    checkDecimalField(row, 'beforeQty', w),
    checkDecimalField(row, 'afterQty', w),
    checkDecimalField(row, 'unitCost', w, { min: 0 }),
    checkDateField(row, 'createdAt', w),
  ]);

  pushRows('备份盘点单', data.stocktakeOrders, (row, w) => [
    checkStringField(row, 'orderNo', w, { maxLength: 80 }),
    checkDateField(row, 'orderDate', w),
    checkDateField(row, 'createdAt', w),
  ]);

  pushRows('备份财务流水', data.fundFlows, (row, w) => {
    const checks: Array<string | null> = [
      checkEnumField(row, 'flowType', w, BACKUP_ENUMS.fundFlowType),
      checkEnumField(row, 'direction', w, BACKUP_ENUMS.fundDirection),
      checkEnumField(row, 'status', w, BACKUP_ENUMS.orderStatus),
      checkStringField(row, 'flowNo', w, { maxLength: 80 }),
      // v2.2.78（P1）：全额抹零的收款流水可以 amount = 0、discountAmount > 0（prepayDeduct 同理），
      // amount 只要求非负，由下方联合校验保证三项合计大于 0。
      checkDecimalField(row, 'amount', w, { min: 0 }),
      checkDecimalField(row, 'discountAmount', w, { min: 0 }),
      checkDecimalField(row, 'prepayDeduct', w, { min: 0 }),
      checkDateField(row, 'bizDate', w),
      checkDateField(row, 'voidedAt', w, { allowNull: true }),
      checkDateField(row, 'createdAt', w),
      checkDateField(row, 'updatedAt', w),
    ];
    const fieldErr = firstRowError(checks);
    if (fieldErr) return checks;
    // 三项都缺省时按 Prisma 默认值 0 处理；金额上限 9,999,999,999.99（两位小数）用定点 BigInt 求和避免浮点误差。
    const amount = decimalNumber(row.amount ?? 0);
    const discountAmount = decimalNumber(row.discountAmount ?? 0);
    const prepayDeduct = decimalNumber(row.prepayDeduct ?? 0);
    if (amount === null || discountAmount === null || prepayDeduct === null
      || toScaledBigInt(amount, 2) + toScaledBigInt(discountAmount, 2) + toScaledBigInt(prepayDeduct, 2) <= 0n) {
      checks.push(`${w} amount + discountAmount + prepayDeduct 必须大于 0`);
    }
    return checks;
  });

  pushRows('备份收款核销', data.paymentAllocations, (row, w) => [
    checkDecimalField(row, 'amount', w, { min: 0 }),
    checkDateField(row, 'createdAt', w),
  ]);

  pushRows('备份单据流水号', data.docSequences, (row, w) => [
    checkIntegerField(row, 'lastSeq', w, 0),
  ]);

  pushRows('备份打印模板', data.printTemplates, (row, w) => [
    checkStringField(row, 'name', w, { maxLength: 100 }),
    checkBooleanField(row, 'isDefault', w),
    checkDecimalField(row, 'widthMm', w, { min: 0 }),
    checkDecimalField(row, 'heightMm', w, { min: 0 }),
    checkDateField(row, 'createdAt', w),
    checkDateField(row, 'updatedAt', w),
  ]);

  const openingDebts = (data as unknown as { customerOpeningDebts?: BackupRow[] }).customerOpeningDebts;
  if (Array.isArray(openingDebts)) {
    pushRows('备份期初欠款单', openingDebts, (row, w) => [
      checkStringField(row, 'docNo', w, { maxLength: 80 }),
      checkDecimalField(row, 'amount', w),
      checkDateField(row, 'bizDate', w),
      checkDateField(row, 'createdAt', w),
      checkDateField(row, 'updatedAt', w),
    ]);
  }

  for (const validate of validators) {
    const err = validate();
    if (err) return err;
  }

  // 单据明细行（销售/进货/采购退货/盘点）按各自口径校验
  for (const [collection, label, kind] of [
    ['salesOrders', '备份销售单明细', 'sales'],
    ['purchaseOrders', '备份进货单明细', 'purchase'],
    ['stocktakeOrders', '备份盘点单明细', 'stocktake'],
  ] as const) {
    for (let i = 0; i < data[collection].length; i++) {
      const err = validateItemRows(data[collection][i].items as BackupRow[], `${label}（单据 ${i + 1}）`, kind);
      if (err) return err;
    }
  }
  for (let i = 0; i < data.purchaseReturns.length; i++) {
    const row = data.purchaseReturns[i];
    const itemErr = validateItemRows(row.items as BackupRow[], `备份采购退货明细（单据 ${i + 1}）`, 'purchaseReturn');
    if (itemErr) return itemErr;
    const allocations = row.allocations as BackupRow[];
    for (let j = 0; j < allocations.length; j++) {
      const err = checkDecimalField(allocations[j], 'amount', `备份采购退货分摊（单据 ${i + 1}）第 ${j + 1} 行`, { min: 0 });
      if (err) return err;
    }
  }
  return null;
}
