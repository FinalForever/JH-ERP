/**
 * 开单明细行（销售 / 进货 / 盘点）的纯计算逻辑。
 * 单位换算、默认单位、单位价格与金额计算规则与服务器 / 电脑版保持一致：
 *   src/lib/order-units.ts（getProductOrderUnitOptions / getSalesUnitPrice / getPurchaseUnitPrice /
 *   pickDefaultUnitOption / calculateOrderLineTotals）、src/lib/sales-product-selection.ts、
 *   SalesOrderEditor.applyProductToRow 与 PurchasesView.applyProductToRow。
 * 这里不直接 import 那些文件，是因为它们依赖 Prisma 生成的枚举，App 包与 node --test 都不应依赖 prisma generate。
 */

export interface UnitOption {
  unit: string;
  rate: number;
  barcode?: string | null;
  purchasePrice?: number | null;
  retailPrice?: number | null;
  wholesalePrice?: number | null;
}

export interface PriceRecord {
  customPrice: number | null;
  lastSalePrice: number | null;
  lastDiscount: number;
  minSalePrice: number | null;
  maxSalePrice: number | null;
}

export interface LineVariant {
  id?: string;
  specName: string;
  skuCode?: string | null;
  barcode?: string | null;
  taxCode?: string | null;
  purchasePrice?: number | null;
  retailPrice?: number | null;
  wholesalePrice?: number | null;
  subPrices?: unknown;
  stockQty?: number | null;
  isDisabled?: boolean | null;
}

export interface LineProduct {
  id: string;
  name: string;
  spec?: string | null;
  skuCode?: string | null;
  barcode?: string | null;
  primaryUnit?: string | null;
  multiUnits?: unknown;
  defaultSalesUnit?: string | null;
  defaultPurchaseUnit?: string | null;
  hasMultiSpec?: boolean | null;
  purchasePrice?: number | null;
  retailPrice?: number | null;
  wholesalePrice?: number | null;
  stockQty?: number | null;
  images?: string[] | null;
  variants?: LineVariant[] | null;
  customerPrice?: PriceRecord | null;
  variantCustomerPrices?: Record<string, PriceRecord | null> | null;
}

export interface OrderLine {
  key: string;
  productId: string;
  variantId: string | null;
  productName: string;
  spec: string;
  skuCode: string;
  barcode: string;
  unit: string;
  unitRate: number;
  unitOptions: UnitOption[];
  /** 每基本单位价格（切换单位时按换算率重新计算） */
  basePrice: number;
  priceFromCustomer: boolean;
  qty: number;
  unitPrice: number;
  discountPercent: number;
  stockQty: number | null;
  remark: string;
  image?: string | null;
}

// v2.2.75-fix8：与服务端 src/lib/money.ts 保持完全一致的十进制 BigInt 舍入语义（1.005 -> 1.01）
export const round2 = (value: number): number => {
  if (!Number.isFinite(value) || value === 0) return 0;
  const abs = Math.abs(value);
  if (abs >= 9007199254740992) return value;
  const str = abs >= 1e12 && abs < 1e21 ? abs.toFixed(2) : abs.toString();
  const [mantissa, expPart] = str.split('e');
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const dotIdx = mantissa.indexOf('.');
  const digits = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx) + mantissa.slice(dotIdx + 1);
  const fracLen = dotIdx === -1 ? 0 : mantissa.length - dotIdx - 1;
  const shift = exp - fracLen + 2;
  let cents: bigint;
  if (shift >= 0) {
    cents = BigInt(digits + '0'.repeat(shift));
  } else {
    const cut = digits.length + shift;
    if (cut < 0) {
      cents = 0n;
    } else {
      const intPart = cut === 0 ? 0n : BigInt(digits.slice(0, cut));
      const roundDigit = digits.charCodeAt(cut) - 48;
      cents = roundDigit >= 5 ? intPart + 1n : intPart;
    }
  }
  if (cents === 0n) return 0;
  const whole = cents / 100n;
  const rem = cents % 100n;
  const sign = value < 0 ? '-' : '';
  return rem === 0n ? Number(`${sign}${whole}`) : Number(`${sign}${whole}.${rem.toString().padStart(2, '0')}`);
};

/**
 * v2.1.91：盘点扫码的累加量（主单位）。
 * 扫到辅单位条码（1 箱 = 24 瓶）时，条码解析出的单位是「箱」，`buildLine` 把该单位的换算率放进 `unitRate`；
 * 盘点实盘一律按主单位记账，所以一次扫描应累加 `unitRate` 个主单位，而不是固定 +1。
 * 主单位条码（换算率 1）或换算率异常（非正数 / 非数字）时按 1 个主单位处理。
 */
