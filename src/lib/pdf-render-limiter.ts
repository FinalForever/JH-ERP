/**
 * v2.1.25（N1）：PDF 导出并发闸门。每次导出都会启动一个净化 worker 和一个无头 Chromium，
 * 这里限制同一进程内同时运行的数量；超出时短暂排队，队列满、等待超时或同一用户占用过多时立即拒绝（路由返回 429）。
 */

export type PdfRenderLimiterOptions = {
  /** 同时运行的导出数（默认 2，范围 1–8） */
  maxConcurrent: number;
  /** 全局排队上限（默认 8，范围 0–64） */
  maxQueue: number;
  /** 排队等待上限毫秒（默认 20000，范围 100–120000） */
  queueTimeoutMs: number;
  /** 同一用户同时“运行 + 排队”的上限（默认 2，范围 1–8） */
  maxPerUser: number;
};

export type PdfRenderRejection = 'queue_full' | 'queue_timeout' | 'user_busy';

export class PdfRenderBusyError extends Error {
  constructor(public readonly reason: PdfRenderRejection) {
    super(`PDF render rejected: ${reason}`);
    this.name = 'PdfRenderBusyError';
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
    maxPerUser: clampInt(env.PDF_RENDER_MAX_PER_USER, 2, 1, 8),
  };
}

type Waiter = { resolve: (release: () => void) => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout>; userKey: string };

export class PdfRenderLimiter {
  private running = 0;
  private readonly queue: Waiter[] = [];
  private readonly perUser = new Map<string, number>();

  constructor(private readonly options: PdfRenderLimiterOptions) {}

  get stats() {
    return { running: this.running, queued: this.queue.length };
  }

  /** 取得一个渲染槽位；返回的 release() 必须在 finally 中调用（可重复调用，只生效一次）。 */
  acquire(userKey: string): Promise<() => void> {
    const inFlight = this.perUser.get(userKey) || 0;
    if (inFlight >= this.options.maxPerUser) return Promise.reject(new PdfRenderBusyError('user_busy'));
    if (this.running < this.options.maxConcurrent) {
      this.running += 1;
      this.perUser.set(userKey, inFlight + 1);
      return Promise.resolve(this.makeRelease(userKey));
    }
    if (this.queue.length >= this.options.maxQueue) return Promise.reject(new PdfRenderBusyError('queue_full'));
    this.perUser.set(userKey, inFlight + 1);
    return new Promise((resolve, reject) => {
      const waiter: Waiter = {
        userKey,
        resolve,
        reject,
        timer: setTimeout(() => {
          const index = this.queue.indexOf(waiter);
          if (index >= 0) this.queue.splice(index, 1);
          this.decrementUser(userKey);
          reject(new PdfRenderBusyError('queue_timeout'));
        }, this.options.queueTimeoutMs),
      };
      this.queue.push(waiter);
    });
  }

  private decrementUser(userKey: string) {
    const count = (this.perUser.get(userKey) || 0) - 1;
    if (count > 0) this.perUser.set(userKey, count);
    else this.perUser.delete(userKey);
  }

  private makeRelease(userKey: string): () => void {
    let released = false;
    return () => {
      if (released) return;
      released = true;
      this.decrementUser(userKey);
      const next = this.queue.shift();
      if (next) {
        clearTimeout(next.timer);
        next.resolve(this.makeRelease(next.userKey));
      } else {
        this.running -= 1;
      }
    };
  }
}

let sharedLimiter: PdfRenderLimiter | null = null;
export function getPdfRenderLimiter(): PdfRenderLimiter {
  if (!sharedLimiter) sharedLimiter = new PdfRenderLimiter(pdfRenderLimiterOptionsFromEnv());
  return sharedLimiter;
}
