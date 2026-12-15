/**
 * 辅助单位 / 多规格子项的进货价合并 —— v2.1.90
 *
 * 修的是什么：进货价属于敏感字段（`sensitive.purchasePrice`），非管理员拿到的商品档案里它是空的。
 * 前端把整组「辅单位 / 规格辅单位」原样提交回来时，`purchasePrice` 是 `undefined`；旧代码两种坏法都有：
 *
 *   - `PATCH /api/products/[id]` 把请求里的 `multiUnits` / `subPrices` 整组写库，非管理员一保存商品，
 *     辅单位与规格辅单位的进货价就被清空（库存成本随之失真）；
 *   - 反过来，非管理员手工构造请求塞一个好价格也能写进去——越权写入进货价。
 *
 * 现在的口径：
 *   - 非管理员：一律**按单位名保留既有值**，请求里的 `purchasePrice` 读都不读；
 *   - 管理员：请求里显式给了就用请求的，没给就保留既有值（不会因为前端漏传而清零）；
 *   - 新建商品（`POST /api/products`）：非管理员提交的 `purchasePrice` 直接剔除。
 */

export interface UnitPriceLike {
  unit?: unknown;
  purchasePrice?: unknown;
  [key: string]: unknown;
}

/** 请求里显式带了数字进货价的单位名集合 */
export function providedUnitPriceNames(list: ReadonlyArray<UnitPriceLike> | null | undefined): Set<string> {
  const names = new Set<string>();
  if (!Array.isArray(list)) return names;
  for (const item of list) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const name = String(item.unit ?? '').trim();
    if (name && typeof item.purchasePrice === 'number' && Number.isFinite(item.purchasePrice)) names.add(name);
  }
  return names;
}

/**
 * 按单位名合并辅助单位进货价：返回新数组，不修改入参。
 * `explicitlyProvided = isAdmin && providedUnits.has(name)`——非管理员永远取既有值。
 */
export function mergeSubUnitPurchasePrices<T extends UnitPriceLike>(
  incoming: ReadonlyArray<T>,
  existing: unknown,
  providedUnits: ReadonlySet<string>,
  isAdmin: boolean,
): T[] {
  const oldList = Array.isArray(existing)
    ? (existing as Array<{ unit?: unknown; purchasePrice?: unknown }>)
    : [];
  return incoming.map((unit) => {
    const name = String(unit.unit ?? '').trim();
    const old = oldList.find((item) => String(item?.unit ?? '').trim() === name);
    const explicitlyProvided = isAdmin && providedUnits.has(name);
    const purchasePrice = explicitlyProvided ? unit.purchasePrice : old?.purchasePrice;
    if (purchasePrice === undefined) {
      // 既有值也没有：非管理员的请求值一律不写；管理员保留原样
      return isAdmin ? unit : stripPurchasePrice(unit);
    }
    return { ...unit, purchasePrice };
  });
}

/** 从单价对象里剔除 purchasePrice（返回副本） */
export function stripPurchasePrice<T extends UnitPriceLike>(unit: T): T {
  const next = { ...unit };
  delete (next as UnitPriceLike).purchasePrice;
  return next;
}

/** 新建商品用：非管理员提交的进货价一律剔除（辅单位、规格辅单位） */
export function stripPurchasePricesForNonAdmin(list: ReadonlyArray<UnitPriceLike> | null | undefined): UnitPriceLike[] | undefined {
  if (!Array.isArray(list)) return undefined;
  return list.map((item) => stripPurchasePrice(item));
}
