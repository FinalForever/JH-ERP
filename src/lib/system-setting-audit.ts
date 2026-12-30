export const SYSTEM_SETTING_LABELS = {
  orgAccount: '主账号标识',
  orgEmail: '绑定邮箱',
  shopName: '店铺名称',
  shopAddress: '店铺地址',
  shopPhone: '店铺电话',
  shopLogoUrl: '店铺 Logo',
  shopStampUrl: '店铺印章',
  defaultUnit: '默认主单位',
  barcodePrefix: '商品条码前缀',
  enableMultiUnit: '启用多单位',
  enableMultiSpec: '启用多规格',
  defaultLowStockAlert: '默认低库存预警阈值',
  productFieldConfig: '商品字段配置',
  defaultCustomerName: '默认零售客户名称',
  defaultWholesaleCustomerName: '默认批发客户名称',
  showUnpaidSalesOrders: '客户详情显示未结销售单',
  enableCreditLimitWarn: '启用信用额度预警',
  defaultPaymentTerms: '默认付款账期',
  priceRefMode: '价格参考模式',
  autoFillCustomerPrice: '自动填充客户价',
  allowNegativeStock: '允许负库存',
  enableLineDiscount: '启用单行折扣',
  warnBelowPurchasePrice: '低于进价时预警',
  mergeSameProductOnScan: '扫码合并相同商品',
  defaultFullPayment: '默认全额付款',
  showProfitOnSalesOrder: '销售单显示毛利',
  salesPriceHintFields: '开单价格提示显示内容',
  enableMultiSpecBatch: '启用多规格批次',
  roundingRule: '金额舍入规则',
  autoCreateProduct: '自动创建商品',
  priceIncludesTax: '价格含税',
  showPurchasePriceInQuickPrice: '快速查价显示进货价（仅老板）',
  priceDecimals: '价格小数位数',
  qtyDecimals: '数量小数位数',
} as const;

const SETTINGS_UPDATE_SUMMARY_PREFIX = '管理员更新了系统配置项：';
const EXISTING_LABELS = new Set<string>(Object.values(SYSTEM_SETTING_LABELS));

function getSystemSettingLabel(keyOrLabel: string): string {
  if (Object.prototype.hasOwnProperty.call(SYSTEM_SETTING_LABELS, keyOrLabel)) {
    return SYSTEM_SETTING_LABELS[keyOrLabel as keyof typeof SYSTEM_SETTING_LABELS];
  }
  if (EXISTING_LABELS.has(keyOrLabel)) return keyOrLabel;
  return '未识别配置项';
}

export function formatSystemSettingLabels(keys: readonly string[]): string {
  return keys.map(getSystemSettingLabel).join('、');
}

export function formatSystemSettingAuditSummary(keys: readonly string[]): string {
  return `${SETTINGS_UPDATE_SUMMARY_PREFIX}${formatSystemSettingLabels(keys)}`;
}

/** Translate both legacy summaries (English keys) and current Chinese summaries. */
export function formatAuditLogSummary(action: string, summary: string): string {
  if (action !== 'SETTINGS_UPDATE' || !summary.startsWith(SETTINGS_UPDATE_SUMMARY_PREFIX)) {
    return summary;
  }

  const content = summary.slice(SETTINGS_UPDATE_SUMMARY_PREFIX.length);
  if (!content.trim()) return summary;

  const labels = content
    .split(/[,，、]/)
    .map((part) => part.trim())
    .filter(Boolean)
    .map(getSystemSettingLabel);

  return `${SETTINGS_UPDATE_SUMMARY_PREFIX}${labels.join('、')}`;
}
