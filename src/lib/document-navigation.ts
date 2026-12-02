import type { SalesOrderRow } from '@/lib/types';

export interface SalesDocumentTab {
  key: string;
  title: string;
  closable: boolean;
  hasUnsavedChanges?: boolean;
  editingOrder?: SalesOrderRow | null;
}

export interface SalesTabTransition<T extends SalesDocumentTab> {
  tabs: T[];
  activeKey: string;
  converted: boolean;
}

export function salesDetailTabKey(orderId: string) {
  return `sales-view-${orderId}`;
}

export function salesDetailTabTitle(order: Pick<SalesOrderRow, 'orderType' | 'orderNo'>) {
  const label = order.orderType === 'RETURN' ? '销售退货单' : order.orderType === 'QUOTE' ? '报价单' : '销售单';
  return `查看${label} ${order.orderNo}`;
}

/** Replace only the source creation pane. If this document is already open, update and reuse that single detail tab. */
export function replaceSalesCreationTabWithDetail<T extends SalesDocumentTab>(
  tabs: T[],
  sourceKey: string,
  order: SalesOrderRow
): SalesTabTransition<T> {
  const detailKey = salesDetailTabKey(order.id);
  if (!order.id || !tabs.some((tab) => tab.key === sourceKey)) {
    return { tabs, activeKey: sourceKey, converted: false };
  }

  const existingDetail = tabs.some((tab) => tab.key === detailKey);
  const nextTabs = existingDetail
    ? tabs
        .filter((tab) => tab.key !== sourceKey)
        .map((tab) =>
          tab.key === detailKey
            ? ({ ...tab, title: salesDetailTabTitle(order), editingOrder: order, hasUnsavedChanges: false } as T)
            : tab
        )
    : tabs.map((tab) =>
        tab.key === sourceKey
          ? ({ ...tab, key: detailKey, title: salesDetailTabTitle(order), editingOrder: order, hasUnsavedChanges: false } as T)
          : tab
      );

  return { tabs: nextTabs, activeKey: detailKey, converted: true };
}

export function canCloseWorkspaceTab<T extends { hasUnsavedChanges?: boolean }>(
  tab: T | undefined,
  confirmDiscard: () => boolean
) {
  return !tab?.hasUnsavedChanges || confirmDiscard();
}

/** Load the newly-created record by its exact ID; retain the successful POST response as a safe fallback. */
export async function loadDocumentDetailById<T extends { id: string }>(
  collectionPath: string,
  id: string,
  fallback: T,
  fetcher: typeof fetch = fetch
): Promise<T> {
  if (!id || fallback.id !== id) return fallback;
  try {
    const response = await fetcher(`${collectionPath}/${encodeURIComponent(id)}`);
    if (!response.ok) return fallback;
    const payload = (await response.json()) as { order?: T };
    return payload.order?.id === id ? payload.order : fallback;
  } catch {
    return fallback;
  }
}
