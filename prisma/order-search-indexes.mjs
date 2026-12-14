/**
 * 单据号模糊搜索的索引（v2.1.76）
 *
 * 10 万单以上时，`order_no LIKE '%关键字%'` 无法使用唯一索引，只能全表扫描，
 * 与明细 IN 条件叠加后单次搜索可达数秒。pg_trgm 的 GIN 索引让这种包含式搜索
 * 走索引；扩展或建索引失败时只告警，不阻止启动（重启后会自动重试）。
 */

const TRGM_INDEXES = [
  { table: 'sales_orders', column: 'order_no', name: 'sales_orders_order_no_trgm_idx' },
  { table: 'purchase_orders', column: 'order_no', name: 'purchase_orders_order_no_trgm_idx' },
  { table: 'fund_flows', column: 'flow_no', name: 'fund_flows_flow_no_trgm_idx' },
];

/**
 * 单据解密检索索引的增量指纹索引（v2.1.78）
 *
 * 索引每次查询前执行 `max(updated_at) + count(*)` 指纹 SQL；没有 updated_at 索引时
 * `max(updated_at)` 要全表扫描，十万单上就是每次搜索多出几毫秒到几十毫秒。
 * 这两个普通 btree 索引把 `max(updated_at)` 变成一次索引定位（O(1)），不影响写入语义。
 */
const UPDATED_AT_INDEXES = [
  { table: 'sales_orders', column: 'updated_at', name: 'sales_orders_updated_at_idx' },
  { table: 'purchase_orders', column: 'updated_at', name: 'purchase_orders_updated_at_idx' },
];

function quoteIdent(value) {
  if (!/^[a-z0-9_]+$/.test(value)) throw new Error(`非法标识符：${value}`);
  return `"${value}"`;
}

/**
 * 为指定 schema 建立单据号 trigram 索引。返回 { created, skipped, warnings }，
 * warnings 中的失败只记录（例如没有安装扩展的权限），不影响启动。
 */
export async function ensureOrderSearchIndexes(client, schemaName, { trgmReady } = {}) {
  const schema = quoteIdent(schemaName);
  const warnings = [];
  let ready = trgmReady;
  let unavailableReason = '';
  if (ready === undefined) {
    try {
      await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
      ready = true;
    } catch (err) {
      ready = false;
      unavailableReason = `：${err?.message || err}`;
    }
  }
  if (!ready) {
    warnings.push(`pg_trgm 不可用，已跳过单据号模糊索引（${schemaName}）${unavailableReason}`);
    return { created: 0, warnings };
  }

  let created = 0;
  for (const index of TRGM_INDEXES) {
    try {
      await client.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(index.name)} ON ${schema}.${quoteIdent(index.table)} USING gin (${quoteIdent(index.column)} gin_trgm_ops)`
      );
      created += 1;
    } catch (err) {
      warnings.push(`建立索引 ${index.name}（${schemaName}）失败：${err?.message || err}`);
    }
  }
  return { created, warnings };
}

/** 整库一次判断 pg_trgm 是否可用，供多个 schema 复用 */
export async function ensureTrgmExtension(client) {
  try {
    await client.query('CREATE EXTENSION IF NOT EXISTS pg_trgm');
    return true;
  } catch {
    return false;
  }
}

/**
 * 为指定 schema 建立单据 `updated_at` 索引（解密检索索引的指纹用）。
 * 与 pg_trgm 无关，幂等，失败只记录告警。
 */
export async function ensureOrderUpdatedAtIndexes(client, schemaName) {
  const schema = quoteIdent(schemaName);
  let created = 0;
  const warnings = [];
  for (const index of UPDATED_AT_INDEXES) {
    try {
      await client.query(
        `CREATE INDEX IF NOT EXISTS ${quoteIdent(index.name)} ON ${schema}.${quoteIdent(index.table)} (${quoteIdent(index.column)})`
      );
      created += 1;
    } catch (err) {
      warnings.push(`建立索引 ${index.name}（${schemaName}）失败：${err?.message || err}`);
    }
  }
  return { created, warnings };
}
