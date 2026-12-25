import { getPrismaForSchema, requireValidTenantSchema } from '@/lib/prisma';
import { isDecryptionErrorValue } from '@/lib/crypto-field';
import {
  ackOrderIndexDirty,
  clearOrderIndexDirty,
  orderIndexDirtySnapshot,
  type OrderIndexDirtySnapshot,
  type OrderIndexKind,
} from '@/lib/order-index-dirty';

/**
 * 单据/明细的进程内解密检索索引（v2.1.77）
 *
 * 背景：`SalesOrder.remark`/`trackingNo`、`SalesOrderItem.spec`/`skuCode`/`barcode`/`remark`、
 * `PurchaseOrder.remark` 都是 AES-256-GCM 随机 IV 密文列（`enc:v1:` 前缀），SQL 无法对它们
 * 做 LIKE。旧路径由 Prisma 扩展把满足明文条件的**整表**读进内存逐行解密过滤，10 万单时
 * `?remark=` 这类查询是数秒级、GB 级内存。
 *
 * 本模块按账套 Schema 在进程内维护一份「已解密的轻量检索字段 + 排序键」：
 *  - 首次使用时分批全量加载一次（每批 1000 单，含明细）；之后每次查询前只执行一条
 *    `max(updated_at) / count(*)` 指纹 SQL（毫秒级），只增量读取变化过的单据；
 *  - 密文条件（备注、行备注、快递单号、规格、货号、条码）在内存中解析成**精确**的
 *    单据 ID 集合，绝不截断：调用方把集合与原有明文条件组合后交给 SQL，
 *    总数、分页、排序、skip/take 与汇总金额仍然由数据库按原语义计算；
 *  - 明文只存在于应用进程内存（与原先请求期间的解密结果同一信任边界），不落盘、不写日志、
 *    不进入任何响应字段：本模块只返回命中单据 ID 与排序键，业务字段仍走原有权限裁剪投影。
 *
 * 安全边界（硬性要求，见 tests/order-search-cache.test.ts 与集成测试）：
 *  1. 严格多账套隔离：索引按**校验过的** schema 名分区，跨 schema 永不共享；LRU 淘汰只释放
 *     自己的分区，不触碰其他账套。
 *  2. 字段级权限：备注/行备注条件只能由路由在具备 `sensitive.customerAddress` 时构造；
 *     构造函数（buildSalesOrderMatchCriteria / buildPurchaseOrderMatchCriteria）在没有权限时
 *     直接丢弃这些条件，避免「搜得到/搜不到」形成盲注侧信道。
 *  3. 检索只用小写化后的纯字符串 `includes`，不把用户输入编译成正则；单条件长度上限
 *     `MAX_FILTER_TERM_LENGTH`，超出由路由返回 400，避免超长输入放大匹配成本。
 *  4. 指纹与汇总 SQL 全部参数化（`$queryRaw` 标签模板 / `ANY($1::text[])`），表名是常量字面量。
 *  5. 写后即时一致：Prisma 扩展在写入后登记受影响单据（见 order-index-dirty.ts），索引在
 *     下一次查询前重读这些单据；无法确定受影响单据时全量重载。宁可多读一次数据库，
 *     也不返回已删除/修改前的旧命中。
 *  6. 内存保护：单账套单据数/明细数超上限（500,000 单 / 1,200,000 明细）、多账套 LRU 上限、
 *     加载失败冷却降级，任何一种情况下都**退回原有精确路径**而不是返回错误结果。
 */

/** 定期全量校正间隔（后台进行，不阻塞当前请求） */
const FULL_RELOAD_MS = 5 * 60 * 1000;
/**
 * 常驻索引的分区上限（每个账套分 sales / purchase 两个分区，各自独立）。
 * 16 个分区 ≈ 8 个活跃账套同时保留销售与进货索引；超出后按 LRU 淘汰最久未用的分区，
 * 被淘汰账套下一次查询重新建索引（不会返回错误结果），单账套仍有 500,000 单 / 1,200,000 明细上限。
 */
export const ORDER_INDEX_MAX_SCHEMAS = 16;
/**
 * 单个账套可建索引的单据上限：15~50 万单都保持可用（约 300 MB 堆），
 * 超出才退回原路径（优先保内存，宁可慢一次也不返回错误结果）。
 *
 * 旧值 150,000 会让 15.5 万单的账套从「20~70ms」直接跌回数秒级的整表逐行解密
 * （判定只看规模、不看负载），这类悬崖比多占几百 MB 内存更难接受。
 */
export const ORDER_INDEX_MAX_ORDERS = 500_000;
/** 单个账套可建索引的明细上限（按单据上限的 2.4 倍，覆盖多明细单据） */
export const ORDER_INDEX_MAX_ITEMS = 1_200_000;
/** 命中集合小于该值时直接交给 SQL `id IN (...)` 分页排序（保留数据库排序语义）；更大时在内存索引上排序后回查本页 */
export const ORDER_INDEX_INLINE_MAX_IDS = 10_000;
/** 单个筛选条件长度上限：正常备注/货号远短于此，超长输入直接拒绝，避免放大匹配成本 */
export const MAX_FILTER_TERM_LENGTH = 200;
/** 分批加载的单据数：约束加载过程中的峰值内存 */
const LOAD_BATCH_SIZE = 500;
/** 索引构建/刷新失败后的冷却时间：期间直接退回旧路径，避免每个请求都重试同一失败 */
const FAILURE_COOLDOWN_MS = 30_000;

// ---------------------------------------------------------------------------------------------
// 索引条目
// ---------------------------------------------------------------------------------------------

export interface OrderItemIndexEntry {
  productId: string;
  /** 已解密的规格（小写），空串表示 NULL 或无法解密 */
  spec: string;
  skuCode: string;
  barcode: string;
  remark: string;
}

export interface SalesOrderIndexEntry {
  id: string;
  /** 单据编号原值（排序键） */
  orderNo: string;
  /** 单据编号小写（综合关键字 contains 匹配） */
  orderNoLower: string;
  orderDate: number;
  createdAt: number;
  status: string;
  orderType: string;
  paymentStatus: string;
  invoiceStatus: string;
  printStatus: string;
  receivableAmount: number;
  receivedAmount: number;
  unpaidAmount: number;
  /** 已解密备注（小写）；空串表示无/无法解密，永不匹配非空条件 */
  remark: string;
  /**
   * 备注原始值是否为 NULL（或无法解密）：排序时必须与「存了空字符串」区分，
   * 否则 `remark = ''` 的行会被当成 NULL 排到 PostgreSQL 的 NULLS LAST 之外。
   */
  remarkNull: boolean;
  /** 已解密快递单号（小写） */
  trackingNo: string;
  items: OrderItemIndexEntry[];
}

export interface PurchaseOrderIndexEntry {
  id: string;
  orderNo: string;
  orderNoLower: string;
  orderDate: number;
  createdAt: number;
  status: string;
  payableAmount: number;
  paidAmount: number;
  unpaidAmount: number;
  remark: string;
  items: OrderItemIndexEntry[];
}

/**
 * 枚举排序键：PostgreSQL 的 enum 比较按类型定义顺序（不是字典序），这里与 schema.prisma 的
 * 声明顺序保持一致；集成测试用真实 ORDER BY 逐字段核对（见 tests/order-search-integration.test.ts）。
 */
export const ORDER_STATUS_RANK = { DRAFT: 0, COMPLETED: 1, VOIDED: 2 } as const;
export const PAYMENT_STATUS_RANK = { UNPAID: 0, PARTIAL: 1, PAID: 2 } as const;
export const INVOICE_STATUS_RANK = { UNINVOICED: 0, INVOICED: 1 } as const;
export const PRINT_STATUS_RANK = { UNPRINTED: 0, PRINTED: 1 } as const;

// ---------------------------------------------------------------------------------------------
// 小工具：统一的小写化 / 数值转换（不抛错、不打日志、不暴露明文）
// ---------------------------------------------------------------------------------------------

