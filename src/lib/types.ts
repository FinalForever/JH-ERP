import type { SalesPriceHintField } from './sales-price-hint';

export type Role = 'ADMIN' | 'STAFF';

export interface CurrentUser {
  id: string;
  username: string;
  name: string;
  role: Role;
  roleLabel?: string | null;
  permissions?: Record<string, boolean> | null;
  isSuperAdmin?: boolean;
  totpEnabled?: boolean;
}

export interface CustomProductAttr {
  id: string;
  name: string;
  type: 'select' | 'input';
  options: string[];
  enabled: boolean;
}

export interface ProductFieldConfig {
  barcode: boolean;
  skuCode?: boolean;
  category: boolean;
  supplierName: boolean;
  brand: boolean;
  weight: boolean;
  origin: boolean;
  taxCode: boolean;
  remark: boolean;
  images: boolean;
  spec: boolean;
  customAttributes: CustomProductAttr[];
}

export const DEFAULT_PRODUCT_FIELD_CONFIG: ProductFieldConfig = {
  barcode: true,
  category: false,
  supplierName: false,
  brand: true,
  weight: false,
  origin: false,
  taxCode: true,
  remark: true,
  images: true,
  spec: true,
  customAttributes: [],
};

export interface SystemSettings {
  orgAccount?: string;
  orgEmail?: string;
  shopName: string;
  shopAddress: string;
  shopPhone: string;
  shopLogoUrl?: string | null;
  shopStampUrl: string | null;
  defaultUnit: string;
  barcodePrefix: string;
  enableMultiUnit: boolean;
  enableMultiSpec: boolean;
  defaultLowStockAlert: boolean;
  productFieldConfig?: ProductFieldConfig | null;
  defaultCustomerName: string;
  defaultWholesaleCustomerName?: string;
  showUnpaidSalesOrders: boolean;
  enableCreditLimitWarn: boolean;
  defaultPaymentTerms: string;
  priceRefMode: 'LATEST' | 'COST' | 'PURCHASE' | 'HISTORY_RANGE';
  autoFillCustomerPrice: boolean;
  allowNegativeStock: boolean;
  enableLineDiscount: boolean;
  warnBelowPurchasePrice: boolean;
  mergeSameProductOnScan: boolean;
  defaultFullPayment: boolean;
  showProfitOnSalesOrder: boolean;
  salesPriceHintFields?: SalesPriceHintField[];
  enableMultiSpecBatch: boolean;
  roundingRule: 'NONE' | 'DROP_FEN' | 'DROP_JIAO' | 'ROUND_YUAN';
  autoCreateProduct: boolean;
  priceIncludesTax: boolean;
  showPurchasePriceInQuickPrice?: boolean;
  priceDecimals: number;
  qtyDecimals: number;
}

export interface ProductVariantSubPrice {
  unit: string;
  rate: number;
  barcode?: string;
  purchasePrice?: number;
  retailPrice?: number;
  wholesalePrice?: number;
}

export interface ProductVariantItem {
  id?: string;
  productId?: string;
  specName: string;
  skuCode?: string | null;
  taxCode?: string | null;
  barcode?: string | null;
  image?: string | null;
  purchasePrice?: number;
  retailPrice: number;
  wholesalePrice: number;
  subPrices?: ProductVariantSubPrice[] | null;
  initialStock?: number;
  initialCost?: number;
  stockQty: number;
  isDisabled?: boolean;
  sortOrder?: number;
}

export interface ProductItem {
  id: string;
  name: string;
  pinyin: string;
  barcode: string | null;
  skuCode: string | null;
  category?: string | null;
  supplierName?: string | null;
  brand: string | null;
  weight?: string | null;
  origin?: string | null;
  taxCode: string | null;
  customAttrs?: Record<string, string> | null;
  remark: string | null;
  primaryUnit: string;
  multiUnits: Array<{ unit: string; rate: number; barcode?: string; purchasePrice?: number; retailPrice?: number; wholesalePrice?: number }> | null;
  /** v1.39：开单默认单位（空 = 主单位） */
  defaultSalesUnit?: string | null;
  defaultPurchaseUnit?: string | null;
  spec: string | null;
  specLabel?: string | null;
  hasMultiSpec: boolean;
  variants?: ProductVariantItem[];
  images: string[];
  purchasePrice?: number;
  costPrice?: number;
  initialCost?: number;
  retailPrice: number;
  wholesalePrice: number;
  customPrice: number;
  stockAlertEnabled: boolean;
  minStock: number;
  initialStock: number;
  stockQty: number;
  customerPrice?: {
    customPrice: number | null;
    lastSalePrice: number | null;
    lastDiscount: number;
    minSalePrice: number | null;
    maxSalePrice: number | null;
  } | null;
  /** v1.37：多规格商品按 variantId 分别返回的客户历史价（每基本单位） */
  variantCustomerPrices?: Record<string, {
    customPrice: number | null;
    lastSalePrice: number | null;
    lastDiscount: number;
    minSalePrice: number | null;
    maxSalePrice: number | null;
  } | null>;
  historyMinPrice?: number | null;
  historyMaxPrice?: number | null;
}