export function stocktakeScanDelta(unitRate: unknown): number {
  const rate = Number(unitRate);
  if (!Number.isFinite(rate) || rate <= 0) return 1;
  return round2(rate);
}
const finite = (v: unknown): number | null => { const n = Number(v); return v === null || v === undefined || v === '' || !Number.isFinite(n) ? null : n; };
const optionalPrice = (v: unknown) => { const n = finite(v); return n !== null && n >= 0 ? n : null; };
const positive = (v: number | null | undefined) => (v !== null && v !== undefined && v > 0 ? v : null);

/**
 * 折扣率解析（v2.1.91）：只在「确实没有折扣数据」时回退 100，合法的 `0` / `'0'`（整单/整行免单）原样保留。
 *
 * 两种旧写法都错：
 *   · `Number(value) || 100` —— 把合法的 `0`（免单）吞回 100；
 *   · `Number.isFinite(Number(value))` —— `Number(null) === 0`、`Number('') === 0`、`Number('   ') === 0`
 *     都被判成「有限数」，于是「没有折扣数据」变成 0%（免费），这是 v2.1.90 引入的回归。
 */
export function resolveDiscountPercent(value: unknown): number {
  if (value === null || value === undefined) return 100;
  if (typeof value === 'string' && value.trim() === '') return 100;
  const num = Number(value);
  return Number.isFinite(num) ? num : 100;
}

function asUnitOption(value: unknown): UnitOption | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const record = value as Record<string, unknown>;
  const unit = typeof record.unit === 'string' ? record.unit.trim() : '';
  const rate = finite(record.rate);
  if (!unit || rate === null || rate <= 0) return null;
  return {
    unit,
    rate,
    barcode: typeof record.barcode === 'string' ? record.barcode : null,
    purchasePrice: optionalPrice(record.purchasePrice),
    retailPrice: optionalPrice(record.retailPrice),
    wholesalePrice: optionalPrice(record.wholesalePrice),
  };
}

export function getUnitOptions(product: LineProduct, variant?: LineVariant | null, enableMultiUnit = true): UnitOption[] {
  const primaryUnit = typeof product.primaryUnit === 'string' && product.primaryUnit.trim() ? product.primaryUnit.trim() : '件';
  const primaryPrice = (field: 'purchasePrice' | 'retailPrice' | 'wholesalePrice') => optionalPrice(variant?.[field]) ?? optionalPrice(product[field]);
  const options: UnitOption[] = [{
    unit: primaryUnit,
    rate: 1,
    barcode: variant?.barcode ?? product.barcode ?? null,
    purchasePrice: primaryPrice('purchasePrice'),
    retailPrice: primaryPrice('retailPrice'),
    wholesalePrice: primaryPrice('wholesalePrice'),
  }];
  if (!enableMultiUnit || !Array.isArray(product.multiUnits)) return options;
  const subPrices = Array.isArray(variant?.subPrices) ? (variant!.subPrices as unknown[]).map(asUnitOption).filter((v): v is UnitOption => v !== null) : [];
  const seen = new Set([primaryUnit]);
  for (const raw of product.multiUnits as unknown[]) {
    const configured = asUnitOption(raw);
    if (!configured || seen.has(configured.unit)) continue;
    seen.add(configured.unit);
    const sub = subPrices.find((entry) => entry.unit === configured.unit);
    options.push({
      ...configured,
      rate: sub?.rate ?? configured.rate,
      barcode: sub?.barcode ?? configured.barcode,
      purchasePrice: sub?.purchasePrice ?? configured.purchasePrice,
      retailPrice: sub?.retailPrice ?? configured.retailPrice,
      wholesalePrice: sub?.wholesalePrice ?? configured.wholesalePrice,
    });
  }
  return options;
}

export function pickDefaultUnit(options: UnitOption[], preferred?: string | null): UnitOption {
  const unit = String(preferred || '').trim();
  return (unit && options.find((option) => option.unit === unit)) || options[0];
}

export function salesUnitPrice(option: UnitOption, basePrice: number): number {
  return round2(positive(option.wholesalePrice) ?? positive(option.retailPrice) ?? Number(basePrice) * option.rate);
}

export function purchaseUnitPrice(option: UnitOption, basePrice: number): number {
  return round2(positive(option.purchasePrice) ?? Number(basePrice) * option.rate);
}

let keySeed = 0;
export function newLineKey(): string {
  keySeed += 1;
  return `l${Date.now().toString(36)}${keySeed}`;
}

