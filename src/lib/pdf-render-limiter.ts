/**
 * PDF 导出调度契约。当前单实例使用进程内实现；未来多实例可替换为 PostgreSQL 租约实现，
 * 租约必须支持心跳/过期回收，不能依赖 Redis。
 */
export type PdfRenderIdentity = { tenantId: string; userId: string };
export type PdfRenderLease = { release: () => void };
export type PdfRenderScheduler = {
  acquire: (identity: PdfRenderIdentity, signal?: AbortSignal) => Promise<PdfRenderLease>;
  configure: (options: Partial<PdfRenderLimiterOptions>) => void;
  readonly stats: { running: number; queued: number };
};

export type PdfRenderLimiterOptions = {
  /** 同时运行的导出数（默认 2，范围 1–8） */
  maxConcurrent: number;
  /** 全局排队上限（默认 8，范围 0–64） */
  maxQueue: number;
  /** 排队等待上限毫秒（默认 20000，范围 100–120000） */
  queueTimeoutMs: number;
  /** 每个用户最多同时运行 1 个任务 */
  maxActivePerUser: 1;
  /** 每个用户最多排队 1 个任务 */
  maxQueuedPerUser: 1;
};

export type PdfRenderRejection = 'queue_full' | 'queue_timeout' | 'user_busy';

export class PdfRenderBusyError extends Error {
  constructor(
    public readonly reason: PdfRenderRejection,
    public readonly retryAfterSeconds: number,
  ) {
    super(`PDF render rejected: ${reason}`);
    this.name = 'PdfRenderBusyError';
  }
}

export class PdfRenderAbortedError extends Error {
  constructor() {
    super('PDF render request was aborted');
    this.name = 'PdfRenderAbortedError';
  }
}

function clampInt(raw: string | undefined, fallback: number, min: number, max: number): number {
  const value = Number.parseInt(String(raw ?? ''), 10);
  if (!Number.isFinite(value)) return fallback;
  return Math.max(min, Math.min(max, value));
}

export function pdfRenderLimiterOptionsFromEnv(env: Record<string, string | undefined> = process.env): PdfRenderLimiterOptions {
  return {
    maxConcurrent: clampInt(env.PDF_RENDER_CONCURRENCY, 2, 1, 8),
    maxQueue: clampInt(env.PDF_RENDER_QUEUE_MAX, 8, 0, 64),
    queueTimeoutMs: clampInt(env.PDF_RENDER_QUEUE_TIMEOUT_MS, 20_000, 100, 120_000),
    maxActivePerUser: 1,
    maxQueuedPerUser: 1,
  };
}

type Waiter = {
  identity: PdfRenderIdentity;
  tenantKey: string;
  userKey: string;
  resolve: (lease: PdfRenderLease) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
  signal?: AbortSignal;
  abortHandler?: () => void;
};

type TenantQueue = { users: Map<string, Waiter[]>; userOrder: string[] };
type ActiveRender = { userKey: string; startedAt: number };

/**
 * 进程内公平调度：先对租户 round-robin，再对同一租户内用户 round-robin。
 * 一个用户最多 1 跑 + 1 排；取消/超时会从队列移除并释放其名额。
 */
export class InMemoryPdfRenderScheduler implements PdfRenderScheduler {
  private running = 0;
  private queued = 0;
  private readonly tenantQueues = new Map<string, TenantQueue>();
  private readonly tenantOrder: string[] = [];
  private readonly activeByUser = new Map<string, number>();
  private readonly queuedByUser = new Map<string, number>();
  private readonly activeRenders = new Map<symbol, ActiveRender>();
  private readonly durationSamples: number[] = [];
  private estimatedRenderMs = 5_000;

  private options: PdfRenderLimiterOptions;

  constructor(options: PdfRenderLimiterOptions) {
    this.options = { ...options };
  }

  configure(options: Partial<PdfRenderLimiterOptions>): void {
    this.options = {
      ...this.options,
      ...options,
      maxActivePerUser: 1,
      maxQueuedPerUser: 1,
    };
    this.drain();
  }

  get stats() {
    return { running: this.running, queued: this.queued };
  }