export interface CustomerItem {
  id: string;
  name: string;
  pinyin: string;
  phone: string | null;
  contact: string | null;
  address: string | null;
  creditLimit: number;
  debtBalance: number;
  isDefaultWalkIn: boolean;
  isDefaultWholesale?: boolean;
  paymentTerms?: string | null;
  remark: string | null;
  /** v2.1.23：false = 已停用（开单不可选） */
  isEnabled?: boolean;
}

export interface SalesOrderRow {
  id: string;
  orderNo: string;
  orderType: 'SALE' | 'RETURN' | 'QUOTE';
  status: 'DRAFT' | 'COMPLETED' | 'VOIDED';
  orderDate: string;
  updatedAt?: string;
  customerId: string;
  customerName: string;
  salespersonId: string | null;
  salespersonName: string;
  creatorName: string;
  totalQty: number;
  goodsAmount: number;
  discountPercent: number;
  discountedAmount: number;
  freightAmount: number;
  receivableAmount: number;
  receivedAmount: number;
  unpaidAmount: number;
  grossProfit?: number;
  paymentStatus: 'UNPAID' | 'PARTIAL' | 'PAID';
  invoiceStatus: 'UNINVOICED' | 'INVOICED';
  printStatus: 'UNPRINTED' | 'PRINTED';
  accountId: string | null;
  deliveryCompany: string | null;
  trackingNo: string | null;
  deliveryAddress: string | null;
  receiverName: string | null;
  receiverPhone: string | null;
  remark: string | null;
  attachments: string[];
  items: Array<{
    id: string;
    lineNo: number;
    productId: string;
    variantId?: string | null;
    productName: string;
    spec: string | null;
    skuCode: string | null;
    barcode: string | null;
    unit: string;
    unitRate: number;
    qty: number;
    unitPrice: number;
    discountPercent: number;
    amount: number;
    grossProfit?: number;
    remark: string | null;
    product?: {
      primaryUnit?: string;
      multiUnits?: ProductItem['multiUnits'];
      purchasePrice?: number;
      retailPrice?: number;
      wholesalePrice?: number;
      variants?: ProductVariantItem[];
      brand?: string | null;
      category?: string | null;
      supplierName?: string | null;
      weight?: string | null;
      origin?: string | null;
      taxCode?: string | null;
      images?: string[];
      customAttrs?: Record<string, string> | null;
    } | null;
  }>;
}

export function fmtMoney(val: number | string | null | undefined, decimals = 2): string {
  const num = Number(val ?? 0);
  if (!Number.isFinite(num)) return (0).toFixed(decimals);
  return num.toLocaleString('zh-CN', {
    minimumFractionDigits: decimals,
    maximumFractionDigits: decimals,
  });
}

/**
 * 敏感金额展示：v2.1.91 —— 无 `sensitive.purchasePrice` 时服务端下发的明细行 `unitPrice` / `amount`
 * 会被整体剔除（不是 0），展示层要显示“\*\*\*”而不是 ¥0.00（更不能显示 NaN）。
 */
export function fmtMaskedMoney(val: number | string | null | undefined, decimals = 2): string {
  if (val === undefined || val === null || val === '') return '***';
  const num = Number(val);
  return Number.isFinite(num) ? fmtMoney(num, decimals) : '***';
}

export function toChineseMoney(n: number): string {
  if (!Number.isFinite(n)) return '零元整';
  const fraction = ['角', '分'];
  const digit = ['零', '壹', '贰', '叁', '肆', '伍', '陆', '柒', '捌', '玖'];
  const unit = [
    ['元', '万', '亿'],
    ['', '拾', '佰', '仟'],
  ];
  const head = n < 0 ? '负' : '';
  // v2.2.00：先统一四舍五入到整数分再拆分。旧写法用 `Math.floor(num * 10 * 10^i) % 10` 做浮点取整，
  // 19.99 这类金额会因 IEEE-754 误差少 1 分（变成 19.98）；-0.001 取整到分后为 0，也不能输出「负零元整」。
  const cents = Math.round(Math.abs(n) * 100);
  if (cents === 0) return '零元整';
  let s = '';
  const jiao = Math.floor(cents / 10) % 10;
  const fen = cents % 10;
  if (jiao > 0) s += digit[jiao] + fraction[0];
  if (fen > 0) s += digit[fen] + fraction[1];
  s = s || '整';
  let yuan = Math.floor(cents / 100);
  for (let i = 0; i < unit[0].length && yuan > 0; i++) {
    let p = '';
    for (let j = 0; j < unit[1].length && yuan > 0; j++) {
      p = digit[yuan % 10] + unit[1][j] + p;
      yuan = Math.floor(yuan / 10);
    }
    s = p.replace(/(零.)*零$/, '').replace(/^$/, '零') + unit[0][i] + s;
  }
  return (
    head +
    s
      .replace(/(零.)*零元/, '元')
      .replace(/(零.)+/g, '零')
      .replace(/^整$/, '零元整')
  );
}
