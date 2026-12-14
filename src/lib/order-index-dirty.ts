/**
 * 单据解密检索索引的「写后失效」登记表（v2.1.78）
 *
 * 背景：销售单/采购单的内存解密索引在父表之外还索引明细行，而 `SalesOrderItem` /
 * `PurchaseOrderItem` 没有 `updated_at`，只靠 `max(updated_at) + count(*)` 指纹
 * 无法发现「只改明细、不动父表」的写入（例如商品改名后回写历史明细的 product_name）。
 * 因此 Prisma 扩展在每次写操作后登记受影响的单据 ID（无法确定时登记「需要全量重载」），
 * 索引在下一次查询前消费这些登记、只重读受影响的单据。
 *
 * 约定：
 *  - 只登记 ID 与表名，不记录任何业务字段明文；
 *  - 登记表按 schema 分区，永不跨账套共享；
 *  - 登记表本身有上限，防止异常写入路径把它撑大（超出时降级为「全量重载」）。
 */

export type OrderIndexKind = 'sales' | 'purchase';

interface DirtyState {
  /** 每次登记递增：索引刷新成功后用它判断「刷新期间是否又有写入」 */
  version: number;
  /** 无法确定受影响单据，下一次查询必须全量重载 */
  full: boolean;
  /** 受影响的单据 ID（父表主键） */
  ids: Set<string>;
}

interface SchemaDirtyState {
  sales: DirtyState;
  purchase: DirtyState;
}

/** 追踪的账套上限：超出后淘汰最久未登记的账套（只影响缓存新鲜度，不影响正确性） */
const MAX_TRACKED_SCHEMAS = 8;
/** 单个账套登记的 ID 上限：超出即降级为全量重载，避免无界增长 */
export const MAX_TRACKED_IDS = 4096;

const states = new Map<string, SchemaDirtyState>();

function emptyState(): DirtyState {
  return { version: 0, full: false, ids: new Set() };
}

function stateFor(schema: string): SchemaDirtyState {
  const existing = states.get(schema);
  if (existing) {
    // 触碰即视为最近使用（Map 保持插入顺序）
    states.delete(schema);
    states.set(schema, existing);
    return existing;
  }
  const created: SchemaDirtyState = { sales: emptyState(), purchase: emptyState() };
  states.set(schema, created);
  while (states.size > MAX_TRACKED_SCHEMAS) {
    const oldest = states.keys().next();
    if (oldest.done) break;
    states.delete(oldest.value);
  }
  return created;
}

/** 登记一次写入：`ids === null` 表示受影响单据不可确定，下一次查询必须全量重载 */
export function markOrderIndexDirty(schema: string, kind: OrderIndexKind, ids?: readonly string[] | null): void {
  if (typeof schema !== 'string' || schema.length === 0) return;
  const state = stateFor(schema)[kind];
  state.version += 1;
  if (!ids) {
    state.full = true;
    state.ids.clear();
    return;
  }
  if (state.full) return;
  for (const id of ids) {
    if (typeof id === 'string' && id.length > 0) state.ids.add(id);
  }
  if (state.ids.size > MAX_TRACKED_IDS) {
    state.full = true;
    state.ids.clear();
  }
}

export interface OrderIndexDirtySnapshot {
  version: number;
  full: boolean;
  ids: string[];
}

/** 读取（不清空）当前登记：刷新成功后用 `ackOrderIndexDirty` 精确销账 */
export function orderIndexDirtySnapshot(schema: string, kind: OrderIndexKind): OrderIndexDirtySnapshot {
  const state = states.get(schema);
  if (!state) return { version: 0, full: false, ids: [] };
  const target = state[kind];
  return { version: target.version, full: target.full, ids: Array.from(target.ids) };
}

/**
 * 刷新成功后销账。刷新期间若又有写入（version 变化），保留登记让下一次查询再刷新一次，
 * 宁可多读一次数据库，也不返回过期命中。
 */
export function ackOrderIndexDirty(schema: string, kind: OrderIndexKind, version: number): void {
  const state = states.get(schema);
  if (!state) return;
  const target = state[kind];
  if (target.version !== version) return;
  target.full = false;
  target.ids.clear();
}

/** 测试/账套销毁用：丢弃登记 */
export function clearOrderIndexDirty(schema?: string): void {
  if (schema) states.delete(schema);
  else states.clear();
}

/** 与受索引模型对应的分类（大小写不敏感地接受 Prisma 模型名） */
const MODEL_KIND: Record<string, OrderIndexKind> = {
  SalesOrder: 'sales',
  SalesOrderItem: 'sales',
  PurchaseOrder: 'purchase',
  PurchaseOrderItem: 'purchase',
};

function collectIdsFromWhere(where: unknown, key: 'id' | 'orderId'): string[] | null {
  if (!where || typeof where !== 'object') return null;
  const w = where as Record<string, unknown>;
  const value = w[key];
  if (typeof value === 'string' && value.length > 0) return [value];
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (Array.isArray(candidate.in)) {
    const out: string[] = [];
    for (const entry of candidate.in) {
      if (typeof entry === 'string' && entry.length > 0) out.push(entry);
      if (out.length > MAX_TRACKED_IDS) return null;
    }
    return out.length ? Array.from(new Set(out)) : null;
  }
  if (typeof candidate.equals === 'string' && candidate.equals.length > 0) return [candidate.equals];
  return null;
}

function collectIdsFromResult(result: unknown, key: 'id' | 'orderId'): string[] | null {
  if (!result || typeof result !== 'object') return null;
  const rows = Array.isArray(result) ? result : [result];
  const out: string[] = [];
  for (const row of rows) {
    if (!row || typeof row !== 'object') continue;
    const value = (row as Record<string, unknown>)[key];
    if (typeof value === 'string' && value.length > 0) out.push(value);
    if (out.length > MAX_TRACKED_IDS) return null;
  }
  return out.length ? Array.from(new Set(out)) : null;
}

/**
 * Prisma 扩展在写操作完成后调用：按模型把受影响单据登记到对应账套。
 * 只读取 where / 返回行上的主键与外键，不接触任何业务明文字段。
 * 无法确定受影响单据（按商品、按供应商等条件批量更新）时登记「全量重载」，宁可慢一次也不返回旧命中。
 */
export function noteOrderIndexWrite(
  schema: string,
  model: string,
  operation: string,
  args: unknown,
  result: unknown,
): void {
  const kind = MODEL_KIND[model];
  if (!kind) return;
  if (!/^(create|createMany|createManyAndReturn|update|updateMany|upsert|delete|deleteMany)/.test(operation)) return;
  // 明细表写入要登记的是父单据 ID：只认 order_id，明细自己的主键不是索引键（认错会漏刷新）
  const isItemModel = model === 'SalesOrderItem' || model === 'PurchaseOrderItem';
  const key: 'id' | 'orderId' = isItemModel ? 'orderId' : 'id';
  const fromWhere = args && typeof args === 'object' ? collectIdsFromWhere((args as Record<string, unknown>).where, key) : null;
  const fromResult = collectIdsFromResult(result, key);
  const ids = fromWhere && fromResult ? Array.from(new Set([...fromWhere, ...fromResult])) : (fromWhere ?? fromResult);
  markOrderIndexDirty(schema, kind, ids);
}
