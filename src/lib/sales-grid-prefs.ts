import { SystemSettings } from './types';

export interface SalesGridColumnPref {
  key: string; // 标准列 key 或 `attr:<自定义属性名>`
  label: string;
  visible: boolean;
  widthPx: number;
  locked?: boolean;
}

export const SALES_GRID_PREFS_KEY = 'erp_sales_grid_prefs_v2';

export function buildDefaultSalesGridColumns(settings?: SystemSettings | null): SalesGridColumnPref[] {
  const base: SalesGridColumnPref[] = [
    { key: 'productName', label: '商品名称', visible: true, widthPx: 240, locked: true },
    { key: 'spec', label: '规格', visible: true, widthPx: 120 },
    { key: 'barcode', label: '条形码', visible: false, widthPx: 130 },
    { key: 'brand', label: '品牌', visible: false, widthPx: 95 },
    { key: 'category', label: '商品类别', visible: false, widthPx: 105 },
    { key: 'supplierName', label: '供应商', visible: false, widthPx: 120 },
    { key: 'weight', label: '重量', visible: false, widthPx: 85 },
    { key: 'origin', label: '产地', visible: false, widthPx: 95 },
    { key: 'taxCode', label: '税收分类编码', visible: false, widthPx: 120 },
    { key: 'unit', label: '单位', visible: true, widthPx: 72 },
    { key: 'qty', label: '数量', visible: true, widthPx: 88, locked: true },
    { key: 'unitPrice', label: '单价', visible: true, widthPx: 104, locked: true },
    { key: 'discountPercent', label: '折扣%', visible: Boolean(settings?.enableLineDiscount), widthPx: 80 },
    { key: 'amount', label: '金额', visible: true, widthPx: 110, locked: true },
    { key: 'remark', label: '备注', visible: true, widthPx: 150 },
  ];

  const customAttrs = settings?.productFieldConfig?.customAttributes || [];
  for (const attr of customAttrs) {
    if (!attr.enabled) continue;
    base.splice(base.length - 1, 0, {
      key: `attr:${attr.name}`,
      label: attr.name,
      visible: false,
      widthPx: 100,
    });
  }
  return base;
}

export function loadSalesGridColumns(settings?: SystemSettings | null): SalesGridColumnPref[] {
  const defaults = buildDefaultSalesGridColumns(settings);
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = localStorage.getItem(SALES_GRID_PREFS_KEY);
    if (!raw) return defaults;
    const saved = JSON.parse(raw) as SalesGridColumnPref[];
    if (!Array.isArray(saved) || saved.length === 0) return defaults;

    const defMap = new Map(defaults.map((d) => [d.key, d]));
    const seen = new Set<string>();
    const merged: SalesGridColumnPref[] = [];

    for (const item of saved) {
      const def = defMap.get(item.key);
      if (!def) continue;
      seen.add(item.key);
      merged.push({
        ...def,
        visible: def.locked ? true : Boolean(item.visible),
        widthPx: Number(item.widthPx) >= 50 ? Number(item.widthPx) : def.widthPx,
      });
    }
    for (const def of defaults) {
      if (!seen.has(def.key)) merged.push(def);
    }
    return merged;
  } catch {
    return defaults;
  }
}

export function saveSalesGridColumns(cols: SalesGridColumnPref[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(SALES_GRID_PREFS_KEY, JSON.stringify(cols));
    window.dispatchEvent(new CustomEvent('erp-sales-grid-prefs-changed'));
  } catch {
    // ignore
  }
}


export const PURCHASE_GRID_PREFS_KEY = 'erp_purchase_grid_prefs_v1';

export function buildDefaultPurchaseGridColumns(settings?: SystemSettings | null): SalesGridColumnPref[] {
  const base: SalesGridColumnPref[] = [
    { key: 'productName', label: '商品名称', visible: true, widthPx: 240, locked: true },
    { key: 'spec', label: '规格', visible: true, widthPx: 120 },
    { key: 'barcode', label: '条形码', visible: false, widthPx: 130 },
    { key: 'brand', label: '品牌', visible: false, widthPx: 95 },
    { key: 'category', label: '商品类别', visible: false, widthPx: 105 },
    { key: 'supplierName', label: '供应商', visible: false, widthPx: 120 },
    { key: 'weight', label: '重量', visible: false, widthPx: 85 },
    { key: 'origin', label: '产地', visible: false, widthPx: 95 },
    { key: 'taxCode', label: '税收分类编码', visible: false, widthPx: 120 },
    { key: 'unit', label: '单位', visible: true, widthPx: 72 },
    { key: 'qty', label: '数量', visible: true, widthPx: 88, locked: true },
    { key: 'unitPrice', label: '进货价', visible: true, widthPx: 104, locked: true },
    { key: 'amount', label: '金额', visible: true, widthPx: 110, locked: true },
    { key: 'remark', label: '备注', visible: true, widthPx: 150 },
  ];

  const customAttrs = settings?.productFieldConfig?.customAttributes || [];
  for (const attr of customAttrs) {
    if (!attr.enabled) continue;
    base.splice(base.length - 1, 0, {
      key: `attr:${attr.name}`,
      label: attr.name,
      visible: false,
      widthPx: 100,
    });
  }
  return base;
}

export function loadPurchaseGridColumns(settings?: SystemSettings | null): SalesGridColumnPref[] {
  const defaults = buildDefaultPurchaseGridColumns(settings);
  if (typeof window === 'undefined') return defaults;
  try {
    const raw = localStorage.getItem(PURCHASE_GRID_PREFS_KEY);
    if (!raw) return defaults;
    const saved = JSON.parse(raw) as SalesGridColumnPref[];
    if (!Array.isArray(saved) || saved.length === 0) return defaults;

    const defMap = new Map(defaults.map((d) => [d.key, d]));
    const seen = new Set<string>();
    const merged: SalesGridColumnPref[] = [];

    for (const item of saved) {
      const def = defMap.get(item.key);
      if (!def) continue;
      seen.add(item.key);
      merged.push({
        ...def,
        visible: def.locked ? true : Boolean(item.visible),
        widthPx: Number(item.widthPx) >= 50 ? Number(item.widthPx) : def.widthPx,
      });
    }
    for (const def of defaults) {
      if (!seen.has(def.key)) merged.push(def);
    }
    return merged;
  } catch {
    return defaults;
  }
}

export function savePurchaseGridColumns(cols: SalesGridColumnPref[]): void {
  if (typeof window === 'undefined') return;
  try {
    localStorage.setItem(PURCHASE_GRID_PREFS_KEY, JSON.stringify(cols));
    window.dispatchEvent(new CustomEvent('erp-purchase-grid-prefs-changed'));
  } catch {
    // ignore
  }
}
