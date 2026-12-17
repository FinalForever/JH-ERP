/**
 * 摄像头扫码 → 商品解析流程（销售开单 / 进货 / 盘点 / 商品查价 / 商品列表共用）。
 *
 * 规则与电脑版扫码枪回车完全一致（src/components/modules/SalesOrderEditor.tsx resolveScannedBarcode
 * 与 src/lib/mobile-bridge.ts findExactBarcodeMatch）：
 *   1. 扫码结果先经 normalizeScanText 规范化（去控制字符/首尾空白，超长拒绝）；
 *   2. 用联想接口按条码检索，优先精确匹配「未停用规格」条码，其次父商品条码；
 *   3. 父商品条码命中但为多规格商品时，要求用户再选规格；
 *   4. 未命中不自动建档，提示「未找到条码」。
 * 移动端额外兼容两点（只在上述精确匹配都失败后才尝试，不改变已有命中结果）：
 *   - 辅助单位 / 规格辅助单位条码（服务器条码查重同样覆盖这些条码）；
 *   - iOS Vision 把 UPC-A 识别成前置 0 的 13 位 EAN-13，档案里存 12 位 UPC-A 时去掉前导 0 再匹配。
 */
import {
  findExactBarcodeMatch,
  normalizeScanText,
  scanWithMobileCamera,
  type ErpMobileBridge,
  type ScanOutcome,
} from '../../../../src/lib/mobile-bridge.ts';

export { normalizeScanText, findExactBarcodeMatch };

export interface ScanVariant {
  id?: string;
  specName: string;
  barcode?: string | null;
  isDisabled?: boolean | null;
  subPrices?: unknown;
}

interface UnitBarcode { unit: string; rate: number; barcode?: string | null }

function unitList(value: unknown): UnitBarcode[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is UnitBarcode => Boolean(item) && typeof item === 'object' && typeof (item as UnitBarcode).unit === 'string');
}

export interface ScanProduct {
  id: string;
  name: string;
  barcode?: string | null;
  hasMultiSpec?: boolean | null;
  multiUnits?: unknown;
  variants?: ScanVariant[] | null;
}

export type ScanSource = 'sale' | 'purchase' | 'products';

export type BarcodeResolution<P extends ScanProduct = ScanProduct> =
  | { kind: 'variant'; code: string; product: P; variant: ScanVariant; unit?: { unit: string; rate: number } }
  | { kind: 'product'; code: string; product: P; unit?: { unit: string; rate: number } }
  | { kind: 'multi-spec-parent'; code: string; product: P }
  | { kind: 'no-active-variant'; code: string; product: P }
  | { kind: 'none'; code: string; candidates: P[] };

export interface LookupApi {
  get: <T>(path: string, query?: Record<string, string | number | boolean | null | undefined>) => Promise<T>;
}

/** 与电脑版一致：扫码枪 / 键盘输入 8 位以上纯数字后回车，视为条码而不是关键字联想。 */
export function looksLikeBarcode(text: string): boolean {
  return /^\d{8,}$/.test(String(text || '').trim());
}

/** UPC-A（12 位）被识别成 EAN-13（前置 0）时的候选条码。 */
export function upcAlternative(code: string): string | null {
  return /^0\d{12}$/.test(code) ? code.slice(1) : null;
}

function matchUnitBarcode<P extends ScanProduct>(products: P[], code: string): BarcodeResolution<P> | null {
  for (const product of products) {
    for (const variant of product.variants || []) {
      if (variant.isDisabled) continue;
      const sub = unitList(variant.subPrices).find((unit) => (unit?.barcode || '').trim() === code);
      if (sub) return { kind: 'variant', code, product, variant, unit: { unit: sub.unit, rate: Number(sub.rate) || 1 } };
    }
    const unit = unitList(product.multiUnits).find((item) => (item?.barcode || '').trim() === code);
    if (unit) {
      const activeVariants = (product.variants || []).filter((variant) => !variant.isDisabled);
      if (product.hasMultiSpec) {
        if (activeVariants.length > 0) return { kind: 'multi-spec-parent', code, product };
        // v2.2.08：多规格商品子规格全停用时，辅单位条码同样不能落成单规格行
        return { kind: 'no-active-variant', code, product };
      }
      return { kind: 'product', code, product, unit: { unit: unit.unit, rate: Number(unit.rate) || 1 } };
    }
  }
  return null;
}

