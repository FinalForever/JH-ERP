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