export type LineMode = 'sale' | 'purchase';

/**
 * 选中商品（及规格）后生成明细行。
 * 销售：客户上次成交价（开启「自动带出客户价」时）> 客户专属价 > 规格/商品批发价 > 零售价；
 * 进货：规格/商品进货价；单位取商品档案的「开单默认销售/进货单位」。
 */
export function buildLine(
  product: LineProduct,
  variant: LineVariant | null,
  mode: LineMode,
  options: { enableMultiUnit?: boolean; autoFillCustomerPrice?: boolean; unit?: { unit: string; rate: number } | null } = {},
): OrderLine {
  const unitOptions = getUnitOptions(product, variant, options.enableMultiUnit !== false);
  const preferred = options.unit?.unit || (mode === 'sale' ? product.defaultSalesUnit : product.defaultPurchaseUnit);
  const unitOption = pickDefaultUnit(unitOptions, preferred);
  let basePrice: number;
  let fromCustomer = false;
  let discountPercent = 100;
  let unitPrice: number;
  if (mode === 'sale') {
    const customerPrice = variant?.id ? product.variantCustomerPrices?.[variant.id] ?? null : product.customerPrice ?? null;
    const useHistory = Boolean(options.autoFillCustomerPrice) && customerPrice?.lastSalePrice != null;
    basePrice = useHistory
      ? Number(customerPrice!.lastSalePrice)
      : customerPrice?.customPrice != null
        ? Number(customerPrice.customPrice)
        : Number(variant?.wholesalePrice || variant?.retailPrice || product.wholesalePrice || product.retailPrice || 0);
    fromCustomer = useHistory || customerPrice?.customPrice != null;
    // v2.1.91：统一走 `resolveDiscountPercent`——0% 是合法折扣（免单）必须保留，
    // 而客户档案没有「上次折扣」时（null/空串）必须回退 100%，不能落成 0%（免费）。
    discountPercent = resolveDiscountPercent(customerPrice?.lastDiscount);
    unitPrice = unitOption.rate === 1
      ? round2(basePrice)
      : fromCustomer ? round2(basePrice * unitOption.rate) : salesUnitPrice(unitOption, basePrice);
  } else {
    basePrice = Number(variant?.purchasePrice ?? product.purchasePrice ?? 0);
    unitPrice = purchaseUnitPrice(unitOption, basePrice);
  }
  return {
    key: newLineKey(),
    productId: product.id,
    variantId: variant?.id || null,
    productName: product.name,
    spec: variant?.specName || product.spec || '',
    skuCode: variant?.skuCode || product.skuCode || '',
    barcode: unitOption.barcode || variant?.barcode || product.barcode || '',
    unit: unitOption.unit,
    unitRate: unitOption.rate,
    unitOptions,
    basePrice,
    priceFromCustomer: fromCustomer,
    qty: 1,
    unitPrice,
    discountPercent,
    stockQty: finite(variant ? variant.stockQty : product.stockQty),
    remark: '',
    image: product.images?.[0] || null,
  };
}

/** 切换单位：按单位价格或「每基本单位价 × 换算率」重新计价。 */
export function changeLineUnit(line: OrderLine, unit: string, mode: LineMode): OrderLine {
  const option = line.unitOptions.find((item) => item.unit === unit);
  if (!option) return line;
  const unitPrice = mode === 'purchase'
    ? purchaseUnitPrice(option, line.basePrice)
    : option.rate === 1
      ? round2(line.basePrice)
      : line.priceFromCustomer ? round2(line.basePrice * option.rate) : salesUnitPrice(option, line.basePrice);
  return { ...line, unit: option.unit, unitRate: option.rate, unitPrice, barcode: option.barcode || line.unitOptions[0]?.barcode || '' };
}

function upcAltBarcode(code: string): string | null {
  return /^0\d{12}$/.test(code) ? code.slice(1) : null;
}

/** 扫码合并（系统设置「扫码时合并相同商品」）：同一商品同规格同条码（含 iOS 13 位前导 0 UPC-A）则数量 +1。 */
export function addOrMergeLine(lines: OrderLine[], line: OrderLine, scannedCode: string | null, mergeOnScan: boolean): OrderLine[] {
  const code = (scannedCode || '').trim();
  const lineBarcode = (line.barcode || '').trim();
  const barcodeMatched = Boolean(code && lineBarcode && (code === lineBarcode || upcAltBarcode(code) === lineBarcode));
  if (mergeOnScan && barcodeMatched) {
    const index = lines.findIndex((item) => item.productId === line.productId && (item.variantId || '') === (line.variantId || '')
      && item.spec === line.spec && item.skuCode === line.skuCode && item.barcode === line.barcode && item.unit === line.unit);
    if (index >= 0) {
      const next = [...lines];
      next[index] = { ...next[index], qty: round2(next[index].qty + 1) };
      return next;
    }
  }
  return [...lines, line];
}

