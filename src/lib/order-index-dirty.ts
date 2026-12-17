/**
 * 单据解密检索索引的「写后失效」登记表（v2.1.77）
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

/** 追踪的账套上限：超出后淘汰最久未登记的账套；淘汰前把未销账的登记转成"必须全量重载"标记，不静默丢变更 */
const MAX_TRACKED_SCHEMAS = 8;
/** 单个账套登记的 ID 上限：超出即降级为全量重载，避免无界增长 */
export const MAX_TRACKED_IDS = 4096;
/** 溢出标记表的账套上限：被淘汰的超上限账套仍会因指纹/行数变化重读（只影响缓存新鲜度） */
const MAX_OVERFLOW_SCHEMAS = 64;

interface OverflowState {
  /** 0 表示未溢出；>0 为单调递增代次，用于 ack 时防止淘汰前旧快照误清零新的溢出标记（v2.2.13） */
  sales: number;
  purchase: number;
}

/**
 * 登记表状态必须挂在 `globalThis` 上（与 prisma.ts 的连接池同一做法）：
 * Next.js 生产构建会把同一模块打进多个路由 chunk，各自有一份模块作用域。
 * 若登记表、事务计数是模块级变量，写入路由（写单/作废）登记在 A chunk，
 * 查询路由（列表/导出）读的是 B chunk 的空表——写后失效静默失效，列表与导出让用户
 * 看到修改前/已删除的旧命中；更糟的是事务计数不共享，查询方会在 COMMIT 前销账。
 */
interface OrderIndexDirtyRegistry {
  states: Map<string, SchemaDirtyState>;
  overflow: Map<string, OverflowState>;
  openTransactions: Map<string, number>;
  seq: number;
}

const globalForOrderIndex = globalThis as unknown as {
  __jhErpOrderIndexDirty?: OrderIndexDirtyRegistry;
};

const dirtyRegistry = (globalForOrderIndex.__jhErpOrderIndexDirty ??= {
  states: new Map<string, SchemaDirtyState>(),
  overflow: new Map<string, OverflowState>(),
  openTransactions: new Map<string, number>(),
  seq: 0,
});

function nextDirtyVersion(): number {
  dirtyRegistry.seq = (dirtyRegistry.seq ?? 0) + 1;
  return dirtyRegistry.seq;
}

const states = dirtyRegistry.states;

/** 登记表槽位被淘汰、但当时还有未销账的写入 → 该账套本分类下一次查询必须全量重载 */
const overflow = dirtyRegistry.overflow;

/** 正在执行中的事务计数：提交前不允许并发查询把登记提前销账 */
const openTransactions = dirtyRegistry.openTransactions;

function markOverflow(schema: string, kinds: OrderIndexKind[]): void {
  if (kinds.length === 0) return;
  const entry = overflow.get(schema) ?? { sales: 0, purchase: 0 };
  for (const kind of kinds) entry[kind] = nextDirtyVersion();
  overflow.delete(schema);
  overflow.set(schema, entry);
  while (overflow.size > MAX_OVERFLOW_SCHEMAS) {
    const oldest = overflow.keys().next();
    if (oldest.done) break;
    overflow.delete(oldest.value);
  }
}

/**
 * 事务开始 / 结束：事务内的写入在提交前就可被其他请求看到登记，
 * 若此时并发查询先读了库（读不到未提交数据）并把登记销账，提交后这次写入就再也不会进索引。
 * 所以在该账套有未结束事务时一律不销账，宁可多刷新一次。
 *
 * v2.1.80：计数同时是「提交代次」——快照会带走取得时的计数（见 `OrderIndexDirtySnapshot`），
 * 使得「快照在事务内取、ack 在事务结束后才到」这个交错也能被识别（只检查 ack 时刻的计数会漏掉它）。
 */
export function beginOrderIndexTransaction(schema: string): void {
  if (typeof schema !== 'string' || schema.length === 0) return;
  openTransactions.set(schema, (openTransactions.get(schema) ?? 0) + 1);
}

export function endOrderIndexTransaction(schema: string): void {
  const current = openTransactions.get(schema);
  if (!current) return;
  if (current <= 1) openTransactions.delete(schema);
  else openTransactions.set(schema, current - 1);
}

/**
 * 执行一次 Prisma 事务调用，并让「提交前不销账」的保护覆盖到事务真正结束。
 *
 * 两个要点：
 *  1. 交互式事务的回调返回**不等于**结束：Prisma 之后才发出 `COMMIT` 并等待数据库确认，
 *     在回调里 `endOrderIndexTransaction` 会让并发查询在提交前销账（它读不到未提交的写入），
 *     提交后这次写入就再也不会进索引。因此计数只在**整个事务 Promise 结算**后释放。
 *  2. 解除必须挂在 Promise 上而不是只靠 try/catch：异步建事务被 reject（连接池排队超时、
 *     租户角色握手失败等）时回调根本没执行，计数不释放就会永久泄漏，该账套此后永不销账。
 *
 * 数组形式（`$transaction([...])`）与交互式形式共用本函数：两者都在提交完成后才结算。
 */