/** 在已返回的候选商品中解析条码（纯函数，便于测试）。 */
export function matchBarcode<P extends ScanProduct>(products: P[], rawCode: string): BarcodeResolution<P> {
  const code = normalizeScanText(rawCode) || '';
  if (!code) return { kind: 'none', code: String(rawCode || ''), candidates: [] };
  const tryCodes = [code, upcAlternative(code)].filter((value): value is string => Boolean(value));
  for (const candidate of tryCodes) {
    const exact = findExactBarcodeMatch(products, candidate);
    if (exact.kind === 'variant') return { kind: 'variant', code: candidate, product: exact.product, variant: exact.variant as ScanVariant };
    if (exact.kind === 'product') {
      // v2.2.08：findExactBarcodeMatch 对「多规格但子规格全停用」会回退为 product，这里必须拦住
      if (exact.product.hasMultiSpec && !(exact.product.variants || []).some((variant) => !variant.isDisabled)) {
        return { kind: 'no-active-variant', code, product: exact.product };
      }
      return { kind: 'product', code: candidate, product: exact.product };
    }
    if (exact.kind === 'multi-spec-parent') return { kind: 'multi-spec-parent', code: candidate, product: exact.product };
  }
  for (const candidate of tryCodes) {
    const unit = matchUnitBarcode(products, candidate);
    if (unit) return unit;
  }
  return { kind: 'none', code, candidates: products };
}

/** 各业务场景对应的检索接口（与电脑版同场景使用的接口保持一致）。 */
export function lookupRequest(source: ScanSource, code: string, customerId?: string | null): { path: string; query: Record<string, string> } {
  if (source === 'purchase') return { path: '/api/products/quick-price', query: { for: 'purchase', q: code, limit: '15' } };
  if (source === 'products') return { path: '/api/products', query: { q: code, page: '1', pageSize: '20' } };
  const query: Record<string, string> = { q: code, limit: '12', mode: 'suggest' };
  if (customerId) query.customerId = customerId;
  return { path: '/api/products/quick-price', query };
}

/** 查询服务器并解析条码。UPC-A 兜底在首轮无结果时再用 12 位码查一次。 */
export async function resolveBarcode<P extends ScanProduct = ScanProduct>(
  api: LookupApi,
  rawCode: string,
  options: { source: ScanSource; customerId?: string | null },
): Promise<BarcodeResolution<P>> {
  const code = normalizeScanText(rawCode);
  if (!code) return { kind: 'none', code: String(rawCode || ''), candidates: [] };
  const first = lookupRequest(options.source, code, options.customerId);
  const firstData = await api.get<{ items?: P[] }>(first.path, first.query);
  const products = Array.isArray(firstData?.items) ? firstData.items : [];
  let result = matchBarcode(products, code);
  const alt = upcAlternative(code);
  if (result.kind === 'none' && alt) {
    const second = lookupRequest(options.source, alt, options.customerId);
    const secondData = await api.get<{ items?: P[] }>(second.path, second.query);
    const more = Array.isArray(secondData?.items) ? secondData.items : [];
    result = matchBarcode(more, code);
    if (result.kind === 'none') result = { kind: 'none', code, candidates: [...products, ...more] };
  }
  return result;
}

/** 调起摄像头扫码（取消返回 cancelled，不算错误）。 */
export function scanCamera(bridge: ErpMobileBridge | null, prompt?: string): Promise<ScanOutcome> {
  return scanWithMobileCamera(bridge, prompt);
}
