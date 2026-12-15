import { isSensitiveRemarkFilterKey } from '@/lib/list-remark-permission';

/**
 * 销售单列表「高级查询」的筛选项 → `GET /api/sales` 查询参数。
 *
 * 与采购列表（`src/lib/purchase-list-filters.ts`）同构：商品名称/税收编码由商品索引解析成商品 ID，
 * 规格 / 货号 / 条码 / 行备注是密文列，由进程内解密检索索引按「同一行明细」求交集；
 * 单据备注（`remark`）与行备注（`itemRemark`）是服务端 `sensitive.customerAddress` 门控的条件，
 * 无权限时**不下发**（服务端也会丢弃，但前端不该把残留输入继续发出去）。
 *
 * 空条件一律不下发，保持 URL 稳定（翻页、重新查询不会带上无意义的空参数）。
 */
export interface SalesListAdvFilters {
  [key: string]: string;
}

export interface SalesListFilterState {
  startDate: string;
  endDate: string;
  hideVoided: boolean;
  q: string;
  adv: SalesListAdvFilters;
}

/**
 * 构造列表查询参数（列表加载、重新查询的条件比较、Excel 导出共用同一份构造，
 * 避免出现「列表按 A 筛选、导出按 B 筛选」的分叉）。
 *
 * `canViewRemark` 必须是 `canFilterSensitiveRemark(currentUser)` 的结果：
 * 为 false 时丢弃 `remark` / `itemRemark`（注意：不是只丢弃空白值，而是任何残留值都不发）。
 */
export function buildSalesOrderFilterParams(
  filters: SalesListFilterState,
  canViewRemark: boolean,
): URLSearchParams {
  const params = new URLSearchParams({ hideVoided: filters.hideVoided ? '1' : '0' });
  const q = filters.q.trim();
  if (q) params.set('q', q);
  if (filters.startDate) params.set('startDate', filters.startDate);
  if (filters.endDate) params.set('endDate', filters.endDate);
  for (const [key, value] of Object.entries(filters.adv)) {
    if (typeof value !== 'string') continue;
    if (!canViewRemark && isSensitiveRemarkFilterKey(key)) continue;
    const trimmed = value.trim();
    if (trimmed) params.set(key, trimmed);
  }
  return params;
}
