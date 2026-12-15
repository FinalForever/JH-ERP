import { Prisma } from '@/generated/prisma/client';

/**
 * 全库统一的单据行锁顺序（v2.1.82）：
 *
 *   主单据（sales_orders / purchase_orders / …）
 *   → customers / suppliers（单据往来方，二者互斥、不会同时出现）
 *   → products
 *   → product_variants
 *   → fund_accounts
 *   → fund_flows（资金单据本身，永远最后锁）
 *
 * 同一张表的多行一律**去重后按 `id` 升序**加锁，同一个 `SELECT` 里用 `ORDER BY id`
 * 保证 PostgreSQL 在 `LockRows` 阶段就按索引顺序取锁（Sort 在 LockRows 之下）。
 *
 * 为什么必须统一：销售开单、销售改单/作废、销售导入、商品导入、进货改单/作废都会同时锁
 * 「商品/规格」和「资金账户」。两单只要有一处顺序相反（比如 A 先锁 fund_accounts 再锁
 * products，B 先锁 products 再锁 fund_accounts），并发时就会互相等待成死锁（40P01），
 * 事务被数据库整单回滚，用户看到的是「保存失败」。把顺序写进一个地方，新增路由只需按序调用。
 *
 * v2.1.82 补充：收付款核销链路（收款/付款单建单、改单、作废，客户快捷收款）过去是
 * 「先锁往来方 → 再锁核销单据」，与销售/进货的「先锁单据 → 再锁往来方」正好相反，
 * 同一客户既有核销又有改单时会 AB/BA 死锁。现在这些链路也按上面这张表取锁，
 * 并把 `sales_orders` / `purchase_orders` / `fund_flows` 纳入本模块的白名单。
 *
 * 为什么 `fund_flows` 排在最后：销售/进货作废、转账、收付款单都会写资金流水，
 * 而写流水的那一步永远发生在单据、往来方、商品、账户之后；谁把 `fund_flows` 提到前面，
 * 就会和「已持有单据/账户锁、正在写流水」的事务形成反向等待。
 *
 * v2.1.84 补充：**全局/表级咨询锁（`pg_advisory_xact_lock`，如 `jh-erp:product-identity-unique`）
 * 一律在事务开头先取，再按上表取行锁**。商品建档、商品导入、销售开单自动建品都是「先咨询锁 → 再行锁」，
 * 商品改档如果反过来「先 `products` 行锁 → 再咨询锁」，同一商品一边改档一边被开单引用时就会 AB/BA 死锁。
 * 单测 `tests/v2.1.84-lock-order-and-return-guards.test.ts` 全库巡检了这条顺序。
 *
 * v2.1.91 补充：`purchase_returns` 也属于「主单据」层，位置在 `purchase_orders` 之后、`fund_flows` 之前
 * （采购退货建单/作废先锁退货单行、后写流水）。`PATCH /api/users` 员工改名要回写 `purchase_returns.operator_name`，
 * 过去只锁了 `sales_orders → purchase_orders → fund_flows`，末尾漏掉退货单，旧写法会「持 fund_flows 锁回头抢
 * purchase_returns」，与退货建单/作废反向等待。
 */

/** 单条 SQL 里最多锁多少行，避免超长参数列表 */
const LOCK_CHUNK_SIZE = 200;

/** 受这个模块管理的表名（白名单，防止把外部输入拼进 SQL） */
type LockableTable =
  | 'sales_orders'
  | 'purchase_orders'
  | 'customers'
  | 'suppliers'
  | 'products'
  | 'product_variants'
  | 'fund_accounts'
  | 'fund_flows';

/** 去重 + 去掉空值 + 按 id 升序；调用方拿到的一定是可复用的稳定顺序 */
export function sortedUniqueIds(ids: ReadonlyArray<string | null | undefined>): string[] {
  const seen = new Set<string>();
  for (const id of ids) {
    if (typeof id === 'string' && id.length > 0) seen.add(id);
  }
  return [...seen].sort();
}

async function lockRows(tx: Prisma.TransactionClient, table: LockableTable, ids: ReadonlyArray<string | null | undefined>): Promise<string[]> {
  const ordered = sortedUniqueIds(ids);
  for (let index = 0; index < ordered.length; index += LOCK_CHUNK_SIZE) {
    const chunk = ordered.slice(index, index + LOCK_CHUNK_SIZE);
    await tx.$queryRaw(Prisma.sql`SELECT id FROM ${Prisma.raw(table)} WHERE id IN (${Prisma.join(chunk)}) ORDER BY id FOR UPDATE`);
  }
  return ordered;
}