  acquire(identity: PdfRenderIdentity, signal?: AbortSignal): Promise<PdfRenderLease> {
    const tenantKey = String(identity.tenantId || 'public');
    const userKey = `${tenantKey}:${String(identity.userId)}`;
    if (signal?.aborted) return Promise.reject(new PdfRenderAbortedError());

    const activeForUser = this.activeByUser.get(userKey) || 0;
    const queuedForUser = this.queuedByUser.get(userKey) || 0;
    if (queuedForUser >= this.options.maxQueuedPerUser) {
      return Promise.reject(new PdfRenderBusyError('user_busy', this.estimateRetryAfter(userKey)));
    }

    if (activeForUser === 0 && this.running < this.options.maxConcurrent && this.queued === 0) {
      return Promise.resolve(this.start(tenantKey, userKey));
    }

    if (this.queued >= this.options.maxQueue) {
      return Promise.reject(new PdfRenderBusyError('queue_full', this.estimateRetryAfter()));
    }

    return new Promise<PdfRenderLease>((resolve, reject) => {
      const waiter = {} as Waiter;
      Object.assign(waiter, {
        identity,
        tenantKey,
        userKey,
        resolve,
        reject,
        timer: setTimeout(() => {
          if (!this.removeWaiter(waiter)) return;
          this.finishWaiter(waiter);
          this.decrement(this.queuedByUser, userKey);
          reject(new PdfRenderBusyError('queue_timeout', 1));
          this.drain();
        }, this.options.queueTimeoutMs),
        signal,
      });
      if (signal) {
        waiter.abortHandler = () => {
          if (!this.removeWaiter(waiter)) return;
          this.finishWaiter(waiter);
          this.decrement(this.queuedByUser, userKey);
          reject(new PdfRenderAbortedError());
          this.drain();
        };
        signal.addEventListener('abort', waiter.abortHandler, { once: true });
      }
      // 处理注册 abort listener 与入队之间的竞态。
      if (signal?.aborted) {
        clearTimeout(waiter.timer);
        if (waiter.abortHandler) signal.removeEventListener('abort', waiter.abortHandler);
        reject(new PdfRenderAbortedError());
        return;
      }
      this.enqueue(waiter);
      this.queuedByUser.set(userKey, queuedForUser + 1);
      this.queued += 1;
      this.drain();
    });
  }

  private enqueue(waiter: Waiter) {
    let tenantQueue = this.tenantQueues.get(waiter.tenantKey);
    if (!tenantQueue) {
      tenantQueue = { users: new Map(), userOrder: [] };
      this.tenantQueues.set(waiter.tenantKey, tenantQueue);
      this.tenantOrder.push(waiter.tenantKey);
    }
    let userQueue = tenantQueue.users.get(waiter.userKey);
    if (!userQueue) {
      userQueue = [];
      tenantQueue.users.set(waiter.userKey, userQueue);
      tenantQueue.userOrder.push(waiter.userKey);
    }
    userQueue.push(waiter);
  }

  private removeWaiter(waiter: Waiter): boolean {
    const tenantQueue = this.tenantQueues.get(waiter.tenantKey);
    const userQueue = tenantQueue?.users.get(waiter.userKey);
    const index = userQueue?.indexOf(waiter) ?? -1;
    if (!tenantQueue || !userQueue || index < 0) return false;
    userQueue.splice(index, 1);
    this.queued -= 1;
    if (userQueue.length === 0) {
      tenantQueue.users.delete(waiter.userKey);
      this.removeFromOrder(tenantQueue.userOrder, waiter.userKey);
    }
    if (tenantQueue.users.size === 0) {
      this.tenantQueues.delete(waiter.tenantKey);
      this.removeFromOrder(this.tenantOrder, waiter.tenantKey);
    }
    return true;
  }

  private finishWaiter(waiter: Waiter) {
    clearTimeout(waiter.timer);
    if (waiter.signal && waiter.abortHandler) waiter.signal.removeEventListener('abort', waiter.abortHandler);
  }

  private takeNextWaiter(): Waiter | undefined {
    const tenantRounds = this.tenantOrder.length;
    for (let round = 0; round < tenantRounds; round += 1) {
      const tenantKey = this.tenantOrder.shift()!;
      const tenantQueue = this.tenantQueues.get(tenantKey);
      if (!tenantQueue || tenantQueue.userOrder.length === 0) {
        this.tenantQueues.delete(tenantKey);
        continue;
      }
      let selected: Waiter | undefined;
      const userRounds = tenantQueue.userOrder.length;
      for (let userRound = 0; userRound < userRounds; userRound += 1) {
        const userKey = tenantQueue.userOrder.shift()!;
        const userQueue = tenantQueue.users.get(userKey);
        if (!userQueue?.length) {
          tenantQueue.users.delete(userKey);
          continue;
        }
        if ((this.activeByUser.get(userKey) || 0) >= this.options.maxActivePerUser) {
          tenantQueue.userOrder.push(userKey);
          continue;
        }
        selected = userQueue.shift();
        if (userQueue.length > 0) tenantQueue.userOrder.push(userKey);
        else tenantQueue.users.delete(userKey);
        break;
      }
      if (tenantQueue.users.size > 0) this.tenantOrder.push(tenantKey);
      else this.tenantQueues.delete(tenantKey);
      if (!selected) continue;
      this.queued -= 1;
      this.decrement(this.queuedByUser, selected.userKey);
      this.finishWaiter(selected);
      return selected;
    }
    return undefined;
  }

