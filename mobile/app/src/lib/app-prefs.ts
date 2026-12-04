/**
 * App 本机显示偏好（localStorage，仅当前设备生效，与平台无关：iOS / Android / 浏览器通用）。
 * 不写服务器，不影响电脑版。
 */
export const PREF_KEYS = {
  /** 商品详情是否显示库存流水（默认关闭） */
  showProductStockLog: 'jh.mobile.pref.showProductStockLog',
} as const;

export type PrefKey = keyof typeof PREF_KEYS;

export const PREF_DEFAULTS: Record<PrefKey, boolean> = {
  showProductStockLog: false,
};

type StorageLike = Pick<Storage, 'getItem' | 'setItem'>;

function storage(): StorageLike | null {
  try {
    return typeof localStorage === 'undefined' ? null : localStorage;
  } catch {
    return null;
  }
}

export function readBoolPref(key: PrefKey, store: StorageLike | null = storage()): boolean {
  const raw = store?.getItem(PREF_KEYS[key]);
  if (raw === '1') return true;
  if (raw === '0') return false;
  return PREF_DEFAULTS[key];
}

export function writeBoolPref(key: PrefKey, value: boolean, store: StorageLike | null = storage()): void {
  try {
    store?.setItem(PREF_KEYS[key], value ? '1' : '0');
  } catch {
    // 隐私模式等写入失败时忽略，仅本次会话生效
  }
}

/**
 * v2.1.17 开单界面样式（仅本机）：
 * - classic：经典（App 原有卡片：缩略图 + 数量步进器 + 单位 + 单价）— 默认，老用户无变化
 * - compact：紧凑（网页同款）：商品名称 / 规格 / 单位 / 数量 / 单价 / 金额 + 折扣% / 备注
 * 只影响 App 内明细的显示方式，仍使用原有 API。
 */
export type OrderEntryStyle = 'classic' | 'compact';
export const ORDER_ENTRY_STYLE_KEY = 'jh.mobile.pref.orderEntryStyle';
export const ORDER_ENTRY_STYLE_DEFAULT: OrderEntryStyle = 'classic';
export const ORDER_ENTRY_STYLE_OPTIONS: ReadonlyArray<{ value: OrderEntryStyle; label: string }> = [
  { value: 'classic', label: '经典' },
  { value: 'compact', label: '紧凑(网页同款)' },
];

export function normalizeOrderEntryStyle(raw: unknown): OrderEntryStyle {
  return raw === 'compact' || raw === 'classic' ? raw : ORDER_ENTRY_STYLE_DEFAULT;
}

export function readOrderEntryStyle(store: StorageLike | null = storage()): OrderEntryStyle {
  try {
    return normalizeOrderEntryStyle(store?.getItem(ORDER_ENTRY_STYLE_KEY));
  } catch {
    return ORDER_ENTRY_STYLE_DEFAULT;
  }
}

export function writeOrderEntryStyle(value: OrderEntryStyle, store: StorageLike | null = storage()): void {
  try {
    store?.setItem(ORDER_ENTRY_STYLE_KEY, normalizeOrderEntryStyle(value));
  } catch {
    // 写入失败时仅本次会话生效
  }
}