/** 锁 sales_orders（销售主单据），返回去重排序后的 id 列表 */
export function lockSalesOrders(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'sales_orders', ids);
}

/** 锁 purchase_orders（进货主单据），返回去重排序后的 id 列表 */
export function lockPurchaseOrders(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'purchase_orders', ids);
}

/** 锁 customers（往来方），返回去重排序后的 id 列表 */
export function lockCustomers(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'customers', ids);
}

/** 锁 suppliers（往来方），返回去重排序后的 id 列表 */
export function lockSuppliers(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'suppliers', ids);
}

/** 锁 products，返回去重排序后的 id 列表 */
export function lockProducts(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'products', ids);
}

/** 锁 product_variants，返回去重排序后的 id 列表 */
export function lockProductVariants(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'product_variants', ids);
}

/** 锁 fund_accounts，返回去重排序后的 id 列表 */
export function lockFundAccounts(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'fund_accounts', ids);
}

/** 锁 fund_flows（资金单据，全库最后一级），返回去重排序后的 id 列表 */
export function lockFundFlows(tx: Prisma.TransactionClient, ids: ReadonlyArray<string | null | undefined>) {
  return lockRows(tx, 'fund_flows', ids);
}

/**
 * 锁某个客户名下的**全部历史销售单**（按 `id` 升序）。
 *
 * 用途：客户改名要把 `sales_orders.customer_name` 一起改（`updateMany`），按全库锁序
 * 「主单据 → customers」，这批单据必须在 `lockCustomers` **之前**锁齐。
 * 旧写法直接 `customer.update` 再 `salesOrder.updateMany`，等于「先持 customers 行锁 → 去改 sales_orders」，
 * 与销售改单/作废的「先 sales_orders、后 customers」正好相反：同一客户一边改名一边改单就会 AB/BA 死锁（40P01）。
 *
 * `ORDER BY id FOR UPDATE` 写在同一条 SQL 里，PostgreSQL 在 `LockRows` 阶段按 id 顺序取锁
 * （`Sort` 在 `LockRows` 之下）；`WHERE customer_id = $1` 命中 `(customer_id, order_date)` 索引前缀。
 */
export function lockSalesOrdersOfCustomer(tx: Prisma.TransactionClient, customerId: string) {
  return tx.$queryRaw(Prisma.sql`SELECT id FROM sales_orders WHERE customer_id = ${customerId} ORDER BY id FOR UPDATE`);
}

/**
 * 一次锁多个客户名下的全部历史销售单（单条 SQL，按 `id` 升序）。
 *
 * v2.1.90：`settings` 同时改「默认零售客户」与「默认批发客户」的名字时要回写两个客户的历史单据。
 * 旧写法是 `for (const id of ids) await lockSalesOrdersOfCustomer(tx, id)`——两条独立语句各自按 id 升序，
 * 但两个事务以不同客户顺序调用时仍会交叉（A 先锁 C1 再锁 C2，B 先锁 C2 再锁 C1）→ AB/BA 死锁。
 * 这里一条 `WHERE customer_id IN (...) ORDER BY id FOR UPDATE` 让 PostgreSQL 在 LockRows 阶段按全局 id 升序取锁。
 */
export function lockSalesOrdersOfCustomers(tx: Prisma.TransactionClient, customerIds: ReadonlyArray<string | null | undefined>) {
  const ordered = sortedUniqueIds(customerIds);
  if (ordered.length === 0) return Promise.resolve([]);
  const chunks: string[][] = [];
  for (let index = 0; index < ordered.length; index += LOCK_CHUNK_SIZE) {
    chunks.push(ordered.slice(index, index + LOCK_CHUNK_SIZE));
  }
  return (async () => {
    for (const chunk of chunks) {
      await tx.$queryRaw(Prisma.sql`SELECT id FROM sales_orders WHERE customer_id IN (${Prisma.join(chunk)}) ORDER BY id FOR UPDATE`);
    }
    return ordered;
  })();
}

/** 锁某个供应商名下的**全部历史进货单**（按 `id` 升序）。用途与 `lockSalesOrdersOfCustomer` 对称，必须在 `lockSuppliers` 之前调用。 */
export function lockPurchaseOrdersOfSupplier(tx: Prisma.TransactionClient, supplierId: string) {
  return tx.$queryRaw(Prisma.sql`SELECT id FROM purchase_orders WHERE supplier_id = ${supplierId} ORDER BY id FOR UPDATE`);
}