function textLower(value: unknown): string {
  if (typeof value !== 'string' || value.length === 0) return '';
  // 解密失败标记永不参与匹配（与 matchScalarCondition 的语义一致）
  if (isDecryptionErrorValue(value)) return '';
  return value.toLowerCase();
}

function numeric(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'bigint') return Number(value);
  if (value && typeof value === 'object' && 'toNumber' in value && typeof (value as { toNumber: unknown }).toNumber === 'function') {
    const converted = (value as { toNumber: () => number }).toNumber();
    return Number.isFinite(converted) ? converted : 0;
  }
  const direct = Number(value);
  return Number.isFinite(direct) ? direct : 0;
}

function toMillis(value: unknown): number {
  if (value instanceof Date) return value.getTime();
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

function rankOf(table: Record<string, number>, value: unknown): number {
  if (typeof value !== 'string') return -1;
  const rank = table[value];
  return typeof rank === 'number' ? rank : -1;
}

/** 条件归一化：去首尾空白 + 小写。空串表示「该条件不生效」。 */
export function normalizeTerm(value: unknown): string {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  return trimmed.length === 0 ? '' : trimmed.toLowerCase();
}

// ---------------------------------------------------------------------------------------------
// 条件构造（路由调用；权限在这里兜底，而不是只在路由里）
// ---------------------------------------------------------------------------------------------

export interface OrderItemFilter {
  productIds?: readonly string[];
  spec?: string;
  skuCode?: string;
  barcode?: string;
  remark?: string;
}

export interface SalesOrderMatchCriteria {
  remark?: string;
  itemRemark?: string;
  trackingNo?: string;
  /** 明细条件：必须由**同一行**明细同时满足（等价于 Prisma `items: { some: {...} }`） */
  item?: OrderItemFilter;
}

export interface PurchaseOrderMatchCriteria {
  remark?: string;
  item?: OrderItemFilter;
}

export interface SalesOrderMatchInput {
  remark?: string;
  itemRemark?: string;
  trackingNo?: string;
  spec?: string;
  skuCode?: string;
  barcode?: string;
  productIds?: readonly string[] | null;
  /** `sensitive.customerAddress`：没有该权限时备注/行备注条件一律丢弃 */
  canViewRemark: boolean;
}

export type CriteriaBuildResult<T> = { criteria: T } | { error: 'term-too-long' } | null;

function collectTerms(values: readonly unknown[]): string[] {
  const terms: string[] = [];
  for (const value of values) {
    const term = normalizeTerm(value);
    if (term.length > 0) terms.push(term);
  }
  return terms;
}

/**
 * 销售单密文筛选条件：
 *  - 备注 / 行备注只在具备敏感字段权限时生效（无权限时请求里的参数被彻底丢弃，
 *    与旧路径「filter 被忽略」的可见结果一致，不泄露「命中 / 不命中」的差异）；
 *  - 规格 / 货号 / 条码随「商品名称」一起构成同一行明细的 AND 条件；
 *  - 没有任何密文条件时返回 null，调用方走原有（明文 SQL）路径。
 */
export function buildSalesOrderMatchCriteria(input: SalesOrderMatchInput): CriteriaBuildResult<SalesOrderMatchCriteria> {
  const remark = input.canViewRemark ? input.remark : '';
  const itemRemark = input.canViewRemark ? input.itemRemark : '';
  const terms = collectTerms([remark, itemRemark, input.trackingNo, input.spec, input.skuCode, input.barcode]);
  if (terms.some((term) => term.length > MAX_FILTER_TERM_LENGTH)) return { error: 'term-too-long' };
  if (terms.length === 0) return null;

  const item: OrderItemFilter = {};
  const spec = normalizeTerm(input.spec);
  const skuCode = normalizeTerm(input.skuCode);
  const barcode = normalizeTerm(input.barcode);
  const lineRemark = normalizeTerm(itemRemark);
  if (spec) item.spec = spec;
  if (skuCode) item.skuCode = skuCode;
  if (barcode) item.barcode = barcode;
  if (lineRemark) item.remark = lineRemark;
  if (input.productIds && input.productIds.length > 0) item.productIds = input.productIds;

  const criteria: SalesOrderMatchCriteria = {
    ...(normalizeTerm(remark) ? { remark } : {}),
    ...(lineRemark ? { itemRemark } : {}),
    ...(normalizeTerm(input.trackingNo) ? { trackingNo: input.trackingNo } : {}),
    ...(Object.keys(item).length > 0 ? { item } : {}),
  };
  return { criteria };
}

/**
 * 采购单密文筛选条件：备注与明细条件（规格 / 货号 / 行备注）同样受敏感字段权限约束。
 *
 * 采购明细表（purchase_order_items）没有条码列，因此这里不接受 barcode：
 * 若接受了，索引里每条明细的条码都是空串，只会得到「永远零命中」的假结果。
 */
export function buildPurchaseOrderMatchCriteria(input: {
  remark?: string;
  spec?: string;
  skuCode?: string;
  itemRemark?: string;
  productIds?: readonly string[] | null;
  canViewRemark: boolean;
}): CriteriaBuildResult<PurchaseOrderMatchCriteria> {
  const remark = input.canViewRemark ? input.remark : '';
  const itemRemark = input.canViewRemark ? input.itemRemark : '';
  const terms = collectTerms([remark, itemRemark, input.spec, input.skuCode]);
  if (terms.some((term) => term.length > MAX_FILTER_TERM_LENGTH)) return { error: 'term-too-long' };
  const item: OrderItemFilter = {};
  const spec = normalizeTerm(input.spec);
  const skuCode = normalizeTerm(input.skuCode);
  const lineRemark = normalizeTerm(itemRemark);
  if (spec) item.spec = spec;
  if (skuCode) item.skuCode = skuCode;
  if (lineRemark) item.remark = lineRemark;
  if (input.productIds && input.productIds.length > 0) item.productIds = input.productIds;
  if (terms.length === 0) return null;

  const criteria: PurchaseOrderMatchCriteria = {
    ...(normalizeTerm(remark) ? { remark } : {}),
    ...(Object.keys(item).length > 0 ? { item } : {}),
  };
  return { criteria };
}

// ---------------------------------------------------------------------------------------------
// 纯匹配器（单元测试直接覆盖）
// ---------------------------------------------------------------------------------------------

type ItemMatcher = (item: OrderItemIndexEntry) => boolean;

function compileItemFilter(filter: OrderItemFilter | undefined): ItemMatcher | null {
  if (!filter) return null;
  const spec = normalizeTerm(filter.spec);
  const skuCode = normalizeTerm(filter.skuCode);
  const barcode = normalizeTerm(filter.barcode);
  const remark = normalizeTerm(filter.remark);
  const productIds = filter.productIds ? new Set(filter.productIds) : null;
  if (!spec && !skuCode && !barcode && !remark && !productIds) return null;
  return (item) => {
    // 空集合（商品名称没匹配到任何商品）必须零命中，不能退化成「不带这个条件」
    if (productIds && !productIds.has(item.productId)) return false;
    if (spec && !item.spec.includes(spec)) return false;
    if (skuCode && !item.skuCode.includes(skuCode)) return false;
    if (barcode && !item.barcode.includes(barcode)) return false;
    if (remark && !item.remark.includes(remark)) return false;
    return true;
  };
}

export function filterSalesOrderEntries(
  entries: Iterable<SalesOrderIndexEntry>,
  criteria: SalesOrderMatchCriteria,
): SalesOrderIndexEntry[] {
  const remark = normalizeTerm(criteria.remark);
  const itemRemark = normalizeTerm(criteria.itemRemark);
  const trackingNo = normalizeTerm(criteria.trackingNo);
  const itemMatcher = compileItemFilter(criteria.item);
  const out: SalesOrderIndexEntry[] = [];
  for (const entry of entries) {
    if (remark && !entry.remark.includes(remark)) continue;
    if (trackingNo && !entry.trackingNo.includes(trackingNo)) continue;
    if (itemRemark && !entry.items.some((item) => item.remark.includes(itemRemark))) continue;
    if (itemMatcher && !entry.items.some(itemMatcher)) continue;
    out.push(entry);
  }
  return out;
}

export function filterPurchaseOrderEntries(
  entries: Iterable<PurchaseOrderIndexEntry>,
  criteria: PurchaseOrderMatchCriteria,
): PurchaseOrderIndexEntry[] {
  const remark = normalizeTerm(criteria.remark);
  const itemMatcher = compileItemFilter(criteria.item);
  const out: PurchaseOrderIndexEntry[] = [];
  for (const entry of entries) {
    if (remark && !entry.remark.includes(remark)) continue;
    if (itemMatcher && !entry.items.some(itemMatcher)) continue;
    out.push(entry);
  }
  return out;
}

// ---------------------------------------------------------------------------------------------
// 索引存储：单飞加载、增量刷新、写后失效、上限与 LRU
// ---------------------------------------------------------------------------------------------

export interface OrderIndexFingerprint {
  maxUpdatedAt: number;
  count: number;
  itemCount: number;
}

export interface OrderIndexLoader<E> {
  fingerprint(): Promise<OrderIndexFingerprint>;
  loadAll(): Promise<E[]>;
  loadSince(since: number): Promise<E[]>;
  loadByIds(ids: readonly string[]): Promise<E[]>;
}

export interface OrderIndexStoreOptions<E> {
  loader: OrderIndexLoader<E>;
  maxOrders?: number;
  maxItems?: number;
  fullReloadMs?: number;
  failureCooldownMs?: number;
  /** 可注入时钟（测试用；生产默认 Date.now） */
  now?: () => number;
  /** 写后失效登记表（测试可注入假实现） */
  dirty?: {
    snapshot(): OrderIndexDirtySnapshot;
    /** 必须把整份快照交回去：销账要校验快照代次（v2.1.80 的事务提交窗口） */
    ack(snapshot: OrderIndexDirtySnapshot): void;
  };
}

export interface OrderIndexStoreStatus {
  rows: number;
  /** 常驻明细行数（容量上限按它判定） */
  items: number;
  /** 最近一次刷新成功的时间 */
  loadedAt: number;
  /** 最近一次全量加载 / 后台全量校正成功的时间（30 分钟校正计时用） */
  lastFullReloadAt: number;
  maxUpdatedAt: number;
  unavailableReason: string | null;
}

/** 索引条目的明细行数（容量上限按明细数判定） */
function itemCountOf(entry: unknown): number {
  const items = (entry as { items?: unknown } | null)?.items;
  return Array.isArray(items) ? items.length : 0;
}

export class OrderIndexStore<E extends { id: string }> {
  private rows = new Map<string, E>();
  /** 常驻明细行数：增量合并后也要守住明细上限，所以随行列增删实时维护 */
  private residentItems = 0;
  private maxUpdatedAt = 0;
  private count = -1;
  private itemCount = -1;
  private loadedAt = 0;
  /** 只由「全量加载成功 / 后台全量校正成功」前进；增量刷新绝不重置它 */
  private lastFullReloadAt = 0;
  /** 数据状态版本：全量提交、有变化的增量提交、释放都会前进（后台校正据此丢弃过期快照） */
  private stateGeneration = 0;
  /** v2.2.11：改为回报「这一轮是否真的提交了」（见 refresh / ensure） */
  private refreshing: Promise<boolean> | null = null;
  private backgroundReload: Promise<void> | null = null;
  private unavailableReason: string | null = null;
  private unavailableUntil = 0;
  /**
   * 快照失效标记（v2.1.78）：行被清空（`release` / 加载失败 / 超上限）或被 LRU 淘汰后置 `true`，
   * 一次成功的加载提交后恢复 `false`。
   *
   * 在途请求拿到的是 store **对象引用**而不是行快照：若不标失效，路由只能在清空前后「行数变少」
   * 时才发现问题；而「仅状态条件」分支的命中集合完全由索引派生（清空后过滤结果退化成空集合，
   * 0 条命中与 0 条排序结果长度相同），CSV 导出分支也没有条数比较，都会静默返回少行/空行的数据。
   * 路由因此改为：`!store || store.invalidated || 排序结果条数 !== 命中条数` 一律 503 让客户端重试。
   */
  private invalidatedFlag = false;

  constructor(private readonly options: OrderIndexStoreOptions<E>) {}

  private now(): number {
    return (this.options.now ?? Date.now)();
  }

  /** 这份快照的行是否已被清空 / 已被淘汰（在途请求必须据此放弃，不能继续用它的排序键） */
  get invalidated(): boolean {
    return this.invalidatedFlag;
  }

  /**
   * 标记失效但保留行（LRU 淘汰用）：被淘汰的分区不再被刷新与写后同步维护，
   * 在途请求读到的仍是完整快照，但路由会据此选择「重试而不是相信它」。
   */
  markInvalidated(): void {
    this.invalidatedFlag = true;
    // v2.2.09：LRU 淘汰也要前推状态代次。旧代码只置标记：被淘汰时若后台全量校正仍在飞，
    // 它按 generation 比较恰好仍然相等，会把整批行重新提交并清掉失效标记；而这份分区已不在
    // LRU 表里，后续写入不会再同步它，读到它的在途请求就会拿到「看起来完整但不再更新」的快照。
    this.stateGeneration += 1;
  }

  get size(): number {
    return this.rows.size;
  }

  /** 常驻明细行数 */
  get itemRows(): number {
    return this.residentItems;
  }

  values(): IterableIterator<E> {
    return this.rows.values();
  }

  get(id: string): E | undefined {
    return this.rows.get(id);
  }

  status(): OrderIndexStoreStatus {
    return {
      rows: this.rows.size,
      items: this.residentItems,
      loadedAt: this.loadedAt,
      lastFullReloadAt: this.lastFullReloadAt,
      maxUpdatedAt: this.maxUpdatedAt,
      unavailableReason: this.unavailableReason,
    };
  }

  /** 写入/替换一行，同时维护明细计数 */
  private put(entry: E): void {
    const previous = this.rows.get(entry.id);
    if (previous) this.residentItems -= itemCountOf(previous);
    this.rows.set(entry.id, entry);
    this.residentItems += itemCountOf(entry);
  }

  /** 删除一行（已删除单据不能继续留在索引里），同时维护明细计数 */
  private drop(id: string): void {
    const previous = this.rows.get(id);
    if (!previous) return;
    this.residentItems -= itemCountOf(previous);
    this.rows.delete(id);
  }

  /** 释放内存（账套销毁 / 测试清理）：调用后此 store 不再返回任何行，并标记失效 */
  release(): void {
    this.rows = new Map();
    this.residentItems = 0;
    this.count = -1;
    this.itemCount = -1;
    this.maxUpdatedAt = 0;
    this.loadedAt = 0;
    this.lastFullReloadAt = 0;
    this.stateGeneration += 1;
    this.invalidatedFlag = true;
  }

  /** 等待进行中的刷新与后台校正结束（运维 / 测试观察用） */
  async whenIdle(): Promise<void> {
    while (this.refreshing || this.backgroundReload) {
      await Promise.allSettled([this.refreshing, this.backgroundReload]);
    }
  }

  /**
   * 确保索引可用：并发请求共享同一次加载（single-flight），避免冷启动时同时拉多次全表。
   * 返回 false 表示当前不可用（超上限 / 加载失败冷却中），调用方必须退回原有精确路径。
   */
  async ensure(): Promise<boolean> {
    const now = this.now();
    if (this.unavailableUntil > now) return false;
    if (this.unavailableUntil !== 0) {
      this.unavailableUntil = 0;
      this.unavailableReason = null;
    }
    const startRefresh = (): Promise<boolean> => {
      const running = this.refresh()
        .catch((err: unknown) => {
          this.fail(err);
          return false;
        })
        .finally(() => {
          if (this.refreshing === running) this.refreshing = null;
        });
      this.refreshing = running;
      return running;
    };
    if (!this.refreshing) startRefresh();
    let committed = await this.refreshing;
    // v2.2.11：这一轮因为代次变化（并发的后台全量校正先提交，或另一轮刷新抢在前面）
    // 提前放弃时，旧代码照样按「无 unavailableReason 且未失效」回报可用，调用方以为索引
    // 已经包含刚写入的行。分区还健康（没有失效、没有降级、没进冷却）就补一次；
    // 补不上就如实回报不可用，让路由退回精确路径。
    if (
      committed === false &&
      !this.invalidatedFlag &&
      this.unavailableReason === null &&
      this.unavailableUntil === 0
    ) {
      if (!this.refreshing) startRefresh();
      committed = await this.refreshing;
    }
    // v2.2.10：成功提交后 `unavailableReason` 才是 null；被 LRU 淘汰（markInvalidated）的分区
    // 虽然换回了行，但已不再参与刷新与写后同步，同样不能当作「可用」。
    return committed === true && this.unavailableReason === null && !this.invalidatedFlag;
  }

  private fail(err: unknown): void {
    // 失败即降级：清掉已解密内容，交给旧路径；只记录错误类别，不记录任何业务值
    this.rows = new Map();
    this.residentItems = 0;
    this.count = -1;
    this.itemCount = -1;
    this.maxUpdatedAt = 0;
    this.loadedAt = 0;
    this.lastFullReloadAt = 0;
    this.stateGeneration += 1;
    this.invalidatedFlag = true;
    this.unavailableReason = err instanceof Error ? `load-failed:${err.name}` : 'load-failed';
    this.unavailableUntil = this.now() + (this.options.failureCooldownMs ?? FAILURE_COOLDOWN_MS);
  }

  /**
   * 刷新一轮索引。返回值表示「这一轮是否真的把结果提交进索引」：
   * `false` 出现在三种情况——代次变了整轮放弃、超出内存上限主动降级、加载失败（由调用方 fail）。
   * v2.2.11：旧签名是 `Promise<void>`，`ensure()` 只能从「没有 unavailableReason」反推成功，
   * 而并发后台校正推进代次后提前返回的那一轮既没有报错也没有提交，被误报成可用。
   */
  private async refresh(): Promise<boolean> {
    const { loader, maxOrders = ORDER_INDEX_MAX_ORDERS, maxItems = ORDER_INDEX_MAX_ITEMS } = this.options;
    const now = this.now();
    /**
     * v2.2.10：本轮刷新的状态代次基线。
     * 旧代码在 `await` 之间不校验代次：加载期间账套被销毁（`release()`）、加载失败降级（`fail()`）、
     * 分区被 LRU 淘汰（`markInvalidated()`）或另一轮刷新已经提交时，这一轮醒来仍会把**旧快照**
     * 灌回 `rows` 并清掉 `invalidatedFlag`——解密后的行重新常驻在一个已销毁/已停止维护的分区上，
     * `dirty.ack` 也会把一个早该作废的登记快照销账。
     * 每个 `await` 返回后、任何状态写入之前都校验一次：代次变了就整轮放弃。
     */
    let generation = this.stateGeneration;
    const stale = () => this.stateGeneration !== generation;
    const fp = await loader.fingerprint();
    if (stale()) return false;

    if (fp.count > maxOrders || fp.itemCount > maxItems) {
      // 超出常驻内存预算：清空并退回旧路径。只记规模，不记内容。
      this.release();
      this.unavailableReason = 'size-limit';
      return false;
    }

    const dirty = this.options.dirty
      ? this.options.dirty.snapshot()
      : { version: 0, full: false, ids: [] as string[], openTransactions: 0 };
    // 父表没动但明细数变了 → 极可能是「只改明细」的写入（明细表无 updated_at），必须全量重载；
    // 父表本身有变化时走增量：变化过的单据会连同明细一起重读。
    const parentChanged = fp.maxUpdatedAt !== this.maxUpdatedAt || fp.count !== this.count;
    // v2.2.02：与 search-cache.ts 的 needFullReload 对齐（旧判定漏了三种「增量读不到」的情形）：
    //  - 索引是空的（count 0 / 水位 0）却已经有行：下面的 loadSince 只在 maxUpdatedAt > 0 时才发，
    //    空索引永远补不上第一批行，只能全量重载；
    //  - 指纹的最大 updated_at 比水位更旧：全量备份导入 / 初始化回填会把旧时间戳写回库，
    //    增量按 `updated_at >= 水位` 读不到它们，行数还可能不降反升；
    //  - 行数变多但最大 updated_at 没有前进：新行带的是「不新于水位」的时间戳，gte 也读不全。
    const needFull =
      this.count < 0 ||
      (this.count === 0 && fp.count > 0) ||
      fp.count < this.count ||
      fp.maxUpdatedAt < this.maxUpdatedAt ||
      (fp.count > this.count && fp.maxUpdatedAt <= this.maxUpdatedAt) ||
      dirty.full ||
      (fp.itemCount !== this.itemCount && !parentChanged);

    if (needFull) {
      const entries = await loader.loadAll();
      if (stale()) return false;
      this.rows = new Map();
      this.residentItems = 0;
      for (const entry of entries) this.put(entry);
      this.lastFullReloadAt = now;
      this.stateGeneration += 1;
      // 本轮自己推进了代次：换成新基线，后续校验才不会把自己刚提交的结果当过期
      generation = this.stateGeneration;
    } else {
      let changed = false;
      if (dirty.ids.length > 0) {
        const patched = await loader.loadByIds(dirty.ids);
        if (stale()) return false;
        const seen = new Set<string>();
        for (const entry of patched) {
          this.put(entry);
          seen.add(entry.id);
        }
        // 重读不到的（已删除）从索引里移除，避免返回已删除单据
        for (const id of dirty.ids) if (!seen.has(id)) this.drop(id);
        changed = true;
      }
      if (this.maxUpdatedAt > 0 && fp.maxUpdatedAt > this.maxUpdatedAt) {
        // 用 >= 水位防止同一毫秒内的多次更新被漏掉
        const changedRows = await loader.loadSince(this.maxUpdatedAt);
        if (stale()) return false;
        for (const entry of changedRows) this.put(entry);
        if (changedRows.length > 0) changed = true;
      }
      if (changed) {
        this.stateGeneration += 1;
        generation = this.stateGeneration;
      }
    }

    // 增量合并后也必须守住上限：并发新增/增量刷新不能把常驻行数带过 500,000 单 / 1,200,000 明细；
    // 一旦越过就主动降级（清空 + 返回不可用），让路由回到原有精确路径，而不是继续增长。
    if (this.rows.size > maxOrders || this.residentItems > maxItems) {
      this.release();
      this.unavailableReason = 'size-limit';
      return false;
    }

    this.maxUpdatedAt = fp.maxUpdatedAt;
    this.count = fp.count;
    this.itemCount = fp.itemCount;
    this.loadedAt = now;
    this.unavailableReason = null;
    // 行已按指纹重新提交：此前清空/降级造成的失效状态到此解除（否则一次失败后的恢复会永久 503）
    this.invalidatedFlag = false;
    // 交回整份快照：登记表据此校验版本与取快照时的提交代次，事务内的快照不被销账
    this.options.dirty?.ack(dirty);
    // v2.2.08：定期全量校正放到 ack 之后——先把这个快照登记为最新，再排后台全量重载，
    // 避免校正重载先推进 stateGeneration，导致这次刚提交的快照被当成过期而销账失败。
    if (!needFull && this.lastFullReloadAt > 0 && now - this.lastFullReloadAt >= (this.options.fullReloadMs ?? FULL_RELOAD_MS)) {
      // 定期全量校正放后台：期间继续用增量结果，不阻塞当前请求。
      // 计时用 lastFullReloadAt（只有全量加载成功才前进），不能拿「最近一次刷新」来算，
      // 否则每次增量刷新都把计时重置，30 分钟校正永远不会触发。
      this.lastFullReloadAt = now;
      this.scheduleBackgroundReload();
    }
    return true;
  }

  private scheduleBackgroundReload(): void {
    if (this.backgroundReload) return;
    const generation = this.stateGeneration;
    const startWatermark = this.maxUpdatedAt;
    // v2.2.11：排这次校正的那一轮刷新。回调里只要在途的是**另一轮**刷新就要让路；
    // 自己那一轮可能还没来得及在 .finally 里置空 refreshing。
    const scheduledBy = this.refreshing;
    this.backgroundReload = this.options.loader
      .loadAll()
      .then((entries) => {
        // 加载期间若有更新的全量/增量提交或索引被释放，丢弃这份旧快照，不覆盖新状态；
        // v2.2.09：分区已被 LRU 淘汰（invalidatedFlag）时同样要丢弃，否则会把已停止同步的分区重新标成可用。
        // v2.2.11：前台还有一轮刷新在途（refreshing）时也要丢弃——旧代码把后台这份「开始得更早」的
        // 快照灌进去并推进代次，在途的前台刷新醒来发现代次变了整轮放弃（连 dirty 快照都不销账），
        // 而这次校正读到的又是旧数据。让前台那一轮先提交，校正留到下一个周期。
        if (generation !== this.stateGeneration || this.invalidatedFlag || (this.refreshing !== null && this.refreshing !== scheduledBy)) return;
        // v2.2.09：后台校正同样要守内存上限。旧代码直接 put 进 rows，加载期间涨过
        // 500,000 单 / 1,200,000 明细也不降级，常驻行数会被周期校正一路带大；先按条目统计，
        // 越限就清空并退回原有精确路径。
        const { maxOrders = ORDER_INDEX_MAX_ORDERS, maxItems = ORDER_INDEX_MAX_ITEMS } = this.options;
        let loadedItems = 0;
        for (const entry of entries) loadedItems += itemCountOf(entry);
        if (entries.length > maxOrders || loadedItems > maxItems) {
          this.release();
          this.unavailableReason = 'size-limit';
          return;
        }
        this.rows = new Map();
        this.residentItems = 0;
        for (const entry of entries) this.put(entry);
        // 水位回退到加载开始前：加载期间发生的写入由下一次查询增量补齐
        this.maxUpdatedAt = Math.min(this.maxUpdatedAt, startWatermark);
        this.lastFullReloadAt = this.now();
        this.stateGeneration += 1;
        this.invalidatedFlag = false;
      })
      .catch(() => {
        // 校正失败不影响现有索引：继续用增量结果，下一个周期再试
      })
      .finally(() => {
        this.backgroundReload = null;
      });
  }
}

// ---------------------------------------------------------------------------------------------
// 真实的加载器（按账套 schema）
// ---------------------------------------------------------------------------------------------

const SALES_SELECT = {
  id: true,
  orderNo: true,
  orderDate: true,
  createdAt: true,
  status: true,
  orderType: true,
  paymentStatus: true,
  invoiceStatus: true,
  printStatus: true,
  receivableAmount: true,
  receivedAmount: true,
  unpaidAmount: true,
  remark: true,
  trackingNo: true,
  items: { select: { productId: true, spec: true, skuCode: true, barcode: true, remark: true } },
} as const;

const PURCHASE_SELECT = {
  id: true,
  orderNo: true,
  orderDate: true,
  createdAt: true,
  status: true,
  payableAmount: true,
  paidAmount: true,
  unpaidAmount: true,
  remark: true,
  items: { select: { productId: true, spec: true, skuCode: true, remark: true } },
} as const;

type SalesRow = {
  id: string;
  orderNo: string;
  orderDate: Date;
  createdAt: Date;
  status: string;
  orderType: string;
  paymentStatus: string;
  invoiceStatus: string;
  printStatus: string;
  receivableAmount: unknown;
  receivedAmount: unknown;
  unpaidAmount: unknown;
  remark: string | null;
  trackingNo: string | null;
  items: Array<{ productId: string; spec: string | null; skuCode: string | null; barcode: string | null; remark: string | null }>;
};

type PurchaseRow = {
  id: string;
  orderNo: string;
  orderDate: Date;
  createdAt: Date;
  status: string;
  payableAmount: unknown;
  paidAmount: unknown;
  unpaidAmount: unknown;
  remark: string | null;
  items: Array<{ productId: string; spec: string | null; skuCode: string | null; remark: string | null }>;
};

function toItemEntry(item: { productId: string; spec?: string | null; skuCode?: string | null; barcode?: string | null; remark?: string | null }): OrderItemIndexEntry {
  return {
    productId: item.productId,
    spec: textLower(item.spec),
    skuCode: textLower(item.skuCode),
    barcode: textLower(item.barcode),
    remark: textLower(item.remark),
  };
}

export function toSalesOrderIndexEntry(row: SalesRow): SalesOrderIndexEntry {
  return {
    id: row.id,
    orderNo: row.orderNo,
    orderNoLower: row.orderNo.toLowerCase(),
    orderDate: toMillis(row.orderDate),
    createdAt: toMillis(row.createdAt),
    status: row.status,
    orderType: row.orderType,
    paymentStatus: row.paymentStatus,
    invoiceStatus: row.invoiceStatus,
    printStatus: row.printStatus,
    receivableAmount: numeric(row.receivableAmount),
    receivedAmount: numeric(row.receivedAmount),
    unpaidAmount: numeric(row.unpaidAmount),
    remark: textLower(row.remark),
    remarkNull: row.remark === null || row.remark === undefined || isDecryptionErrorValue(row.remark),
    trackingNo: textLower(row.trackingNo),
    items: (row.items ?? []).map(toItemEntry),
  };
}

export function toPurchaseOrderIndexEntry(row: PurchaseRow): PurchaseOrderIndexEntry {
  return {
    id: row.id,
    orderNo: row.orderNo,
    orderNoLower: row.orderNo.toLowerCase(),
    orderDate: toMillis(row.orderDate),
    createdAt: toMillis(row.createdAt),
    status: row.status,
    payableAmount: numeric(row.payableAmount),
    paidAmount: numeric(row.paidAmount),
    unpaidAmount: numeric(row.unpaidAmount),
    remark: textLower(row.remark),
    items: (row.items ?? []).map(toItemEntry),
  };
}

interface FingerprintRow {
  m: Date | null;
  c: bigint | number;
  ic: bigint | number;
}

/**
 * 分批按主键 keyset 推进加载：每批只读索引需要的最小列（含已解密明细），
 * 峰值内存为「一批行 + 已建索引」，而不是整表行对象。
 */
async function loadSalesPages(schema: string, where: Record<string, unknown> | null): Promise<SalesOrderIndexEntry[]> {
  const db = getPrismaForSchema(requireValidTenantSchema(schema));
  const out: SalesOrderIndexEntry[] = [];
  let cursor: string | null = null;
  for (;;) {
    const pageWhere = cursor ? { AND: [where ?? {}, { id: { gt: cursor } }] } : (where ?? {});
    const page = (await db.salesOrder.findMany({
      where: pageWhere,
      select: SALES_SELECT,
      orderBy: { id: 'asc' },
      take: LOAD_BATCH_SIZE,
    })) as unknown as SalesRow[];
    for (const row of page) out.push(toSalesOrderIndexEntry(row));
    if (page.length < LOAD_BATCH_SIZE) break;
    cursor = page[page.length - 1]?.id ?? null;
    if (!cursor) break;
  }
  return out;
}

async function loadPurchasePages(schema: string, where: Record<string, unknown> | null): Promise<PurchaseOrderIndexEntry[]> {
  const db = getPrismaForSchema(requireValidTenantSchema(schema));
  const out: PurchaseOrderIndexEntry[] = [];
  let cursor: string | null = null;
  for (;;) {
    const pageWhere = cursor ? { AND: [where ?? {}, { id: { gt: cursor } }] } : (where ?? {});
    const page = (await db.purchaseOrder.findMany({
      where: pageWhere,
      select: PURCHASE_SELECT,
      orderBy: { id: 'asc' },
      take: LOAD_BATCH_SIZE,
    })) as unknown as PurchaseRow[];
    for (const row of page) out.push(toPurchaseOrderIndexEntry(row));
    if (page.length < LOAD_BATCH_SIZE) break;
    cursor = page[page.length - 1]?.id ?? null;
    if (!cursor) break;
  }
  return out;
}

function createSalesLoader(schema: string): OrderIndexLoader<SalesOrderIndexEntry> {
  const db = getPrismaForSchema(requireValidTenantSchema(schema));
  return {
    fingerprint: async () => {
      const rows = await db.$queryRaw<FingerprintRow[]>`
        SELECT (SELECT max(updated_at) FROM sales_orders) AS m,
               (SELECT count(*) FROM sales_orders) AS c,
               (SELECT count(*) FROM sales_order_items) AS ic
      `;
      const row = rows[0];
      return {
        maxUpdatedAt: row?.m ? toMillis(row.m) : 0,
        count: Number(row?.c ?? 0),
        itemCount: Number(row?.ic ?? 0),
      };
    },
    loadAll: () => loadSalesPages(schema, null),
    loadSince: (since: number) => loadSalesPages(schema, { updatedAt: { gte: new Date(since) } }),
    loadByIds: (ids: readonly string[]) => loadSalesPages(schema, { id: { in: [...new Set(ids)] } }),
  };
}

function createPurchaseLoader(schema: string): OrderIndexLoader<PurchaseOrderIndexEntry> {
  const db = getPrismaForSchema(requireValidTenantSchema(schema));
  return {
    fingerprint: async () => {
      const rows = await db.$queryRaw<FingerprintRow[]>`
        SELECT (SELECT max(updated_at) FROM purchase_orders) AS m,
               (SELECT count(*) FROM purchase_orders) AS c,
               (SELECT count(*) FROM purchase_order_items) AS ic
      `;
      const row = rows[0];
      return {
        maxUpdatedAt: row?.m ? toMillis(row.m) : 0,
        count: Number(row?.c ?? 0),
        itemCount: Number(row?.ic ?? 0),
      };
    },
    loadAll: () => loadPurchasePages(schema, null),
    loadSince: (since: number) => loadPurchasePages(schema, { updatedAt: { gte: new Date(since) } }),
    loadByIds: (ids: readonly string[]) => loadPurchasePages(schema, { id: { in: [...new Set(ids)] } }),
  };
}

// ---------------------------------------------------------------------------------------------
// 注册表：按 schema 分区 + 多账套 LRU
// ---------------------------------------------------------------------------------------------

interface RegistryEntry {
  kind: OrderIndexKind;
  schema: string;
  lastUsed: number;
}

/** LRU 只记录「账套 + 分类」，每个分区的行数据都在自己的 store 里，不会跨界读写 */
interface OrderSearchCacheRegistry {
  registry: Map<string, RegistryEntry>;
  salesStores: Map<string, OrderIndexStore<SalesOrderIndexEntry>>;
  purchaseStores: Map<string, OrderIndexStore<PurchaseOrderIndexEntry>>;
}

/**
 * 注册表与 store 表必须挂在 `globalThis` 上：Next.js 生产构建会把本模块打进多个路由 chunk，
 * 各自一份模块作用域。若各 chunk 自己 new Map，列表路由建的索引与其写后失效登记在 A chunk，
 * 而 `invalidateOrderSearchCache`（备份恢复 / 账套销毁）与导出路由命中 B chunk 时清不到真正的
 * 那份缓存：解密后的明文会留在进程里继续被返回，内存也不受 LRU 上限约束。
 */
const globalForOrderSearchCache = globalThis as unknown as {
  __jhErpOrderSearchCache?: OrderSearchCacheRegistry;
};

const orderSearchCacheRegistry = (globalForOrderSearchCache.__jhErpOrderSearchCache ??= {
  registry: new Map<string, RegistryEntry>(),
  salesStores: new Map<string, OrderIndexStore<SalesOrderIndexEntry>>(),
  purchaseStores: new Map<string, OrderIndexStore<PurchaseOrderIndexEntry>>(),
});

const registry = orderSearchCacheRegistry.registry;
const salesStores = orderSearchCacheRegistry.salesStores;
const purchaseStores = orderSearchCacheRegistry.purchaseStores;

function registryKey(kind: OrderIndexKind, schema: string): string {
  return `${kind}:${schema}`;
}

function storeMapFor(kind: OrderIndexKind): Map<string, { release(): void; markInvalidated(): void }> {
  return (kind === 'sales' ? salesStores : purchaseStores) as unknown as Map<string, { release(): void; markInvalidated(): void }>;
}

/**
 * 从注册表移除一个分区。
 *  - `clearRows: false`（LRU 淘汰）：丢掉注册表与 store Map 里的引用，但不就地清空——
 *    正在使用这个快照的在途请求仍持有 store 对象，能拿到完整数据，最后一个引用释放后由 GC 回收，
 *    避免“请求中途被清空导致结果变少”；同时保证超过 ORDER_INDEX_MAX_SCHEMAS 时不会在进程内无限累积。
 *    这类分区此后不再被刷新与写后同步维护，因此同时打上 `invalidated` 标记，
 *    让路由选择「重试」而不是相信一个已停止维护的快照。
 *  - `clearRows: true`（账套销毁 / 测试清理）：立即清空解密内容（`release()` 自带失效标记）。
 */
function dropEntry(key: string, { clearRows }: { clearRows: boolean }): void {
  const entry = registry.get(key);
  if (!entry) return;
  registry.delete(key);
  const stores = storeMapFor(entry.kind);
  const store = stores.get(entry.schema);
  if (!store) return;
  // 两种淘汰都要标失效：清空时行已经没了；LRU 保留行只是为了让在途请求读完不崩溃，
  // 但这个分区已不再被刷新与写后同步维护，路由必须据此重试而不是继续相信它。
  if (clearRows) store.release();
  else store.markInvalidated();
  // 关键：淘汰时也必须删掉 Map 引用。只删注册表而把 store 留在 Map 里，
  // 会让被淘汰账套的解密行永久驻留（每个新账套再叠一份），上限形同虚设。
  stores.delete(entry.schema);
}

function enforceSchemaLimit(keepKey: string): void {
  while (registry.size > ORDER_INDEX_MAX_SCHEMAS) {
    let oldestKey: string | null = null;
    let oldest = Number.POSITIVE_INFINITY;
    for (const [key, entry] of registry) {
      if (key === keepKey) continue;
      if (entry.lastUsed < oldest) {
        oldest = entry.lastUsed;
        oldestKey = key;
      }
    }
    if (!oldestKey) return;
    dropEntry(oldestKey, { clearRows: false });
  }
}

function touch(key: string): void {
  const entry = registry.get(key);
  if (entry) entry.lastUsed = Date.now();
}

/**
 * 销售单索引：返回 null 表示本次不能使用索引（超上限 / 加载失败冷却中），
 * 调用方必须退回原有路径——宁可慢，也不返回错误结果。
 */
export async function getSalesOrderIndexStore(
  schema: string,
  /** 测试注入的加载器；生产调用不传，永远用真实数据库加载器 */
  loaderOverride?: OrderIndexLoader<SalesOrderIndexEntry>,
): Promise<OrderIndexStore<SalesOrderIndexEntry> | null> {
  const safe = requireValidTenantSchema(schema);
  const key = registryKey('sales', safe);
  let store = salesStores.get(safe);
  if (!store) {
    const created = new OrderIndexStore<SalesOrderIndexEntry>({
      loader: loaderOverride ?? createSalesLoader(safe),
      dirty: {
        snapshot: () => orderIndexDirtySnapshot(safe, 'sales'),
        ack: (snapshot) => ackOrderIndexDirty(safe, 'sales', snapshot.version, snapshot.openTransactions),
      },
    });
    store = created;
    salesStores.set(safe, created);
    registry.set(key, { kind: 'sales', schema: safe, lastUsed: Date.now() });
  }
  touch(key);
  enforceSchemaLimit(key);
  const ready = await store.ensure();
  return ready ? store : null;
}

export async function getPurchaseOrderIndexStore(
  schema: string,
  /** 测试注入的加载器；生产调用不传，永远用真实数据库加载器 */
  loaderOverride?: OrderIndexLoader<PurchaseOrderIndexEntry>,
): Promise<OrderIndexStore<PurchaseOrderIndexEntry> | null> {
  const safe = requireValidTenantSchema(schema);
  const key = registryKey('purchase', safe);
  let store = purchaseStores.get(safe);
  if (!store) {
    const created = new OrderIndexStore<PurchaseOrderIndexEntry>({
      loader: loaderOverride ?? createPurchaseLoader(safe),
      dirty: {
        snapshot: () => orderIndexDirtySnapshot(safe, 'purchase'),
        ack: (snapshot) => ackOrderIndexDirty(safe, 'purchase', snapshot.version, snapshot.openTransactions),
      },
    });
    store = created;
    purchaseStores.set(safe, created);
    registry.set(key, { kind: 'purchase', schema: safe, lastUsed: Date.now() });
  }
  touch(key);
  enforceSchemaLimit(key);
  const ready = await store.ensure();
  return ready ? store : null;
}

// ---------------------------------------------------------------------------------------------
// 对路由暴露的检索 / 排序 / 汇总接口
// ---------------------------------------------------------------------------------------------

/**
 * 密文条件 → 精确命中的单据 ID 集合（不截断）+ 本次使用的索引快照。
 * 返回 null 表示索引不可用：调用方必须放弃本次优化，走原有（逐行解密）的精确路径。
 * 把 store 一起返回，避免同一请求里为排序/汇总再取一次（那会多跑一条指纹 SQL）。
 */
export interface SalesOrderMatchResult {
  ids: string[];
  store: OrderIndexStore<SalesOrderIndexEntry>;
}

export interface PurchaseOrderMatchResult {
  ids: string[];
  store: OrderIndexStore<PurchaseOrderIndexEntry>;
}

export async function resolveSalesOrderMatch(schema: string, criteria: SalesOrderMatchCriteria): Promise<SalesOrderMatchResult | null> {
  const store = await getSalesOrderIndexStore(schema);
  if (!store) return null;
  return { ids: filterSalesOrderEntries(store.values(), criteria).map((entry) => entry.id), store };
}

export async function resolvePurchaseOrderMatch(schema: string, criteria: PurchaseOrderMatchCriteria): Promise<PurchaseOrderMatchResult | null> {
  const store = await getPurchaseOrderIndexStore(schema);
  if (!store) return null;
  return { ids: filterPurchaseOrderEntries(store.values(), criteria).map((entry) => entry.id), store };
}

export async function matchSalesOrderIds(schema: string, criteria: SalesOrderMatchCriteria): Promise<string[] | null> {
  const match = await resolveSalesOrderMatch(schema, criteria);
  return match ? match.ids : null;
}

export async function matchPurchaseOrderIds(schema: string, criteria: PurchaseOrderMatchCriteria): Promise<string[] | null> {
  const match = await resolvePurchaseOrderMatch(schema, criteria);
  return match ? match.ids : null;
}

export type SalesOrderSortField =
  | 'orderDate'
  | 'orderNo'
  | 'customerName'
  | 'receivableAmount'
  | 'receivedAmount'
  | 'unpaidAmount'
  | 'paymentStatus'
  | 'invoiceStatus'
  | 'status'
  | 'printStatus'
  | 'remark';

export interface OrderSortSpec {
  field: SalesOrderSortField;
  direction: 'asc' | 'desc';
  /** 按客户名排序时的客户名次（来自已解密客户索引） */
  customerRankOf?: (orderId: string) => number | undefined;
}

function compareNumbers(a: number, b: number, direction: 1 | -1): number {
  if (a === b) return 0;
  return a < b ? -direction : direction;
}

/**
 * 文本比较：`isNull` 为真的行按 PostgreSQL 默认的 NULLS LAST 语义排序
 * （ASC 时 NULL 在后、DESC 时 NULL 在前）。空字符串不是 NULL——它比任何非空文本都小，
 * 因此不能把 `remark = ''` 与 `remark IS NULL` 混为一谈。
 */
interface TextKey {
  value: string;
  isNull: boolean;
}

function compareText(a: TextKey, b: TextKey, direction: 1 | -1): number {
  if (a.isNull || b.isNull) {
    if (a.isNull && b.isNull) return 0;
    const nullFirst = direction === -1;
    return a.isNull === nullFirst ? -1 : 1;
  }
  if (a.value === b.value) return 0;
  return a.value < b.value ? -direction : direction;
}

function sortValue(entry: SalesOrderIndexEntry, spec: OrderSortSpec): { kind: 'number'; value: number } | ({ kind: 'text' } & TextKey) {
  switch (spec.field) {
    case 'orderDate':
      return { kind: 'number', value: entry.orderDate };
    case 'receivableAmount':
      return { kind: 'number', value: entry.receivableAmount };
    case 'receivedAmount':
      return { kind: 'number', value: entry.receivedAmount };
    case 'unpaidAmount':
      return { kind: 'number', value: entry.unpaidAmount };
    case 'paymentStatus':
      return { kind: 'number', value: rankOf(PAYMENT_STATUS_RANK, entry.paymentStatus) };
    case 'invoiceStatus':
      return { kind: 'number', value: rankOf(INVOICE_STATUS_RANK, entry.invoiceStatus) };
    case 'status':
      return { kind: 'number', value: rankOf(ORDER_STATUS_RANK, entry.status) };
    case 'printStatus':
      return { kind: 'number', value: rankOf(PRINT_STATUS_RANK, entry.printStatus) };
    case 'orderNo':
      return { kind: 'text', value: entry.orderNo, isNull: false };
    case 'remark':
      // 存了空字符串的备注（不是 NULL）排在最前，NULL 按 NULLS LAST 处理
      return { kind: 'text', value: entry.remark, isNull: entry.remarkNull };
    case 'customerName':
      // 客户名排序由 customerRankOf 处理（见 sortSalesOrderIdsInIndexOrder）
      return { kind: 'number', value: 0 };
  }
}

/**
 * 大命中集合（> ORDER_INDEX_INLINE_MAX_IDS）时的内存排序：
 * 复刻列表的 `orderBy: [{sortBy}, {createdAt: 'desc'}, {id: 'asc'}]`，
 * 让分页窗口与数据库排序一致（集成测试逐字段与真实 ORDER BY 核对）。
 */
export function sortSalesOrderIdsInIndexOrder(
  store: OrderIndexStore<SalesOrderIndexEntry>,
  ids: readonly string[],
  spec: OrderSortSpec,
): string[] {
  const direction: 1 | -1 = spec.direction === 'asc' ? 1 : -1;
  const rows = ids.map((id) => store.get(id)).filter((entry): entry is SalesOrderIndexEntry => Boolean(entry));
  const customerRank = spec.field === 'customerName' ? spec.customerRankOf : null;
  const rankOfOrder = (entry: SalesOrderIndexEntry): number => {
    if (!customerRank) return 0;
    const rank = customerRank(entry.id);
    return rank === undefined ? Number.MAX_SAFE_INTEGER : rank;
  };
  rows.sort((a, b) => {
    let cmp = 0;
    if (spec.field === 'customerName') {
      cmp = compareNumbers(rankOfOrder(a), rankOfOrder(b), direction);
    } else {
      const left = sortValue(a, spec);
      const right = sortValue(b, spec);
      if (left.kind === 'number' && right.kind === 'number') {
        cmp = compareNumbers(left.value, right.value, direction);
      } else if (left.kind === 'text' && right.kind === 'text') {
        cmp = compareText(left, right, direction);
      }
    }
    if (cmp !== 0) return cmp;
    const created = compareNumbers(a.createdAt, b.createdAt, -1);
    if (created !== 0) return created;
    return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
  });
  return rows.map((entry) => entry.id);
}

export interface OrderStatusCondition {
  equals?: string;
  notEquals?: string;
}

/**
 * 大命中集合下的「仅状态条件」快捷路径：列表默认只有 `status != VOIDED`（或显式状态）
 * 这一个明文条件，而状态已在索引里，不必为它再让数据库扫一遍十万行回 ID。
 * 语义与 SQL `status = X` / `status <> X` 完全一致（两列均 NOT NULL）。
 */
export function filterSalesOrderIdsByStatus(
  store: OrderIndexStore<SalesOrderIndexEntry>,
  ids: readonly string[],
  condition: OrderStatusCondition,
): string[] {
  return ids.filter((id) => {
    const status = store.get(id)?.status;
    if (status === undefined) return false;
    if (condition.equals !== undefined && status !== condition.equals) return false;
    if (condition.notEquals !== undefined && status === condition.notEquals) return false;
    return true;
  });
}

export function filterPurchaseOrderIdsByStatus(
  store: OrderIndexStore<PurchaseOrderIndexEntry>,
  ids: readonly string[],
  condition: OrderStatusCondition,
): string[] {
  return ids.filter((id) => {
    const status = store.get(id)?.status;
    if (status === undefined) return false;
    if (condition.equals !== undefined && status !== condition.equals) return false;
    if (condition.notEquals !== undefined && status === condition.notEquals) return false;
    return true;
  });
}

/** 采购单列表只按 `[{orderDate: 'desc'}, {createdAt: 'desc'}, {id: 'asc'}]` 排序 */
export function sortPurchaseOrderIdsInIndexOrder(
  store: OrderIndexStore<PurchaseOrderIndexEntry>,
  ids: readonly string[],
): string[] {
  const rows = ids.map((id) => store.get(id)).filter((entry): entry is PurchaseOrderIndexEntry => Boolean(entry));
  rows.sort((a, b) => {
    const byDate = compareNumbers(a.orderDate, b.orderDate, -1);
    if (byDate !== 0) return byDate;
    const byCreated = compareNumbers(a.createdAt, b.createdAt, -1);
    if (byCreated !== 0) return byCreated;
    return a.id === b.id ? 0 : a.id < b.id ? -1 : 1;
  });
  return rows.map((entry) => entry.id);
}

export interface SalesOrderAmountSummary {
  receivableAmount: number;
  receivedAmount: number;
  unpaidAmount: number;
  grossProfit: number;
}

export interface PurchaseOrderAmountSummary {
  payableAmount: number;
  paidAmount: number;
  unpaidAmount: number;
}

/**
 * 大命中集合的汇总：一次参数化 SQL（`id = ANY($1::text[])`）在数据库里求和，
 * 与 Prisma `aggregate` 的 Decimal 求和语义一致（sum 由 PostgreSQL 计算，不由 JS 累加）。
 */
export async function sumSalesOrderAmounts(
  schema: string,
  ids: readonly string[],
  mode: 'mixed' | 'quote' | 'return' | 'sale-only' = 'mixed',
): Promise<SalesOrderAmountSummary> {
  if (ids.length === 0) return { receivableAmount: 0, receivedAmount: 0, unpaidAmount: 0, grossProfit: 0 };
  const db = getPrismaForSchema(requireValidTenantSchema(schema));
  /**
   * v2.1.91：与 `src/lib/order-list-summary.ts` 同一口径（列表表尾金额只算已完成单据）：
   *   · 混合视图：排除报价单，退货单金额按负数计入（`SUM(CASE WHEN order_type = 'RETURN' THEN -x ELSE x END)`）；
   *   · 单类型视图（QUOTE / RETURN / SALE）：只汇总该类型，正负照原值。
   */
  const typeFilter = mode === 'quote'
    ? `AND order_type = 'QUOTE'`
    : mode === 'return'
      ? `AND order_type = 'RETURN'`
      : mode === 'sale-only'
        ? `AND order_type = 'SALE'`
        : `AND order_type <> 'QUOTE'`;
  const sign = (column: string) => (mode === 'mixed' ? `CASE WHEN order_type = 'RETURN' THEN -${column} ELSE ${column} END` : column);
  const rows = await db.$queryRawUnsafe<Array<{ receivable: unknown; received: unknown; unpaid: unknown; gross: unknown }>>(
    `SELECT COALESCE(SUM(${sign('receivable_amount')}), 0)::text AS receivable,
            COALESCE(SUM(${sign('received_amount')}), 0)::text AS received,
            COALESCE(SUM(${sign('unpaid_amount')}), 0)::text AS unpaid,
            COALESCE(SUM(${sign('gross_profit')}), 0)::text AS gross
     FROM sales_orders
     WHERE id = ANY($1::text[]) AND status = 'COMPLETED' AND ledger_applied = true ${typeFilter}`,
    [...ids],
  );
  const row = rows[0];
  return {
    receivableAmount: numeric(row?.receivable ?? 0),
    receivedAmount: numeric(row?.received ?? 0),
    unpaidAmount: numeric(row?.unpaid ?? 0),
    grossProfit: numeric(row?.gross ?? 0),
  };
}

export async function sumPurchaseOrderAmounts(schema: string, ids: readonly string[]): Promise<PurchaseOrderAmountSummary> {
  if (ids.length === 0) return { payableAmount: 0, paidAmount: 0, unpaidAmount: 0 };
  const db = getPrismaForSchema(requireValidTenantSchema(schema));
  const rows = await db.$queryRaw<Array<{ payable: unknown; paid: unknown; unpaid: unknown }>>`
    SELECT COALESCE(SUM(payable_amount), 0)::text AS payable,
           COALESCE(SUM(paid_amount), 0)::text AS paid,
           COALESCE(SUM(unpaid_amount), 0)::text AS unpaid
    FROM purchase_orders
    WHERE id = ANY(${[...ids]}::text[]) AND status <> 'VOIDED'
  `;
  const row = rows[0];
  return {
    payableAmount: numeric(row?.payable ?? 0),
    paidAmount: numeric(row?.paid ?? 0),
    unpaidAmount: numeric(row?.unpaid ?? 0),
  };
}

// ---------------------------------------------------------------------------------------------
// 运维 / 测试
// ---------------------------------------------------------------------------------------------

/**
 * 按给定 ID 顺序回查行：分块查询（避免超长参数列表）后按原顺序拼接。
 * 只用于大命中集合的分页/导出——列表本身仍只回查当前页的整单。
 */
export async function fetchRowsInIdOrder<T extends { id: string }>(
  fetchChunk: (ids: string[]) => Promise<T[]>,
  ids: readonly string[],
  chunkSize = 500,
): Promise<T[]> {
  const out: T[] = [];
  for (let index = 0; index < ids.length; index += chunkSize) {
    const chunk = ids.slice(index, index + chunkSize);
    if (chunk.length === 0) continue;
    const found = await fetchChunk(chunk);
    const byId = new Map(found.map((row) => [row.id, row]));
    for (const id of chunk) {
      const row = byId.get(id);
      if (row) out.push(row);
    }
  }
  return out;
}

/** 清空索引（测试与账套销毁用）：按 schema 独立释放，不影响其他账套 */
export function invalidateOrderSearchCache(schema?: string): void {
  if (schema) {
    dropEntry(registryKey('sales', schema), { clearRows: true });
    dropEntry(registryKey('purchase', schema), { clearRows: true });
    // 备份恢复后调用：即使注册表里已没有该账套（被 LRU 淘汰过），也要确保分区引用全部丢掉
    salesStores.delete(schema);
    purchaseStores.delete(schema);
    clearOrderIndexDirty(schema);
    return;
  }
  for (const key of Array.from(registry.keys())) dropEntry(key, { clearRows: true });
  salesStores.clear();
  purchaseStores.clear();
  clearOrderIndexDirty();
}

export interface OrderIndexSnapshot {
  kind: OrderIndexKind;
  schema: string;
  rows: number;
  unavailableReason: string | null;
}

/** 只读状态快照（不含任何业务字段）：运维与测试观察用 */
export function orderSearchCacheStats(): OrderIndexSnapshot[] {
  const out: OrderIndexSnapshot[] = [];
  for (const [schema, store] of salesStores) {
    const status = store.status();
    out.push({ kind: 'sales', schema, rows: status.rows, unavailableReason: status.unavailableReason });
  }
  for (const [schema, store] of purchaseStores) {
    const status = store.status();
    out.push({ kind: 'purchase', schema, rows: status.rows, unavailableReason: status.unavailableReason });
  }
  return out;
}