export function trackOrderIndexTransaction<T>(schema: string, run: () => T | Promise<T>): Promise<T> {
  beginOrderIndexTransaction(schema);
  let settled = false;
  const finish = () => {
    if (settled) return;
    settled = true;
    endOrderIndexTransaction(schema);
  };
  let result: T | Promise<T>;
  try {
    result = run();
  } catch (error) {
    // 同步抛错（参数校验失败等）：回调不会执行，立即释放，避免计数泄漏
    finish();
    throw error;
  }
  return Promise.resolve(result).finally(finish);
}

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
  // v2.2.13：重新进入 states 时，将尚未销账的 overflow 标记吸收回 state（保持同一 schema 不会同时存在于 states 与 overflow）
  const prevOverflow = overflow.get(schema);
  if (prevOverflow) {
    if (prevOverflow.sales > 0) {
      created.sales.full = true;
      created.sales.version = prevOverflow.sales;
    }
    if (prevOverflow.purchase > 0) {
      created.purchase.full = true;
      created.purchase.version = prevOverflow.purchase;
    }
    overflow.delete(schema);
  }
  states.set(schema, created);
  while (states.size > MAX_TRACKED_SCHEMAS) {
    const oldest = states.keys().next();
    if (oldest.done) break;
    const evictedSchema = oldest.value;
    const evicted = states.get(evictedSchema);
    // 静默丢掉未销账的登记会让那个账套的索引错过这次写入（明细级写入没有 updated_at 可依靠），
    // 所以淘汰前把尚欠的部分标成「必须全量重载」。
    const pendingKinds: OrderIndexKind[] = [];
    if (evicted && (evicted.sales.full || evicted.sales.ids.size > 0)) pendingKinds.push('sales');
    if (evicted && (evicted.purchase.full || evicted.purchase.ids.size > 0)) pendingKinds.push('purchase');
    if (pendingKinds.length > 0) markOverflow(evictedSchema, pendingKinds);
    states.delete(evictedSchema);
  }
  return created;
}

/** 登记一次写入：`ids === null` 表示受影响单据不可确定，下一次查询必须全量重载 */
export function markOrderIndexDirty(schema: string, kind: OrderIndexKind, ids?: readonly string[] | null): void {
  if (typeof schema !== 'string' || schema.length === 0) return;
  const state = stateFor(schema)[kind];
  state.version = nextDirtyVersion();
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
  /**
   * 取快照时该账套未结束的事务数（v2.1.80）。
   *
   * 事务提交窗口的代次（txEpoch）：>0 说明这份快照取得时还有事务没有 COMMIT，
   * 随后从库里读到的数据可能早于那次提交（读不到未提交的写入）。`ackOrderIndexDirty`
   * 因此会拒绝为这种快照销账——否则「事务结束」与「并发查询销账」交错时，这次写入
   * 会被当成已进索引而永久丢失。用代次而不是只给 dirty 状态 `version += 1` 的原因：
   * 登记槽位被 LRU 淘汰后只剩 overflow 标记（没有 state 可以加版本），代次仍能识别。
   */
  openTransactions: number;
}

/** 读取（不清空）当前登记：刷新成功后用 `ackOrderIndexDirty` 精确销账 */
export function orderIndexDirtySnapshot(schema: string, kind: OrderIndexKind): OrderIndexDirtySnapshot {
  const state = states.get(schema);
  const open = openTransactions.get(schema) ?? 0;
  // 槽位被淘汰前还有未销账写入：强制全量重载，返回溢出代次供 ack 校验（宁可慢一次，也不丢这次变更）
  const overflowEpoch = overflow.get(schema)?.[kind] ?? 0;
  if (overflowEpoch > 0) return { version: overflowEpoch, full: true, ids: [], openTransactions: open };
  if (!state) return { version: 0, full: false, ids: [], openTransactions: open };
  const target = state[kind];
  return { version: target.version, full: target.full, ids: Array.from(target.ids), openTransactions: open };
}

/**
 * 刷新成功后销账。刷新期间若又有写入（version 变化），保留登记让下一次查询再刷新一次，
 * 宁可多读一次数据库，也不返回过期命中。该账套还有未结束事务时不销账（提交前读到的库看不到这些写入）。
 *
 * v2.1.80：还要比对**取快照时的代次**（`snapshotOpenTransactions`）。只检查「ack 这一刻
 * 有没有未结束事务」会漏掉这个交错：
 *
 *   Tx1 BEGIN → 写入并登记 → Q1 取快照（此时 Tx1 未结束）→ Q1 读库（读不到 Tx1 的写入）
 *   → Tx1 COMMIT 并释放计数 → Q1 ack（此刻计数已归零）→ 登记被清掉，Tx1 的写入永远进不了索引。
 *
 * 拒绝这种快照的销账，下一次查询会重新取快照、读到已提交数据后再销账。
 */
export function ackOrderIndexDirty(
  schema: string,
  kind: OrderIndexKind,
  version: number,
  snapshotOpenTransactions = 0,
): void {
  // 快照取得时事务还没结束：那份读数的可见性早于 COMMIT，不能为它销账
  if (snapshotOpenTransactions > 0) return;
  if ((openTransactions.get(schema) ?? 0) > 0) return;
  const state = states.get(schema);
  if (state) {
    if (state[kind].version !== version) return;
    const target = state[kind];
    target.full = false;
    target.ids.clear();
    return;
  }
  const over = overflow.get(schema);
  if (over && over[kind] > 0) {
    // v2.2.13：仅允许观察到本次溢出代次的快照执行销账，淘汰前的旧快照不得误清零溢出标记
    if (over[kind] !== version) return;
    over[kind] = 0;
    if (!over.sales && !over.purchase) overflow.delete(schema);
  }
}

/** 测试/账套销毁用：丢弃登记 */
export function clearOrderIndexDirty(schema?: string): void {
  if (schema) {
    states.delete(schema);
    overflow.delete(schema);
    openTransactions.delete(schema);
    return;
  }
  states.clear();
  overflow.clear();
  openTransactions.clear();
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