  private drain() {
    while (this.running < this.options.maxConcurrent && this.queued > 0) {
      const waiter = this.takeNextWaiter();
      if (!waiter) break;
      if (waiter.signal?.aborted) {
        waiter.reject(new PdfRenderAbortedError());
        continue;
      }
      waiter.resolve(this.start(waiter.tenantKey, waiter.userKey));
    }
    this.assertSlotAccounting();
  }

  private start(tenantKey: string, userKey: string): PdfRenderLease {
    const token = Symbol('pdf-render-slot');
    const startedAt = Date.now();
    this.running += 1;
    this.activeByUser.set(userKey, (this.activeByUser.get(userKey) || 0) + 1);
    this.activeRenders.set(token, { userKey, startedAt });
    this.assertSlotAccounting();
    let released = false;
    return {
      release: () => {
        if (released) return;
        released = true;
        const active = this.activeRenders.get(token);
        if (!active) return;
        this.activeRenders.delete(token);
        this.running -= 1;
        this.decrement(this.activeByUser, userKey);
        const duration = Math.max(1, Date.now() - active.startedAt);
        this.durationSamples.push(duration);
        if (this.durationSamples.length > 20) this.durationSamples.shift();
        this.estimatedRenderMs = Math.max(1_000, Math.round(this.durationSamples.reduce((sum, value) => sum + value, 0) / this.durationSamples.length));
        this.drain();
      },
    };
  }

  private estimateRetryAfter(userKey?: string): number {
    const relevant = [...this.activeRenders.values()].filter((active) => !userKey || active.userKey === userKey);
    if (relevant.length === 0 && userKey) return this.estimateRetryAfter();
    if (relevant.length === 0) return 1;
    const now = Date.now();
    const earliestMs = Math.min(...relevant.map((active) => Math.max(1_000, this.estimatedRenderMs - (now - active.startedAt))));
    return Math.max(1, Math.ceil(earliestMs / 1000));
  }

  private decrement(map: Map<string, number>, key: string) {
    const next = (map.get(key) || 0) - 1;
    if (next > 0) map.set(key, next);
    else map.delete(key);
  }

  private removeFromOrder(order: string[], key: string) {
    const index = order.indexOf(key);
    if (index >= 0) order.splice(index, 1);
  }

  private assertSlotAccounting() {
    if (this.running !== this.activeRenders.size || this.running < 0 || this.queued < 0) {
      console.error('PDF scheduler slot accounting mismatch', {
        running: this.running,
        activeLeases: this.activeRenders.size,
        queued: this.queued,
      });
    }
  }
}

/**
 * 调度器必须挂在 `globalThis` 上（v2.1.80，与 prisma 连接池、搜索缓存同一做法）：
 * Next.js 生产构建会把本模块打进多个路由 chunk，每个 chunk 一份模块作用域。若单例是模块级
 * 变量，各自会 new 一个调度器，`PDF_RENDER_CONCURRENCY` 的并发上限就被乘成了「每 chunk 一份」，
 * 多份渲染同时跑会把 CPU 与内存峰值放大，排队与每用户限流也各算各的。
 */
const globalForPdfRenderScheduler = globalThis as unknown as {
  __jhErpPdfRenderScheduler?: PdfRenderScheduler | null;
};

export function getPdfRenderScheduler(options?: Partial<PdfRenderLimiterOptions>): PdfRenderScheduler {
  let shared = globalForPdfRenderScheduler.__jhErpPdfRenderScheduler ?? null;
  if (!shared) {
    shared = new InMemoryPdfRenderScheduler(pdfRenderLimiterOptionsFromEnv());
    globalForPdfRenderScheduler.__jhErpPdfRenderScheduler = shared;
  }
  if (options) shared.configure(options);
  return shared;
}
