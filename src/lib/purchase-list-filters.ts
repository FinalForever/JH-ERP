import type { CurrentUser } from '@/lib/types';
import { canFilterSensitiveRemark } from '@/lib/list-remark-permission';

/**
 * 采购列表「高级查询」的筛选项。
 *
 * 与 `GET /api/purchases` 的参数名一一对应：商品名称走商品索引解析成商品 ID，
 * 规格 / 货号 / 行备注是密文列，由进程内解密检索索引按「同一行明细」求交集；
 * 单据备注（`remark`）是单据级密文列，与行备注一样受 `sensitive.customerAddress` 门控。
 * 采购明细表没有条码列（`PurchaseOrderItem` 无 `barcode`），因此这里刻意不提供条码筛选，
 * 避免出现一个永远零命中的假筛选框。
 */
export interface PurchaseListAdvancedFilters {
  productName: string;
  spec: string;
  skuCode: string;
  itemRemark: string;
  /** 单据备注（服务端 `?remark=`，密文列，按 `sensitive.customerAddress` 门控） */
  remark: string;
}

export const EMPTY_PURCHASE_LIST_ADVANCED_FILTERS: PurchaseListAdvancedFilters = {
  productName: '',
  spec: '',
  skuCode: '',
  itemRemark: '',
  remark: '',
};

export interface PurchaseListFilterState {
  q: string;
  startDate: string;
  endDate: string;
  hideVoided: boolean;
  adv: PurchaseListAdvancedFilters;
}

export function emptyPurchaseListFilterState(): PurchaseListFilterState {
  return { q: '', startDate: '', endDate: '', hideVoided: true, adv: { ...EMPTY_PURCHASE_LIST_ADVANCED_FILTERS } };
}

/**
 * 是否有权按单据/行备注筛选，判定与服务端 `hasPermission(user, 'sensitive.customerAddress')` 完全一致：
 * 平台超管不是账套用户（false）、ADMIN 全权、STAFF 只看显式权限。
 *
 * 前端据此隐藏单据备注与行备注输入框：没有权限时服务端会直接丢弃该条件，留着输入框只会让用户
 * 以为筛选生效（列表其实没过滤）。
 *
 * 判定本体在 `src/lib/list-remark-permission.ts`：销售列表用同一份判定（销售/采购两个列表的备注
 * 门控必须与同一个服务端权限对应，不能各写一套）。
 */
export function canFilterPurchaseItemRemark(
  user?: Pick<CurrentUser, 'role' | 'permissions' | 'isSuperAdmin'> | null,
): boolean {
  return canFilterSensitiveRemark(user);
}

/**
 * 构造 `GET /api/purchases` 的查询参数（分页 + 日期 + 综合关键字 + 明细行筛选）。
 *
 * - 空条件一律不下发，保持 URL 稳定（翻页、重新查询不会带上无意义的空参数）；
 * - 单据备注与行备注只在有权限时下发：权限被撤销后，残留的输入状态不会继续往服务端发送条件。
 */
export function buildPurchaseListParams(input: {
  page: number;
  pageSize: number;
  filters: PurchaseListFilterState;
  canViewRemark: boolean;
}): URLSearchParams {
  const { page, pageSize, filters, canViewRemark } = input;
  const params = new URLSearchParams({
    page: String(page),
    pageSize: String(pageSize),
    hideVoided: filters.hideVoided ? '1' : '0',
  });
  const q = filters.q.trim();
  if (q) params.set('q', q);
  if (filters.startDate) params.set('startDate', filters.startDate);
  if (filters.endDate) params.set('endDate', filters.endDate);
  const productName = filters.adv.productName.trim();
  const spec = filters.adv.spec.trim();
  const skuCode = filters.adv.skuCode.trim();
  const itemRemark = filters.adv.itemRemark.trim();
  const remark = filters.adv.remark.trim();
  if (productName) params.set('productName', productName);
  if (spec) params.set('spec', spec);
  if (skuCode) params.set('skuCode', skuCode);
  if (itemRemark && canViewRemark) params.set('itemRemark', itemRemark);
  if (remark && canViewRemark) params.set('remark', remark);
  return params;
}
