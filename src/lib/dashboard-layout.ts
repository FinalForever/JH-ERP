export type DashboardCardId =
  | 'today_sales'
  | 'month_sales'
  | 'total_debt'
  | 'profit_or_stock'
  | 'top_debtors'
  | 'low_stock'
  | 'recent_orders';

export type DashboardCardSize = 'sm' | 'md' | 'lg';

export interface DashboardCardLayoutItem {
  id: DashboardCardId;
  visible: boolean;
  size: DashboardCardSize;
}

export interface DashboardCardMeta {
  id: DashboardCardId;
  title: string;
  category: 'kpi' | 'list';
  defaultSize: DashboardCardSize;
  allowedSizes: readonly DashboardCardSize[];
  defaultVisible: boolean;
}

export interface DashboardSizeOption {
  size: DashboardCardSize;
  label: string;
  shortLabel: string;
  gridClass: string;
}

export const DASHBOARD_SIZE_OPTIONS: readonly DashboardSizeOption[] = [
  { size: 'sm', label: '小 (1/4)', shortLabel: '小', gridClass: 'md:col-span-3 xl:col-span-3' },
  { size: 'md', label: '中 (1/2)', shortLabel: '中', gridClass: 'md:col-span-6 xl:col-span-6' },
  { size: 'lg', label: '大 (整行)', shortLabel: '大', gridClass: 'md:col-span-6 xl:col-span-12' },
] as const;

const SIZE_GRID_CLASS_MAP: Record<DashboardCardSize, string> = {
  sm: 'md:col-span-3 xl:col-span-3',
  md: 'md:col-span-6 xl:col-span-6',
  lg: 'md:col-span-6 xl:col-span-12',
};

export const DASHBOARD_CARDS: readonly DashboardCardMeta[] = [
  {
    id: 'today_sales',
    title: '今日销售额',
    category: 'kpi',
    defaultSize: 'sm',
    allowedSizes: ['sm', 'md', 'lg'],
    defaultVisible: true,
  },
  {
    id: 'month_sales',
    title: '本月销售额',
    category: 'kpi',
    defaultSize: 'sm',
    allowedSizes: ['sm', 'md', 'lg'],
    defaultVisible: true,
  },
  {
    id: 'total_debt',
    title: '客户累计欠款总额',
    category: 'kpi',
    defaultSize: 'sm',
    allowedSizes: ['sm', 'md', 'lg'],
    defaultVisible: true,
  },
  {
    id: 'profit_or_stock',
    title: '本月毛利 / 低库存概览',
    category: 'kpi',
    defaultSize: 'sm',
    allowedSizes: ['sm', 'md', 'lg'],
    defaultVisible: true,
  },
  {
    id: 'top_debtors',
    title: '客户欠款排行榜 (Top 10)',
    category: 'list',
    defaultSize: 'md',
    allowedSizes: ['md', 'lg'],
    defaultVisible: true,
  },
  {
    id: 'low_stock',
    title: '低库存预警提醒',
    category: 'list',
    defaultSize: 'md',
    allowedSizes: ['md', 'lg'],
    defaultVisible: true,
  },
  {
    id: 'recent_orders',
    title: '最近销售单',
    category: 'list',
    defaultSize: 'lg',
    allowedSizes: ['md', 'lg'],
    defaultVisible: true,
  },
] as const;

const CARD_META_MAP: Record<DashboardCardId, DashboardCardMeta> = DASHBOARD_CARDS.reduce(
  (acc, item) => {
    acc[item.id] = item;
    return acc;
  },
  {} as Record<DashboardCardId, DashboardCardMeta>
);

export function getDashboardCardMeta(id: DashboardCardId): DashboardCardMeta {
  return CARD_META_MAP[id];
}

export function getCardGridSpanClass(size: DashboardCardSize): string {
  return SIZE_GRID_CLASS_MAP[size] ?? SIZE_GRID_CLASS_MAP.md;
}

export function getDefaultDashboardLayout(): DashboardCardLayoutItem[] {
  return DASHBOARD_CARDS.map((card) => ({
    id: card.id,
    visible: card.defaultVisible,
    size: card.defaultSize,
  }));
}