export function lineAmount(line: OrderLine, enableLineDiscount = true): number {
  const discount = enableLineDiscount
    ? resolveDiscountPercent(line.discountPercent) / 100
    : 1;
  return round2(Number(line.qty || 0) * Number(line.unitPrice || 0) * discount);
}

/**
 * 进货单应付合计（v2.1.93）：逐行 `round2(数量 × 单价)` 再求和、最后 `round2`，与后端
 * `POST/PUT /api/purchases` 的 `payableAmount`（`itemsData.reduce((s, r) => s + r.amount, 0)`，
 * 每行 `amount = round2(qty * unitPrice)`）完全同口径。旧写法先把整单未取整的乘积求和再取整，
 * 三行以上带分位的单价会出现 ±0.01 元尾差，前端显示「本单应付」与保存后单据金额不一致。
 * 提交时 `toPurchaseItemPayload` 也会把 qty/unitPrice 各 round2，故这里先按同样口径取整再相乘。
 */
export function purchaseOrderTotal(lines: Array<{ qty?: unknown; unitPrice?: unknown }>): number {
  return round2(lines.reduce((sum, line) => sum + round2(round2(Number(line.qty || 0)) * round2(Number(line.unitPrice || 0))), 0));
}

export function applyRoundingRule(amount: number, rule?: string | null): number {
  const safe = round2(amount);
  if (rule === 'DROP_FEN') return Math.floor(safe * 10) / 10;
  if (rule === 'DROP_JIAO') return Math.floor(safe);
  if (rule === 'ROUND_YUAN') return Math.round(safe);
  return safe;
}

export function salesTotals(lines: OrderLine[], input: { orderType: 'SALE' | 'RETURN' | 'QUOTE'; discountPercent?: number; freightAmount?: number; enableLineDiscount?: boolean; roundingRule?: string | null }) {
  const totalQty = round2(lines.reduce((sum, line) => sum + Number(line.qty || 0), 0));
  const goodsAmount = round2(lines.reduce((sum, line) => sum + lineAmount(line, input.enableLineDiscount !== false), 0));
  const orderDiscount = Math.min(100, Math.max(0, resolveDiscountPercent(input.discountPercent))) / 100;
  const discountedAmount = round2(goodsAmount * orderDiscount);
  const raw = round2(discountedAmount + Number(input.freightAmount || 0));
  const receivable = input.orderType === 'SALE' ? applyRoundingRule(raw, input.roundingRule) : raw;
  return { totalQty, goodsAmount, discountedAmount, receivable };
}

/** 提交前校验：数量 > 0 且最多两位小数，单价 ≥ 0（与服务器 calculateOrderLineTotals 一致）。 */
export function validateLines(lines: OrderLine[]): string | null {
  if (lines.length === 0) return '请至少添加一个商品';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    if (!(Number(line.qty) > 0)) return `第 ${i + 1} 行「${line.productName}」数量必须大于 0`;
    if (Math.abs(Number(line.qty) - round2(Number(line.qty))) > 1e-9) return `第 ${i + 1} 行数量最多支持 2 位小数`;
    if (!(Number(line.unitPrice) >= 0)) return `第 ${i + 1} 行单价不能为负`;
  }
  return null;
}

export function toSalesItemPayload(line: OrderLine, enableLineDiscount = true) {
  return {
    productId: line.productId,
    variantId: line.variantId,
    productName: line.productName,
    spec: line.spec || null,
    skuCode: line.skuCode || null,
    barcode: line.barcode || null,
    unit: line.unit,
    unitRate: line.unitRate,
    qty: round2(Number(line.qty)),
    unitPrice: round2(Number(line.unitPrice)),
    discountPercent: enableLineDiscount ? resolveDiscountPercent(line.discountPercent) : 100,
    remark: line.remark || null,
  };
}

export function toPurchaseItemPayload(line: OrderLine) {
  return {
    productId: line.productId,
    variantId: line.variantId,
    productName: line.productName,
    spec: line.spec || null,
    skuCode: line.skuCode || null,
    unit: line.unit,
    unitRate: line.unitRate,
    qty: round2(Number(line.qty)),
    unitPrice: round2(Number(line.unitPrice)),
    remark: line.remark || null,
  };
}
