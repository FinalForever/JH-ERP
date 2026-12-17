import { round2 } from './money';
import {
  assertLineAmountWithinLimit,
  assertQtyWithinLimit,
  assertUnitRateWithinLimit,
} from './order-amount-limits';

/** v1.50：辅助单位上限（编辑页、新建/修改接口、导入统一使用） */
export const MAX_AUX_UNITS = 2;

export interface ProductOrderUnitOption {
  unit: string;
  rate: number;
  barcode?: string | null;
  purchasePrice?: number | null;
  retailPrice?: number | null;
  wholesalePrice?: number | null;
}

export interface ProductOrderUnitSource {
  primaryUnit?: unknown;
  multiUnits?: unknown;
  barcode?: unknown;
  purchasePrice?: unknown;
  retailPrice?: unknown;
  wholesalePrice?: unknown;
}

export interface VariantOrderUnitSource {
  barcode?: unknown;
  purchasePrice?: unknown;
  retailPrice?: unknown;
  wholesalePrice?: unknown;
  subPrices?: unknown;
}

function asRecord(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : null;
}

function finiteNumber(value: unknown): number | null {
  const parsed = Number(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function positiveNumber(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed > 0 ? parsed : null;
}

function optionalPrice(value: unknown): number | null {
  const parsed = finiteNumber(value);
  return parsed !== null && parsed >= 0 ? parsed : null;
}

function asUnitOption(value: unknown): ProductOrderUnitOption | null {
  const record = asRecord(value);
  if (!record) return null;
  const unit = typeof record.unit === 'string' ? record.unit.trim() : '';
  const rate = positiveNumber(record.rate);
  if (!unit || rate === null) return null;
  return {
    unit,
    rate,
    barcode: typeof record.barcode === 'string' ? record.barcode : null,
    purchasePrice: optionalPrice(record.purchasePrice),
    retailPrice: optionalPrice(record.retailPrice),
    wholesalePrice: optionalPrice(record.wholesalePrice),
  };
}

function variantSubPrices(variant?: VariantOrderUnitSource | null): ProductOrderUnitOption[] {
  if (!Array.isArray(variant?.subPrices)) return [];
  return variant.subPrices.map(asUnitOption).filter((value): value is ProductOrderUnitOption => value !== null);
}

/**
 * Build the selectable units from the product's saved configuration. Product multiUnits define
 * which units exist; a selected variant's subPrices override its conversion/price details.
 */
export function getProductOrderUnitOptions(
  product: ProductOrderUnitSource,
  variant?: VariantOrderUnitSource | null,
  enableMultiUnit = true
): ProductOrderUnitOption[] {
  const primaryUnit = typeof product.primaryUnit === 'string' && product.primaryUnit.trim()
    ? product.primaryUnit.trim()
    : '件';
  const primaryPrice = (field: 'purchasePrice' | 'retailPrice' | 'wholesalePrice') =>
    optionalPrice(variant?.[field]) ?? optionalPrice(product[field]);
  const options: ProductOrderUnitOption[] = [{
    unit: primaryUnit,
    rate: 1,
    barcode: typeof variant?.barcode === 'string' ? variant.barcode : typeof product.barcode === 'string' ? product.barcode : null,
    purchasePrice: primaryPrice('purchasePrice'),
    retailPrice: primaryPrice('retailPrice'),
    wholesalePrice: primaryPrice('wholesalePrice'),
  }];
  if (!enableMultiUnit || !Array.isArray(product.multiUnits)) return options;

  const subPrices = variantSubPrices(variant);
  const seen = new Set([primaryUnit]);
  for (const rawUnit of product.multiUnits) {
    const configured = asUnitOption(rawUnit);
    if (!configured || seen.has(configured.unit)) continue;
    seen.add(configured.unit);
    const variantPrice = subPrices.find((entry) => entry.unit === configured.unit);
    options.push({
      ...configured,
      rate: variantPrice?.rate ?? configured.rate,
      barcode: variantPrice?.barcode ?? configured.barcode,
      purchasePrice: variantPrice?.purchasePrice ?? configured.purchasePrice,
      retailPrice: variantPrice?.retailPrice ?? configured.retailPrice,
      wholesalePrice: variantPrice?.wholesalePrice ?? configured.wholesalePrice,
    });
  }
  return options;
}

export function withHistoricalOrderUnit(
  options: ProductOrderUnitOption[],
  unit: string,
  rate: number
): ProductOrderUnitOption[] {
  if (options.some((option) => option.unit === unit && Math.abs(option.rate - rate) < 0.0001)) return options;
  if (!unit.trim() || !Number.isFinite(rate) || rate <= 0) return options;
  return [...options, { unit, rate }];
}

/** Validate a submitted unit/rate pair against current product configuration. */
export function assertConfiguredOrderUnit(
  product: ProductOrderUnitSource,
  variant: VariantOrderUnitSource | null | undefined,
  unit: string,
  rate: number,
  enableMultiUnit = true,
  historical?: { unit: string; rate: number }
): ProductOrderUnitOption {
  const normalizedUnit = String(unit || '').trim();
  const normalizedRate = Number(rate);
  if (!normalizedUnit || !Number.isFinite(normalizedRate) || normalizedRate <= 0) {
    throw new Error('商品单位或换算率无效');
  }
  const configured = getProductOrderUnitOptions(product, variant, enableMultiUnit).find(
    (option) => option.unit === normalizedUnit && Math.abs(option.rate - normalizedRate) < 0.0001
  );
  if (configured) return configured;
  if (
    historical && historical.unit === normalizedUnit &&
    Number.isFinite(historical.rate) && Math.abs(historical.rate - normalizedRate) < 0.0001
  ) {
    return { unit: normalizedUnit, rate: normalizedRate };
  }
  throw new Error(`商品“${normalizedUnit}”不是该商品已配置的单位或换算率不匹配`);
}

const positivePrice = (value: number | null | undefined) => (value !== null && value !== undefined && value > 0 ? value : null);

/** v1.39：单位价格为 0 视为「未设置」，按「主单位价 × 换算率」计算（与商品编辑页提示一致） */
export function getSalesUnitPrice(option: ProductOrderUnitOption, baseUnitPrice: number): number {
  const explicit = positivePrice(option.wholesalePrice) ?? positivePrice(option.retailPrice);
  return round2(explicit ?? Number(baseUnitPrice) * option.rate);
}

export function getPurchaseUnitPrice(option: ProductOrderUnitOption, baseUnitPrice: number): number {
  return round2(positivePrice(option.purchasePrice) ?? Number(baseUnitPrice) * option.rate);
}

/** v1.39：按商品档案的「开单默认单位」选中单位；未设置或已失效时用主单位 */
export function pickDefaultUnitOption(options: ProductOrderUnitOption[], preferredUnit?: string | null): ProductOrderUnitOption {
  const unit = String(preferredUnit || '').trim();
  return ((unit && options.find((option) => option.unit === unit)) || options[0])!;
}

/** The line amount uses the selected-unit price; stock/cost use converted base quantity. */
export function calculateOrderLineTotals(input: {
  qty: number;
  unitRate: number;
  unitPrice: number;
  discountPercent?: number;
  /** v2.1.93：仅用于超限提示里的「第 N 行」，不影响计算 */
  lineNo?: number;
}) {
  const qty = Number(input.qty);
  const unitRate = Number(input.unitRate);
  const unitPrice = Number(input.unitPrice);
  const discountPercent = input.discountPercent === undefined ? 100 : Number(input.discountPercent);
  if (!Number.isFinite(qty) || qty <= 0) throw new Error('数量必须大于 0');
  // SalesOrderItem.qty is Decimal(12,2); never calculate money from a quantity
  // that the database would silently round when persisting the line.
  if (Math.abs(qty - round2(qty)) > 1e-9) throw new Error('数量最多支持 2 位小数');
  if (!Number.isFinite(unitRate) || unitRate <= 0) throw new Error('单位换算率必须大于 0');
  if (!Number.isFinite(unitPrice) || unitPrice < 0) throw new Error('单价不能为负');
  if (Math.abs(unitPrice - round2(unitPrice)) > 1e-9) throw new Error('单价最多支持 2 位小数');
  if (!Number.isFinite(discountPercent) || discountPercent < 0 || discountPercent > 100) {
    throw new Error('折扣比例必须在 0 到 100 之间');
  }
  if (Math.abs(discountPercent - round2(discountPercent)) > 1e-9) throw new Error('折扣比例最多支持 2 位小数');
  // v2.1.93：数量 / 换算率 / 行金额都要装得进列（Decimal(12,2)/(12,4)），否则到写库时才 500
  assertQtyWithinLimit(qty);
  assertUnitRateWithinLimit(unitRate);
  const baseQty = round2(qty * unitRate);
  if (baseQty <= 0) throw new Error('换算后基础数量必须大于 0');
  assertQtyWithinLimit(baseQty, '数量 × 单位换算率');
  const amount = round2(qty * unitPrice * discountPercent / 100);
  assertLineAmountWithinLimit(amount, input.lineNo ?? 1);
  return {
    qty: round2(qty),
    baseQty,
    unitRate,
    unitPrice: round2(unitPrice),
    amount,
  };
}
