import { useSyncExternalStore } from 'react';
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

// v2.1.18：进程内副本 + 订阅。v2.1.17 只在明细组件挂载时读一次 localStorage，写入失败（WebView 存储不可用 /
// 配额 / 隐私模式）时被静默吞掉、读回默认「经典」，表现为切换无效。若写入失败或读回仍是旧值，本次运行以内存值为准；
// localStorage 可用时同时持久化（重启 App 后仍生效），并通知已挂载的开单 / 改单 / 进货页面立即重渲染。
let orderEntryStyleMemory: OrderEntryStyle | null = null;
let orderEntryStyleVolatile = false;
const orderEntryStyleListeners = new Set<() => void>();

// v2.1.19：App 内同时保存到原生本机存储（iOS UserDefaults / Android SharedPreferences）。
// iOS WKWebView 的 localStorage 由 WebKit 网络进程异步落盘，切换后很快划掉 / 被系统回收 App 时可能丢失，
// 重新打开又回到「经典」；原生存储同步写入，启动时以原生值为准（hydrateOrderEntryStyleFromNative）。
export type OrderEntryStylePersistence = 'native' | 'local' | 'memory' | 'default';
let orderEntryStylePersistence: OrderEntryStylePersistence = 'default';
// v2.2.15：单调写入代次，避免启动期原生回水覆盖用户在途切换的新样式
let orderEntryStyleWriteEpoch = 0;
let nativePrefsDisabled = false;

interface NativeUiPrefs {
  getUiPref?: (key: string) => Promise<string | null>;
  setUiPref?: (key: string, value: string) => Promise<boolean>;
}

function nativeUiPrefs(): NativeUiPrefs | null {
  if (nativePrefsDisabled || typeof window === 'undefined') return null;
  const native = (window as unknown as { erpMobile?: NativeUiPrefs }).erpMobile;
  return native && typeof native.getUiPref === 'function' && typeof native.setUiPref === 'function' ? native : null;
}

/** 仅测试：模拟 / 关闭原生偏好存储 */
export function __setNativeUiPrefsForTest(disabled: boolean): void {
  nativePrefsDisabled = disabled;
}

function notifyOrderEntryStyle(): void {
  for (const listener of [...orderEntryStyleListeners]) listener();
}

/** 当前样式保存在哪里（设置页显示「当前生效」用） */
export function getOrderEntryStylePersistence(store: StorageLike | null = storage()): OrderEntryStylePersistence {
  if (orderEntryStylePersistence !== 'default') return orderEntryStylePersistence;
  try {
    const raw = store?.getItem(ORDER_ENTRY_STYLE_KEY);
    if (raw === 'compact' || raw === 'classic') return 'local';
  } catch { /* ignore */ }
  return 'default';
}

/** App 启动时读取原生本机存储里的样式；有值则以它为准并回写 localStorage */
export async function hydrateOrderEntryStyleFromNative(store: StorageLike | null = storage()): Promise<OrderEntryStyle | null> {
  const native = nativeUiPrefs();
  if (!native?.getUiPref) return null;
  const epoch = orderEntryStyleWriteEpoch;
  let raw: string | null = null;
  try { raw = await native.getUiPref(ORDER_ENTRY_STYLE_KEY); } catch { raw = null; }
  if (epoch !== orderEntryStyleWriteEpoch) return null;
  if (raw !== 'compact' && raw !== 'classic') {
    // 原生里还没有（老版本只写了 localStorage）：把 localStorage 里的值迁移过去
    try {
      const local = store?.getItem(ORDER_ENTRY_STYLE_KEY);
      if (local === 'compact' || local === 'classic') {
        const migrated = await native.setUiPref!(ORDER_ENTRY_STYLE_KEY, local);
        if (epoch !== orderEntryStyleWriteEpoch) return null;
        if (migrated) orderEntryStylePersistence = 'native';
      }
    } catch { /* ignore */ }
    return null;
  }
  orderEntryStyleMemory = raw;
  orderEntryStyleVolatile = true;
  orderEntryStylePersistence = 'native';
  try { store?.setItem(ORDER_ENTRY_STYLE_KEY, raw); } catch { /* ignore */ }
  notifyOrderEntryStyle();
  return raw;
}

