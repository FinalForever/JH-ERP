import { Client } from 'pg';
import type { ClientConfig } from 'pg';

export interface PgConnectionLease {
  release(): void;
}

export interface PgConnectionLeaseRequest {
  promise: Promise<PgConnectionLease>;
  cancel(): void;
}

interface QueuedLeaseRequest {
  settled: boolean;
  timer?: ReturnType<typeof setTimeout>;
  resolve(lease: PgConnectionLease): void;
  reject(error: Error): void;
}

export interface PgConnectionBudget {
  readonly limit: number;
  readonly activeCount: number;
  readonly waitingCount: number;
  acquire(): PgConnectionLeaseRequest;
}

export const PG_CONNECTION_BUDGET_TIMEOUT = 'PG_CONNECTION_BUDGET_TIMEOUT';
export const PG_CONNECTION_BUDGET_CANCELLED = 'PG_CONNECTION_BUDGET_CANCELLED';

function budgetError(message: string, code: string): Error & { code: string } {
  return Object.assign(new Error(message), { code });
}

/** A FIFO permit gate shared by every per-schema pg.Pool in one Node process. */
export function createPgConnectionBudget(limit: number, waitTimeoutMs = readConfiguredWaitTimeout()): PgConnectionBudget {
  if (!Number.isInteger(limit) || limit < 1) {
    throw new Error('PG connection budget must be a positive integer');
  }
  if (!Number.isInteger(waitTimeoutMs) || waitTimeoutMs < 100 || waitTimeoutMs > 19999) {
    throw new Error('PG_CONNECTION_WAIT_TIMEOUT_MS must be an integer between 100 and 19999 milliseconds');
  }

  let active = 0;
  const queue: QueuedLeaseRequest[] = [];

  function removeFromQueue(entry: QueuedLeaseRequest): void {
    if (entry.timer) clearTimeout(entry.timer);
    const index = queue.indexOf(entry);
    if (index >= 0) queue.splice(index, 1);
  }

  function makeLease(): PgConnectionLease {
    let released = false;
    return {
      release() {
        if (released) return;
        released = true;
        while (queue.length > 0) {
          const next = queue.shift();
          if (!next || next.settled) continue;
          next.settled = true;
          if (next.timer) clearTimeout(next.timer);
          // Transfer this permit directly to the oldest waiter; active remains constant.
          next.resolve(makeLease());
          return;
        }
        active -= 1;
      },
    };
  }

  return {
    limit,
    get activeCount() {
      return active;
    },
    get waitingCount() {
      return queue.length;
    },
    acquire() {
      if (active < limit && queue.length === 0) {
        active += 1;
        return { promise: Promise.resolve(makeLease()), cancel() {} };
      }

      let resolveRequest!: (lease: PgConnectionLease) => void;
      let rejectRequest!: (error: Error) => void;
      const promise = new Promise<PgConnectionLease>((resolve, reject) => {
        resolveRequest = resolve;
        rejectRequest = reject;
      });
      const entry: QueuedLeaseRequest = {
        settled: false,
        resolve: resolveRequest,
        reject: rejectRequest,
      };
      queue.push(entry);
      entry.timer = setTimeout(() => {
        if (entry.settled) return;
        entry.settled = true;
        removeFromQueue(entry);
        entry.reject(budgetError(`PG connection budget wait exceeded ${waitTimeoutMs}ms`, PG_CONNECTION_BUDGET_TIMEOUT));
      }, waitTimeoutMs);
      entry.timer.unref?.();

      return {
        promise,
        cancel() {
          if (entry.settled) return;
          entry.settled = true;
          removeFromQueue(entry);
          entry.reject(budgetError('PG connection budget wait cancelled', PG_CONNECTION_BUDGET_CANCELLED));
        },
      };
    },
  };
}

const DEFAULT_PG_CONNECTION_BUDGET = 40;
const MAX_PG_CONNECTION_BUDGET = 90;
const DEFAULT_PG_CONNECTION_WAIT_TIMEOUT_MS = 15000;

function readConfiguredWaitTimeout(): number {
  const raw = process.env.PG_CONNECTION_WAIT_TIMEOUT_MS ?? String(DEFAULT_PG_CONNECTION_WAIT_TIMEOUT_MS);
  if (!/^\d+$/.test(raw)) {
    throw new Error('PG_CONNECTION_WAIT_TIMEOUT_MS must be an integer between 100 and 19999 milliseconds');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 100 || value > 19999) {
    throw new Error('PG_CONNECTION_WAIT_TIMEOUT_MS must be an integer between 100 and 19999 milliseconds');
  }
  return value;
}

