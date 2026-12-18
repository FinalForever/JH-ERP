/**
 * 新增 / 编辑商品表单的纯逻辑（与服务器 /api/products 的字段一一对应，便于单元测试）。
 *
 * 服务器字段来源：prisma Product 模型 + src/app/api/products/route.ts createProductSchema
 * 与 src/app/api/products/[id]/route.ts PATCH。只提交服务器真实支持的字段：
 * name、skuCode、category、images（≤5）、primaryUnit、barcode、spec、purchasePrice（仅有 sensitive.purchasePrice 权限时提交）、
 * retailPrice、wholesalePrice、initialStock / initialCost（仅新增；初始成本仅有 sensitive.costPrice 权限时生效）、
 * stockAlertEnabled、minStock、remark（服务器上限 500，App 限 200）、supplierName、brand、weight、origin、taxCode。
 * 多规格商品的规格 / 条码 / 价格不在 App 内编辑（请在电脑端设置）。
 */

import { matchBarcode, normalizeScanText, upcAlternative, type LookupApi, type ScanProduct } from './scan.ts';

export const COMMON_UNITS = ['个', '件', '台', '箱', '包', '袋', '瓶', '盒', '卷', '套', '只', '把', '条', '张', '片', '根', '支', '本', '双', '对', '打', '桶', '罐', '米', '千克', '斤', '吨', '升', '组', '次'];
export const REMARK_MAX = 200;
export const MAX_PRODUCT_IMAGES = 5;

export interface ProductForm {
  name: string;
  skuCode: string;
  category: string;
  images: string[];
  primaryUnit: string;
  barcode: string;
  spec: string;
  purchasePrice: number;
  retailPrice: number;
  wholesalePrice: number;
  initialStock: number;
  initialCost: number;
  stockAlertEnabled: boolean;
  minStock: number;
  remark: string;
  supplierName: string;
  brand: string;
  weight: string;
  origin: string;
  taxCode: string;
}

