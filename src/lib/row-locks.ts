import { Prisma } from '@/generated/prisma/client';

/**
 * 全库统一的单据行锁顺序（v2.1.81）：
 *
 *   主单据（sales_orders / purchase_orders / …）
 *   → customers / suppliers（单据往来方，二者互斥、不会同时出现）
 *   → products
 *   → product_variants
 *   → fund_accounts
 *
 * 同一张表的多行一律**去重后按 `id` 升序**加锁，同一个 `SELECT` 里用 `ORDER BY id`
 * 保证 PostgreSQL 在 `LockRows` 阶段就按索引顺序取锁（Sort 在 LockRows 之下）。
 *
 * 为什么必须统一：销售开单、销售改单/作废、销售导入、商品导入、进货改单/作废都会同时锁
 * 「商品/规格」和「资金账户」。两单只要有一处顺序相反（比如 A 先锁 fund_accounts 再锁
 * products，B 先锁 products 再锁 fund_accounts），并发时就会互相等待成死锁（40P01），
 * 事务被数据库整单回滚，用户看到的是「保存失败」。把顺序写进一个地方，新增路由只需按序调用。
 */

/** 单条 SQL 里最多锁多少行，避免超长参数列表 */
const LOCK_CHUNK_SIZE = 200;

/** 受这个模块管理的表名（白名单，防止把外部输入拼进 SQL） */
type LockableTable = 'customers' | 'suppliers' | 'products' | 'product_variants' | 'fund_accounts';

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