function readConfiguredBudget(): number {
  const raw = process.env.PG_CONNECTION_BUDGET ?? String(DEFAULT_PG_CONNECTION_BUDGET);
  if (!/^\d+$/.test(raw)) {
    throw new Error('PG_CONNECTION_BUDGET must be an integer between 1 and 90');
  }
  const value = Number(raw);
  if (!Number.isSafeInteger(value) || value < 1 || value > MAX_PG_CONNECTION_BUDGET) {
    throw new Error('PG_CONNECTION_BUDGET must be an integer between 1 and 90');
  }
  return value;
}

type BudgetGlobal = typeof globalThis & {
  __jhErpPgConnectionBudget?: PgConnectionBudget;
};

const budgetGlobal = globalThis as BudgetGlobal;
const processPgConnectionBudget =
  budgetGlobal.__jhErpPgConnectionBudget ?? createPgConnectionBudget(readConfiguredBudget());
budgetGlobal.__jhErpPgConnectionBudget = processPgConnectionBudget;

/**
 * Keep the public pool from consuming the whole process budget and leave the
 * remainder available to the active tenant pool. The process-wide gate remains
 * authoritative across every tenant schema.
 */
export function getPgPoolMax(schema: 'public' | 'tenant', budget = processPgConnectionBudget.limit): number {
  if (!Number.isInteger(budget) || budget < 1) {
    throw new Error('PG connection budget must be a positive integer');
  }

  const publicShare = Math.max(1, Math.floor(budget / 2));
  if (schema === 'public') return Math.min(10, publicShare);
  return Math.min(5, Math.max(1, budget - publicShare));
}

function acquireProcessPgConnectionSlot(): PgConnectionLeaseRequest {
  return processPgConnectionBudget.acquire();
}

/**
 * pg.Pool creates one Client per physical connection. This client acquires a
 * process-wide permit before opening a socket and releases it only when that
 * socket is closed. Per-schema search_path remains isolated in each pool.
 */
export class BudgetedPgClient extends Client {
  private budgetLease?: PgConnectionLease;
  private cancelBudgetWait?: () => void;
  private endRequested = false;

  constructor(config?: string | ClientConfig) {
    super(config);
    this.once('end', () => this.releaseBudgetLease());
  }

  override connect(): Promise<this>;
  override connect(callback: ((err: Error) => void) | ((err: null, client: this) => void)): void;
  override connect(
    callback?: ((err: Error) => void) | ((err: null, client: this) => void),
  ): Promise<this> | void {
    const request = acquireProcessPgConnectionSlot();
    this.cancelBudgetWait = request.cancel;

    if (callback) {
      void request.promise
        .then((lease) => {
          this.cancelBudgetWait = undefined;
          if (this.endRequested) {
            lease.release();
            (callback as (err: Error) => void)(new Error('PG client ended before connection permit was granted'));
            return;
          }
          this.budgetLease = lease;
          const connectWithCallback = super.connect.bind(this) as unknown as (
            done: (err: Error | null, client?: Client) => void,
          ) => void;
          connectWithCallback((err, client) => {
            if (err) {
              this.releaseBudgetLease();
              (callback as (connectError: Error) => void)(err);
              return;
            }
            (callback as (connectError: null, connectedClient: this) => void)(null, (client || this) as this);
          });
        })
        .catch((error: unknown) => {
          const connectError = error instanceof Error ? error : new Error(String(error));
          (callback as (err: Error) => void)(connectError);
        });
      return;
    }

    return request.promise
      .then((lease) => {
        this.cancelBudgetWait = undefined;
        if (this.endRequested) {
          lease.release();
          throw new Error('PG client ended before connection permit was granted');
        }
        this.budgetLease = lease;
        const connectPromise = super.connect.bind(this) as unknown as () => Promise<Client>;
        return connectPromise()
          .catch((error: unknown) => {
            this.releaseBudgetLease();
            throw error;
          })
          .then(() => this);
      })
      .catch((error: unknown) => {
        throw error instanceof Error ? error : new Error(String(error));
      });
  }

  override end(): Promise<void>;
  override end(callback: (err: Error) => void): void;
  override end(callback?: (err: Error) => void): Promise<void> | void {
    this.endRequested = true;
    this.cancelBudgetWait?.();
    this.cancelBudgetWait = undefined;

    if (callback) {
      const endWithCallback = super.end.bind(this) as unknown as (done: (err?: Error | null) => void) => void;
      endWithCallback((err) => {
        this.releaseBudgetLease();
        callback(err as Error);
      });
      return;
    }

    const endPromise = super.end.bind(this) as unknown as () => Promise<void>;
    return endPromise().finally(() => this.releaseBudgetLease());
  }

  private releaseBudgetLease(): void {
    const lease = this.budgetLease;
    this.budgetLease = undefined;
    lease?.release();
  }
}
