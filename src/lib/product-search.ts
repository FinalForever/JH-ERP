export interface ProductSearchFilters {
  q: string;
  name: string;
  skuCode: string;
  barcode: string;
  spec: string;
  category: string;
  supplierName: string;
  brand: string;
  weight: string;
  origin: string;
  taxCode: string;
  unit: string;
  stockMin: string;
  stockMax: string;
  retailMin: string;
  retailMax: string;
  wholesaleMin: string;
  wholesaleMax: string;
  purchaseMin: string;
  purchaseMax: string;
  specKind: '' | 'single' | 'multi';
  inStockOnly: boolean;
  lowStockOnly: boolean;
  includeInactive: boolean;
}

export function createEmptyProductSearchFilters(): ProductSearchFilters {
  return {
    q: '',
    name: '',
    skuCode: '',
    barcode: '',
    spec: '',
    category: '',
    supplierName: '',
    brand: '',
    weight: '',
    origin: '',
    taxCode: '',
    unit: '',
    stockMin: '',
    stockMax: '',
    retailMin: '',
    retailMax: '',
    wholesaleMin: '',
    wholesaleMax: '',
    purchaseMin: '',
    purchaseMax: '',
    specKind: '',
    inStockOnly: false,
    lowStockOnly: false,
    includeInactive: false,
  };
}

const TEXT_FILTER_KEYS = [
  'q', 'name', 'skuCode', 'barcode', 'spec', 'category', 'supplierName',
  'brand', 'weight', 'origin', 'taxCode', 'unit', 'stockMin', 'stockMax',
  'retailMin', 'retailMax', 'wholesaleMin', 'wholesaleMax', 'purchaseMin', 'purchaseMax',
] as const;

export function parseProductSearchFilters(params: URLSearchParams, allowPurchasePrice = false): ProductSearchFilters {
  const filters = createEmptyProductSearchFilters();
  for (const key of TEXT_FILTER_KEYS) {
    if ((key === 'purchaseMin' || key === 'purchaseMax') && !allowPurchasePrice) continue;
    filters[key] = (params.get(key) || '').trim();
  }
  const specKind = params.get('specKind');
  filters.specKind = specKind === 'single' || specKind === 'multi' ? specKind : '';
  filters.inStockOnly = params.get('inStock') === '1';
  filters.lowStockOnly = params.get('lowStock') === '1';
  filters.includeInactive = params.get('includeInactive') === '1';
  return filters;
}

export function buildProductSearchParams(filters: ProductSearchFilters): URLSearchParams {
  const params = new URLSearchParams();
  for (const key of TEXT_FILTER_KEYS) {
    const value = filters[key].trim();
    if (value) params.set(key, value);
  }
  if (filters.specKind) params.set('specKind', filters.specKind);
  if (filters.inStockOnly) params.set('inStock', '1');
  if (filters.lowStockOnly) params.set('lowStock', '1');
  if (filters.includeInactive) params.set('includeInactive', '1');
  return params;
}

function contains(value: string) {
  return { contains: value, mode: 'insensitive' };
}

function numericRange(minValue: string, maxValue: string): Record<string, number> | null {
  const range: Record<string, number> = {};
  // Product quantity and price columns are Decimal(12, 2); ignore malformed or out-of-range URL input.
  const maxDecimalValue = 9_999_999_999.99;
  if (minValue.trim()) {
    const min = Number(minValue);
    if (Number.isFinite(min) && min >= 0 && min <= maxDecimalValue) range.gte = min;
  }
  if (maxValue.trim()) {
    const max = Number(maxValue);
    if (Number.isFinite(max) && max >= 0 && max <= maxDecimalValue) range.lte = max;
  }
  return Object.keys(range).length ? range : null;
}

function rangeOrVariants(field: 'retailPrice' | 'wholesalePrice' | 'purchasePrice', range: Record<string, number>) {
  return {
    OR: [
      { [field]: range },
      { variants: { some: { [field]: range } } },
    ],
  };
}

/** Creates Prisma-compatible ProductWhereInput data without importing Prisma at runtime. */
export function buildProductSearchWhere(filters: ProductSearchFilters, allowPurchasePrice = false): Record<string, unknown> {
  const conditions: Array<Record<string, unknown>> = [];
  if (!filters.includeInactive) conditions.push({ isActive: true });
  if (filters.q.trim()) {
    const q = filters.q.trim();
    conditions.push({
      OR: [
        { name: contains(q) },
        { pinyin: { contains: q.toLowerCase() } },
        { skuCode: contains(q) },
        { barcode: contains(q) },
        { taxCode: contains(q) },
        { spec: contains(q) },
        { variants: { some: { OR: [
          { specName: contains(q) },
          { skuCode: contains(q) },
          { barcode: contains(q) },
          { taxCode: contains(q) },
        ] } } },
      ],
    });
  }
  if (filters.name.trim()) conditions.push({ name: contains(filters.name.trim()) });
  if (filters.skuCode.trim()) {
    const value = filters.skuCode.trim();
    conditions.push({ OR: [{ skuCode: contains(value) }, { variants: { some: { skuCode: contains(value) } } }] });
  }
  if (filters.barcode.trim()) {
    const value = filters.barcode.trim();
    conditions.push({ OR: [{ barcode: contains(value) }, { variants: { some: { barcode: contains(value) } } }] });
  }
  if (filters.spec.trim()) {
    const value = filters.spec.trim();
    conditions.push({ OR: [{ spec: contains(value) }, { variants: { some: { specName: contains(value) } } }] });
  }
  for (const [key, value] of [
    ['category', filters.category],
    ['supplierName', filters.supplierName],
    ['brand', filters.brand],
    ['weight', filters.weight],
    ['origin', filters.origin],
    ['primaryUnit', filters.unit],
  ] as const) {
    if (value.trim()) conditions.push({ [key]: contains(value.trim()) });
  }
  if (filters.taxCode.trim()) {
    const value = filters.taxCode.trim();
    conditions.push({ OR: [{ taxCode: contains(value) }, { variants: { some: { taxCode: contains(value) } } }] });
  }
  const stockRange = numericRange(filters.stockMin, filters.stockMax);
  if (stockRange) conditions.push({ stockQty: stockRange });
  if (filters.inStockOnly) conditions.push({ stockQty: { gt: 0 } });
  if (filters.specKind === 'multi') conditions.push({ hasMultiSpec: true });
  if (filters.specKind === 'single') conditions.push({ hasMultiSpec: false });
  const retailRange = numericRange(filters.retailMin, filters.retailMax);
  if (retailRange) conditions.push(rangeOrVariants('retailPrice', retailRange));
  const wholesaleRange = numericRange(filters.wholesaleMin, filters.wholesaleMax);
  if (wholesaleRange) conditions.push(rangeOrVariants('wholesalePrice', wholesaleRange));
  if (allowPurchasePrice) {
    const purchaseRange = numericRange(filters.purchaseMin, filters.purchaseMax);
    if (purchaseRange) conditions.push(rangeOrVariants('purchasePrice', purchaseRange));
  }
  return conditions.length ? { AND: conditions } : {};
}