export function normalizeDashboardLayout(raw: unknown): DashboardCardLayoutItem[] {
  const result: DashboardCardLayoutItem[] = [];
  const seen = new Set<DashboardCardId>();

  if (Array.isArray(raw)) {
    for (const entry of raw) {
      if (!entry || typeof entry !== 'object') continue;
      const candidate = entry as Partial<DashboardCardLayoutItem>;
      if (typeof candidate.id !== 'string' || !(candidate.id in CARD_META_MAP)) continue;
      const id = candidate.id as DashboardCardId;
      if (seen.has(id)) continue;
      seen.add(id);

      const meta = CARD_META_MAP[id];
      const size: DashboardCardSize =
        typeof candidate.size === 'string' &&
        (meta.allowedSizes as readonly string[]).includes(candidate.size)
          ? (candidate.size as DashboardCardSize)
          : meta.defaultSize;
      const visible = typeof candidate.visible === 'boolean' ? candidate.visible : meta.defaultVisible;
      result.push({ id, visible, size });
    }
  }

  for (const card of DASHBOARD_CARDS) {
    if (!seen.has(card.id)) {
      result.push({
        id: card.id,
        visible: card.defaultVisible,
        size: card.defaultSize,
      });
    }
  }

  return result;
}

export function toggleDashboardCard(
  items: DashboardCardLayoutItem[],
  id: DashboardCardId
): DashboardCardLayoutItem[] {
  return items.map((item) => (item.id === id ? { ...item, visible: !item.visible } : item));
}

export function setDashboardCardSize(
  items: DashboardCardLayoutItem[],
  id: DashboardCardId,
  size: DashboardCardSize
): DashboardCardLayoutItem[] {
  const meta = CARD_META_MAP[id];
  if (!meta || !meta.allowedSizes.includes(size)) return items;
  return items.map((item) => (item.id === id ? { ...item, size } : item));
}

export function moveDashboardCard(
  items: DashboardCardLayoutItem[],
  id: DashboardCardId,
  direction: 'up' | 'down',
  visibleIds?: readonly DashboardCardId[]
): DashboardCardLayoutItem[] {
  const idx = items.findIndex((item) => item.id === id);
  if (idx < 0) return items;
  let targetIdx = direction === 'up' ? idx - 1 : idx + 1;
  if (visibleIds && visibleIds.length > 0) {
    const visibleSet = new Set(visibleIds);
    const step = direction === 'up' ? -1 : 1;
    targetIdx = idx + step;
    while (targetIdx >= 0 && targetIdx < items.length && !visibleSet.has(items[targetIdx].id)) {
      targetIdx += step;
    }
  }
  if (targetIdx < 0 || targetIdx >= items.length) return items;
  const next = items.slice();
  const [moved] = next.splice(idx, 1);
  next.splice(targetIdx, 0, moved);
  return next;
}

export function reorderDashboardCards(
  items: DashboardCardLayoutItem[],
  sourceId: DashboardCardId,
  targetId: DashboardCardId
): DashboardCardLayoutItem[] {
  if (sourceId === targetId) return items;
  const fromIdx = items.findIndex((item) => item.id === sourceId);
  const toIdx = items.findIndex((item) => item.id === targetId);
  if (fromIdx < 0 || toIdx < 0) return items;
  const next = items.slice();
  const [moved] = next.splice(fromIdx, 1);
  next.splice(toIdx, 0, moved);
  return next;
}

const STORAGE_KEY_PREFIX = 'jh-erp:dashboard-layout:v1:';

export function getDashboardLayoutStorageKey(userId: string): string {
  return `${STORAGE_KEY_PREFIX}${userId || 'default'}`;
}

export function loadDashboardLayout(userId: string): DashboardCardLayoutItem[] {
  if (typeof window === 'undefined') return getDefaultDashboardLayout();
  try {
    const raw = window.localStorage.getItem(getDashboardLayoutStorageKey(userId));
    if (!raw) return getDefaultDashboardLayout();
    return normalizeDashboardLayout(JSON.parse(raw));
  } catch {
    return getDefaultDashboardLayout();
  }
}

export function saveDashboardLayout(userId: string, items: DashboardCardLayoutItem[]): void {
  if (typeof window === 'undefined') return;
  try {
    window.localStorage.setItem(getDashboardLayoutStorageKey(userId), JSON.stringify(items));
  } catch {
    // 隐私模式或存储配额满时静默忽略，不影响当次浏览
  }
}
