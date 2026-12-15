/**
 * 主数据软删除闸门（写入侧）：v2.1.89
 *
 * 背景：`is_active = false` 是「软删除」标记——客户/商品列表、搜索、开单选择器都不再出现它，
 * 但**按 id 直接写入的路径**过去不检查这个标记：
 *
 *   · `POST /api/sales/import`（`applyLedger = true`）：按客户名/商品名命中档案后，即便命中的是已删除档案，
 *     也照样落单、扣库存、改 `customers.debt_balance`——于是钱算在一份「已经不存在」的档案上，
 *     列表看不到、对账单也拉不出来，等于凭空少了一笔账。
 *   · `POST /api/inventory`：盘点 `SELECT ... FOR UPDATE` 只读库存与成本，不看 `is_active`，
 *     可以对已删除商品盘点并写库存流水，商品却仍是删除状态——盘亏盘盈都无处可查。
 *
 * 口径：勾选「同步扣库存/欠款」的导入（真正影响账务）与盘点一律拒绝已删除档案，并明确提示先恢复；
 * 纯历史归档导入（`applyLedger = false`，只落单据、不动库存与欠款）保持兼容，仍然允许——
 * 它常常正是为了把老系统里已停用/已删除品项的历史单据搬进来。
 *
 * 三个判定都是纯函数，路由持锁读完 `is_active` 后调用；真库行为由
 * `tests/v2.1.89-*.integration.test.ts` 在 PGlite 上按同样的锁序复现。
 */

/** 导入并同步欠款（`applyLedger = true`）时，已软删除客户一律拒绝 */
export function ledgerCustomerBlockReason(customer: { name: string; isActive: boolean }): string | null {
  if (customer.isActive) return null;
  return `客户“${customer.name}”已删除，不能导入并同步欠款；请先在客户档案中恢复后再导入`;
}

/** 导入并同步库存（`applyLedger = true`）时，已软删除商品一律拒绝 */
export function ledgerProductBlockReason(product: { name: string; isActive: boolean }): string | null {
  if (product.isActive) return null;
  return `商品“${product.name}”已删除，不能导入并同步库存；请先在商品档案中恢复后再导入`;
}

/** 盘点时，已软删除商品一律拒绝（不能给一份已删除档案盘盈盘亏） */
export function stocktakeProductBlockReason(product: { name: string; isActive: boolean }): string | null {
  if (product.isActive) return null;
  return `商品“${product.name}”已删除，不能盘点；请先在商品档案中恢复后再盘点`;
}
