import { z } from 'zod';
import { isValidImageUploadReference } from '@/lib/upload-reference.mjs';

const productFieldConfigSchema = z.object({
  barcode: z.boolean().optional(), skuCode: z.boolean().optional(), category: z.boolean().optional(),
  supplierName: z.boolean().optional(), brand: z.boolean().optional(), weight: z.boolean().optional(),
  origin: z.boolean().optional(), taxCode: z.boolean().optional(), remark: z.boolean().optional(),
  images: z.boolean().optional(), spec: z.boolean().optional(),
  customAttributes: z.array(z.object({
    id: z.string().min(1).max(100), name: z.string().min(1).max(100),
    type: z.enum(['select', 'input']), options: z.array(z.string().max(200)).max(100), enabled: z.boolean(),
  }).strict()).max(100).optional(),
}).strict().nullable();

const settingsFieldSchemas = {
  orgAccount: z.string().min(1).max(64).regex(/^[A-Za-z0-9._-]+$/),
  orgEmail: z.union([z.literal(''), z.string().email().max(254)]),
  shopName: z.string().max(200), shopAddress: z.string().max(1000), shopPhone: z.string().max(100),
  shopLogoUrl: z.union([z.null(), z.literal(''), z.string().refine(isValidImageUploadReference, 'Logo 必须使用本站上传的图片')]),
  shopStampUrl: z.union([z.null(), z.literal(''), z.string().refine(isValidImageUploadReference, '印章必须使用本站上传的图片')]),
  defaultUnit: z.string().min(1).max(50), barcodePrefix: z.string().max(11),
  enableMultiUnit: z.boolean(), enableMultiSpec: z.boolean(), defaultLowStockAlert: z.boolean(),
  productFieldConfig: productFieldConfigSchema,
  defaultCustomerName: z.string().max(200), defaultWholesaleCustomerName: z.string().max(200),
  showUnpaidSalesOrders: z.boolean(), enableCreditLimitWarn: z.boolean(), defaultPaymentTerms: z.string().max(100),
  priceRefMode: z.enum(['LATEST', 'COST', 'PURCHASE', 'HISTORY_RANGE']),
  autoFillCustomerPrice: z.boolean(), allowNegativeStock: z.boolean(), enableLineDiscount: z.boolean(),
  warnBelowPurchasePrice: z.boolean(), mergeSameProductOnScan: z.boolean(), defaultFullPayment: z.boolean(),
  showProfitOnSalesOrder: z.boolean(), salesPriceHintFields: z.array(z.string()).max(20),
  enableMultiSpecBatch: z.boolean(), roundingRule: z.enum(['NONE', 'DROP_FEN', 'DROP_JIAO', 'ROUND_YUAN']),
  autoCreateProduct: z.boolean(), priceIncludesTax: z.boolean(),
  showPurchasePriceInQuickPrice: z.boolean(),
  priceDecimals: z.number().int().min(0).max(4), qtyDecimals: z.number().int().min(0).max(4),
} satisfies Record<string, z.ZodType>;

/** The field schemas are the allowlist as well as the validation rules: the two cannot drift apart. */
export const SETTINGS_FIELD_NAMES: readonly string[] = Object.freeze(Object.keys(settingsFieldSchemas));

export function validateSettingsPatch(input: unknown): { success: true; data: Record<string, unknown> } | { success: false; error: string } {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { success: false, error: '设置内容必须是对象' };
  const data: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(input)) {
    if (!Object.prototype.hasOwnProperty.call(settingsFieldSchemas, key)) return { success: false, error: `不支持的设置项：${key}` };
    const schema = settingsFieldSchemas[key as keyof typeof settingsFieldSchemas];
    const result = schema.safeParse(value);
    if (!result.success) return { success: false, error: `设置项 ${key} 格式无效` };
    data[key] = result.data;
  }
  return { success: true, data };
}