export function readOrderEntryStyle(store: StorageLike | null = storage()): OrderEntryStyle {
  if (orderEntryStyleVolatile && orderEntryStyleMemory !== null) return orderEntryStyleMemory;
  try {
    const raw = store?.getItem(ORDER_ENTRY_STYLE_KEY);
    if (raw === 'compact' || raw === 'classic') return raw;
    if (raw != null) return ORDER_ENTRY_STYLE_DEFAULT;
  } catch {
    // 读取失败时用内存副本
  }
  return orderEntryStyleMemory ?? ORDER_ENTRY_STYLE_DEFAULT;
}

/** 写入并通知；返回是否已持久化到 localStorage（false 时仅本次运行有效） */
export function writeOrderEntryStyle(value: OrderEntryStyle, store: StorageLike | null = storage()): boolean {
  const epoch = ++orderEntryStyleWriteEpoch;
  const next = normalizeOrderEntryStyle(value);
  orderEntryStyleMemory = next;
  let persisted = false;
  try {
    store?.setItem(ORDER_ENTRY_STYLE_KEY, next);
    persisted = store?.getItem(ORDER_ENTRY_STYLE_KEY) === next;
  } catch {
    persisted = false;
  }
  orderEntryStyleVolatile = !persisted;
  orderEntryStylePersistence = persisted ? 'local' : 'memory';
  const native = nativeUiPrefs();
  if (native?.setUiPref) {
    // App 内：原生存储为准，本次运行始终使用内存值（不受 WebView localStorage 异步落盘影响）
    orderEntryStyleVolatile = true;
    void native.setUiPref(ORDER_ENTRY_STYLE_KEY, next).then((ok) => {
      if (epoch !== orderEntryStyleWriteEpoch) return;
      if (ok) orderEntryStylePersistence = 'native';
      notifyOrderEntryStyle();
    }, () => undefined);
  }
  notifyOrderEntryStyle();
  return persisted;
}

export function subscribeOrderEntryStyle(listener: () => void): () => void {
  orderEntryStyleListeners.add(listener);
  const onStorage = (event: StorageEvent) => {
    if (!event.key || event.key === ORDER_ENTRY_STYLE_KEY) {
      orderEntryStyleVolatile = false;
      orderEntryStyleMemory = event.key ? normalizeOrderEntryStyle(event.newValue) : null;
      listener();
    }
  };
  if (typeof window !== 'undefined') window.addEventListener('storage', onStorage);
  return () => {
    orderEntryStyleListeners.delete(listener);
    if (typeof window !== 'undefined') window.removeEventListener('storage', onStorage);
  };
}

/** React：当前开单界面样式（设置里切换后所有已挂载的明细编辑器立即更新） */
export function useOrderEntryStyle(): OrderEntryStyle {
  return useSyncExternalStore(subscribeOrderEntryStyle, () => readOrderEntryStyle(), () => ORDER_ENTRY_STYLE_DEFAULT);
}

/** React：样式 + 保存位置（设置页「当前生效」指示） */
export function useOrderEntryStyleStatus(): { style: OrderEntryStyle; persistence: OrderEntryStylePersistence } {
  const snapshot = useSyncExternalStore(
    subscribeOrderEntryStyle,
    () => `${readOrderEntryStyle()}|${getOrderEntryStylePersistence()}`,
    () => `${ORDER_ENTRY_STYLE_DEFAULT}|default`,
  );
  const [style, persistence] = snapshot.split('|') as [OrderEntryStyle, OrderEntryStylePersistence];
  return { style, persistence };
}

export const ORDER_ENTRY_STYLE_PERSISTENCE_LABELS: Record<OrderEntryStylePersistence, string> = {
  native: '已保存到 App 本机存储',
  local: '已保存到本机（WebView 存储）',
  memory: '本机存储不可用，仅本次运行有效',
  default: '默认',
};