export function emptyProductForm(defaults: { name?: string | null; barcode?: string | null; defaultUnit?: string | null; defaultLowStockAlert?: boolean | null } = {}): ProductForm {
  return {
    name: defaults.name || '', skuCode: '', category: '', images: [], primaryUnit: defaults.defaultUnit || '', barcode: defaults.barcode || '', spec: '',
    purchasePrice: 0, retailPrice: 0, wholesalePrice: 0, initialStock: 0, initialCost: 0,
    stockAlertEnabled: defaults.defaultLowStockAlert ?? true, minStock: 10, remark: '',
    supplierName: '', brand: '', weight: '', origin: '', taxCode: '',
  };
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function productFormFromProduct(product: any): ProductForm {
  const text = (value: unknown) => (value === null || value === undefined ? '' : String(value));
  const num = (value: unknown) => { const n = Number(value); return Number.isFinite(n) ? n : 0; };
  return {
    name: text(product.name), skuCode: text(product.skuCode), category: text(product.category),
    images: Array.isArray(product.images) ? product.images.filter((item: unknown) => typeof item === 'string').slice(0, MAX_PRODUCT_IMAGES) : [],
    primaryUnit: text(product.primaryUnit) || '件', barcode: text(product.barcode), spec: text(product.spec),
    purchasePrice: num(product.purchasePrice), retailPrice: num(product.retailPrice), wholesalePrice: num(product.wholesalePrice),
    initialStock: 0, initialCost: 0, stockAlertEnabled: Boolean(product.stockAlertEnabled), minStock: num(product.minStock),
    remark: text(product.remark), supplierName: text(product.supplierName), brand: text(product.brand), weight: text(product.weight),
    origin: text(product.origin), taxCode: text(product.taxCode),
  };
}

export function validateProductForm(form: ProductForm): string | null {
  if (!form.name.trim()) return '请输入商品名称';
  if (form.name.trim().length > 120) return '商品名称不能超过 120 个字';
  if (!form.primaryUnit.trim()) return '请选择单位';
  if (form.primaryUnit.trim().length > 20) return '单位不能超过 20 个字';
  if (form.remark.length > REMARK_MAX) return `备注不能超过 ${REMARK_MAX} 个字`;
  if ([form.purchasePrice, form.retailPrice, form.wholesalePrice, form.initialCost, form.minStock].some((value) => !Number.isFinite(value) || value < 0)) return '价格、成本与预警数量不能为负数';
  if (!Number.isFinite(form.initialStock)) return '初始库存无效';
  if (form.barcode.trim().length > 64) return '条形码不能超过 64 位';
  return null;
}

const optional = (value: string) => (value.trim() ? value.trim() : null);

/** 组装提交给服务器的请求体。编辑多规格商品只提交基础资料，不覆盖规格价格与条码。 */
export function buildProductPayload(form: ProductForm, options: { canWritePurchasePrice: boolean; canWriteCostPrice: boolean; editing: boolean; hasMultiSpec: boolean }): Record<string, unknown> {
  const base: Record<string, unknown> = {
    name: form.name.trim(),
    skuCode: optional(form.skuCode),
    category: optional(form.category),
    images: form.images.slice(0, MAX_PRODUCT_IMAGES),
    remark: optional(form.remark.slice(0, REMARK_MAX)),
    supplierName: optional(form.supplierName),
    brand: optional(form.brand),
    weight: optional(form.weight),
    origin: optional(form.origin),
    taxCode: optional(form.taxCode),
    stockAlertEnabled: form.stockAlertEnabled,
    minStock: form.minStock,
  };
  if (options.editing && options.hasMultiSpec) return base;
  const single: Record<string, unknown> = {
    ...base,
    primaryUnit: form.primaryUnit.trim(),
    barcode: optional(form.barcode),
    spec: optional(form.spec),
    retailPrice: form.retailPrice,
    wholesalePrice: form.wholesalePrice,
  };
  if (options.canWritePurchasePrice) single.purchasePrice = form.purchasePrice;
  if (options.editing) return single;
  return {
    ...single,
    hasMultiSpec: false,
    initialStock: form.initialStock,
    // 初始成本留空时按进货价计（与电脑版一致：initialCost || purchasePrice）
    initialCost: options.canWriteCostPrice ? (form.initialCost || form.purchasePrice || 0) : 0,
  };
}

/** EAN-13 校验位。 */
export function ean13CheckDigit(first12: string): number {
  let sum = 0;
  for (let i = 0; i < 12; i += 1) sum += Number(first12[i]) * (i % 2 === 0 ? 1 : 3);
  return (10 - (sum % 10)) % 10;
}

/**
 * 自动生成条码：店铺设置的「自动生成条码前缀」（默认 690）+ 随机数字，补齐 EAN-13 校验位，
 * 扫码枪与相机都能识别；与 used 中已有条码不重复。
 */
export function generateBarcode(prefix?: string | null, used: Iterable<string> = [], random: () => number = Math.random): string {
  const clean = String(prefix || '').replace(/\D/g, '').slice(0, 11) || '690';
  const taken = new Set(Array.from(used, (code) => String(code).trim()));
  for (let attempt = 0; attempt < 1000; attempt += 1) {
    let body = clean;
    while (body.length < 12) body += String(Math.floor(random() * 10) % 10);
    const code = body + String(ean13CheckDigit(body));
    if (!taken.has(code)) return code;
  }
  throw new Error('无法生成不重复的条码');
}

/** 备注字数显示，如 0/200。 */
export function remarkCounter(remark: string): string {
  return `${Math.min(remark.length, REMARK_MAX)}/${REMARK_MAX}`;
}

/**
 * 条码是否已被其他商品使用（主条码、规格条码、辅助单位条码，兼容 UPC-A 前置 0）。
 * 返回已存在的商品（排除正在编辑的 excludeId），没有则返回 null。
 */
export async function findProductByBarcode(api: LookupApi, rawCode: string, excludeId?: string | null): Promise<{ id: string; name: string; specName?: string } | null> {
  const code = normalizeScanText(rawCode) || String(rawCode || '').trim();
  if (!code) return null;
  const data = await api.get<{ items?: ScanProduct[] }>('/api/products', { q: code, page: 1, pageSize: 20 });
  let result = matchBarcode(data?.items || [], code);
  const alt = upcAlternative(code);
  if (result.kind === 'none' && alt) {
    const retry = await api.get<{ items?: ScanProduct[] }>('/api/products', { q: alt, page: 1, pageSize: 20 });
    result = matchBarcode(retry?.items || [], code);
  }
  if (result.kind === 'none' || result.product.id === excludeId) return null;
  return { id: result.product.id, name: result.product.name, specName: result.kind === 'variant' ? result.variant.specName : undefined };
}
