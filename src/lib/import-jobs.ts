import { randomUUID } from 'crypto';

/**
 * v2.2.62：大批量 Excel 导入后台任务（`?async=1`）。
 *
 * 背景：5000 单 / 10000 行的销售单导入在反代 20s `proxy_read_timeout` 下会被网关 504 切断，
 * 浏览器看到失败、后台却还在写库。改造后 POST 只做鉴权、权限检查与文件接收校验，
 * 立刻返回 202 + jobId；解析、全表校验与分批写库在后台执行并实时更新进度，
 * 前端每秒轮询 `GET /api/import-jobs/[jobId]` 直到完成。
 *
 * 任务只存放在当前 Node 进程内存（与其它进程内缓存同一口径），完成后保留一段 TTL
 * 并在后续创建/查询时自动清理；过期记录不再可查（轮询端按 404 处理）。
 */

export type ImportJobKind = 'sales' | 'products' | 'customers';
export type ImportJobStatus = 'queued' | 'running' | 'completed' | 'failed';
export type ImportJobPhase = 'queued' | 'parsing' | 'validating' | 'importing' | 'completed' | 'failed';

export interface ImportJobProgressPatch {
  phase?: ImportJobPhase;
  currentBatch?: number;
  totalBatches?: number;
  processed?: number;
  total?: number;
}

export interface ImportJobSnapshot {
  jobId: string;
  kind: ImportJobKind;
  fileName: string;
  status: ImportJobStatus;
  phase: ImportJobPhase;
  currentBatch: number;
  totalBatches: number;
  processed: number;
  total: number;
  httpStatus: number | null;
  result: unknown | null;
  error: string | null;
  rowErrors: string[] | null;
  createdAt: string;
  updatedAt: string;
  completedAt: string | null;
}

export interface ImportJobInternal extends ImportJobSnapshot {
  tenantSchema: string;
  userId: string;
  /** 完成时间（毫秒时间戳），用于 TTL 清理；运行中为 null。 */
  finishedAtMs: number | null;
}

export interface ImportJobAccessUser {
  userId: string;
  tenantSchema: string;
  role?: string | null;
  isSuperAdmin?: boolean;
}

interface ImportJobReservation {
  tenantSchema: string;
  expiresAtMs: number;
}

interface ImportJobStore {
  jobs: Map<string, ImportJobInternal>;
  reservations: Map<string, ImportJobReservation>;
}

/** 任务完成后保留时长（30 分钟），期间发起人或同租户管理员可查看结果。 */
export const IMPORT_JOB_TTL_MS = 30 * 60 * 1000;
/** 内存中最多保留的任务数，超出后优先清理最早已结束的记录。 */
export const IMPORT_JOB_MAX_RECORDS = 200;
/** 单租户同时允许排队/运行中的异步导入任务上限（防并发大文件导入耗尽连接与内存）。 */
export const IMPORT_JOB_MAX_CONCURRENT_PER_TENANT = 2;
/** 全局同时允许排队/运行中的异步导入任务上限。 */
export const IMPORT_JOB_MAX_CONCURRENT_GLOBAL = 6;
/** 前端轮询间隔。 */
export const IMPORT_JOB_POLL_INTERVAL_MS = 1000;
/** 读上传体窗口期预占位令牌的安全超时（5 分钟）。 */
const IMPORT_RESERVATION_TTL_MS = 5 * 60 * 1000;

const STORE_KEY = Symbol.for('jh-erp.import-jobs');

function getStore(): ImportJobStore {
  const holder = globalThis as typeof globalThis & { [STORE_KEY]?: ImportJobStore };
  if (!holder[STORE_KEY]) holder[STORE_KEY] = { jobs: new Map(), reservations: new Map() };
  if (!holder[STORE_KEY].reservations) holder[STORE_KEY].reservations = new Map();
  return holder[STORE_KEY];
}

function toSnapshot(job: ImportJobInternal): ImportJobSnapshot {
  return {
    jobId: job.jobId,
    kind: job.kind,
    fileName: job.fileName,
    status: job.status,
    phase: job.phase,
    currentBatch: job.currentBatch,
    totalBatches: job.totalBatches,
    processed: job.processed,
    total: job.total,
    httpStatus: job.httpStatus,
    result: job.result,
    error: job.error,
    rowErrors: job.rowErrors,
    createdAt: job.createdAt,
    updatedAt: job.updatedAt,
    completedAt: job.completedAt,
  };
}

function isFinished(job: ImportJobInternal): boolean {
  return job.status === 'completed' || job.status === 'failed';
}

/** 清理过期任务；必要时再按结束时间从旧到新裁剪，防止内存无限增长。 */
function pruneJobs(store: ImportJobStore, nowMs: number): void {
  for (const [token, res] of store.reservations) {
    if (nowMs >= res.expiresAtMs) store.reservations.delete(token);
  }
  for (const [jobId, job] of store.jobs) {
    if (job.finishedAtMs !== null && nowMs - job.finishedAtMs >= IMPORT_JOB_TTL_MS) {
      store.jobs.delete(jobId);
    }
  }
  if (store.jobs.size <= IMPORT_JOB_MAX_RECORDS) return;
  const finished = Array.from(store.jobs.values())
    .filter((job) => job.finishedAtMs !== null)
    .sort((a, b) => (a.finishedAtMs ?? 0) - (b.finishedAtMs ?? 0));
  let overflow = store.jobs.size - IMPORT_JOB_MAX_RECORDS;
  for (const job of finished) {
    if (overflow <= 0) break;
    store.jobs.delete(job.jobId);
    overflow -= 1;
  }
}

function sanitizeCount(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback;
  if (!Number.isFinite(value)) return fallback;
  return Math.max(0, Math.floor(value));
}

function normalizePatch(job: ImportJobInternal, patch: ImportJobProgressPatch): void {
  if (patch.phase) job.phase = patch.phase;
  if (patch.totalBatches !== undefined) job.totalBatches = sanitizeCount(patch.totalBatches, job.totalBatches);
  if (patch.total !== undefined) job.total = sanitizeCount(patch.total, job.total);
  if (patch.currentBatch !== undefined) {
    const next = sanitizeCount(patch.currentBatch, job.currentBatch);
    job.currentBatch = job.totalBatches > 0 ? Math.min(next, job.totalBatches) : next;
  }
  if (patch.processed !== undefined) {
    const next = sanitizeCount(patch.processed, job.processed);
    job.processed = job.total > 0 ? Math.min(next, job.total) : next;
  }
}

/** 检查当前租户与全局运行中/排队中的导入任务数是否超限。 */
export function checkImportJobConcurrency(
  tenantSchema: string,
  nowMs = Date.now(),
): { allowed: true } | { allowed: false; scope: 'tenant' | 'global'; error: string } {
  const store = getStore();
  pruneJobs(store, nowMs);
  let tenantActive = 0;
  let globalActive = 0;
  for (const job of store.jobs.values()) {
    if (isFinished(job)) continue;
    globalActive += 1;
    if (job.tenantSchema === tenantSchema) tenantActive += 1;
  }
  for (const res of store.reservations.values()) {
    globalActive += 1;
    if (res.tenantSchema === tenantSchema) tenantActive += 1;
  }
  if (tenantActive >= IMPORT_JOB_MAX_CONCURRENT_PER_TENANT) {
    return {
      allowed: false,
      scope: 'tenant',
      error: `当前账套已有 ${tenantActive} 个导入任务正在进行，请等待完成后再提交`,
    };
  }
  if (globalActive >= IMPORT_JOB_MAX_CONCURRENT_GLOBAL) {
    return {
      allowed: false,
      scope: 'global',
      error: '系统当前并发导入任务繁忙，请稍后再试',
    };
  }
  return { allowed: true };
}

/**
 * 同步预占导入并发槽位：同步与异步（?async=1）导入都在读取上传体之前调用，
 * 防止并发大文件在读取/解析写库期间绕过并发检查（TOCTOU）。
 * 第三轮审查 A-01：同步模式同样占用槽位（覆盖读体、预检、ExcelJS 解析与写库），finally 释放。
 * pin()：读完请求体进入解析/写库阶段后取消 5 分钟占位超时（慢速上传的占位保护只作用于读体窗口），
 * 避免长同步导入进行到一半时占位被 pruneJobs 清掉；仍由 release() 显式释放。
 */
export interface ImportReservationHandle {
  release: () => void;
  pin: () => void;
}

export function acquireImportReservation(
  tenantSchema: string,
  nowMs = Date.now(),
): ({ allowed: true } & ImportReservationHandle) | { allowed: false; scope: 'tenant' | 'global'; error: string } {
  const check = checkImportJobConcurrency(tenantSchema, nowMs);
  if (!check.allowed) return check;
  const store = getStore();
  const token = randomUUID();
  const reservation: ImportJobReservation = { tenantSchema, expiresAtMs: nowMs + IMPORT_RESERVATION_TTL_MS };
  store.reservations.set(token, reservation);
  let released = false;
  return {
    allowed: true,
    release: () => {
      if (released) return;
      released = true;
      store.reservations.delete(token);
    },
    pin: () => {
      if (!released) reservation.expiresAtMs = Number.POSITIVE_INFINITY;
    },
  };
}

const IMPORT_JOB_FILENAME_MAX_LENGTH = 120;

function sanitizeImportJobFileName(fileName: string): string {
  const cleaned = String(fileName || '').replace(/[\u0000-\u001F\u007F]/g, '').trim();
  return Array.from(cleaned).slice(0, IMPORT_JOB_FILENAME_MAX_LENGTH).join('');
}

export function createImportJob(
  input: { kind: ImportJobKind; tenantSchema: string; userId: string; fileName: string },
  nowMs = Date.now(),
): ImportJobSnapshot {
  const store = getStore();
  pruneJobs(store, nowMs);
  const jobId = randomUUID();
  const timestamp = new Date(nowMs).toISOString();
  const job: ImportJobInternal = {
    jobId,
    kind: input.kind,
    tenantSchema: input.tenantSchema,
    userId: input.userId,
    fileName: sanitizeImportJobFileName(input.fileName),
    status: 'queued',
    phase: 'queued',
    currentBatch: 0,
    totalBatches: 0,
    processed: 0,
    total: 0,
    httpStatus: null,
    result: null,
    error: null,
    rowErrors: null,
    createdAt: timestamp,
    updatedAt: timestamp,
    completedAt: null,
    finishedAtMs: null,
  };
  store.jobs.set(jobId, job);
  return toSnapshot(job);
}

export function getImportJob(jobId: string, nowMs = Date.now()): ImportJobSnapshot | null {
  if (!jobId || typeof jobId !== 'string') return null;
  const store = getStore();
  pruneJobs(store, nowMs);
  const job = store.jobs.get(jobId);
  return job ? toSnapshot(job) : null;
}


/** 任务发起人或同租户管理员（ADMIN）可查看；跨租户/越权一律拒绝。 */
export function canAccessImportJob(
  job: Pick<ImportJobInternal, 'tenantSchema' | 'userId'>,
  user: ImportJobAccessUser,
): boolean {
  if (!user || user.isSuperAdmin || typeof user.tenantSchema !== 'string' || typeof user.userId !== 'string') return false;
  if (job.tenantSchema !== user.tenantSchema) return false;
  if (job.userId === user.userId) return true;
  return user.role === 'ADMIN';
}

/** 带权限校验的查询：任务不存在、已过期、跨租户或越权时一律返回 null（路由层转成 404）。 */
export function getAccessibleImportJob(
  jobId: string,
  user: ImportJobAccessUser,
  nowMs = Date.now(),
): ImportJobSnapshot | null {
  if (!jobId || typeof jobId !== 'string') return null;
  const store = getStore();
  pruneJobs(store, nowMs);
  const job = store.jobs.get(jobId);
  if (!job) return null;
  if (!canAccessImportJob(job, user)) return null;
  return toSnapshot(job);
}

export function updateImportJobProgress(
  jobId: string,
  patch: ImportJobProgressPatch,
  nowMs = Date.now(),
): ImportJobSnapshot | null {
  const store = getStore();
  pruneJobs(store, nowMs);
  const job = store.jobs.get(jobId);
  if (!job) return null;
  if (isFinished(job)) return toSnapshot(job);
  if (job.status === 'queued') {
    job.status = 'running';
    if (!patch.phase) job.phase = 'parsing';
  }
  normalizePatch(job, patch);
  job.updatedAt = new Date(nowMs).toISOString();
  return toSnapshot(job);
}

/** 结束任务：2xx 视为完成（含 207 部分成功），其余状态码视为失败并保留错误详情。 */
export function finishImportJob(
  jobId: string,
  outcome: { httpStatus: number; body: unknown },
  nowMs = Date.now(),
): ImportJobSnapshot | null {
  const store = getStore();
  pruneJobs(store, nowMs);
  const job = store.jobs.get(jobId);
  if (!job) return null;
  if (isFinished(job)) return toSnapshot(job);
  const status = outcome.httpStatus >= 200 && outcome.httpStatus < 300 ? 'completed' : 'failed';
  const body = outcome.body && typeof outcome.body === 'object' ? outcome.body as Record<string, unknown> : {};
  const timestamp = new Date(nowMs).toISOString();
  job.status = status;
  job.phase = status === 'completed' ? 'completed' : 'failed';
  job.httpStatus = outcome.httpStatus;
  job.result = outcome.body ?? null;
  job.error = typeof body.error === 'string' ? body.error : null;
  job.rowErrors = Array.isArray(body.rowErrors) ? body.rowErrors.filter((item): item is string => typeof item === 'string') : null;
  job.updatedAt = timestamp;
  job.completedAt = timestamp;
  job.finishedAtMs = nowMs;
  pruneJobs(store, nowMs);
  return toSnapshot(job);
}

/**
 * 在后台执行任务：自动把状态从 queued 置为 running（phase=parsing），
 * 成功后调用 finishImportJob；runner 抛出的未预期异常记为 500 失败，不向外冒泡。
 */
export async function runImportJob(
  jobId: string,
  runner: () => Promise<{ httpStatus: number; body: unknown }>,
): Promise<ImportJobSnapshot | null> {
  const store = getStore();
  const job = store.jobs.get(jobId);
  if (!job || isFinished(job)) return job ? toSnapshot(job) : null;
  updateImportJobProgress(jobId, { phase: 'parsing' });
  try {
    const outcome = await runner();
    return finishImportJob(jobId, outcome);
  } catch (err) {
    console.error('Import job failed unexpectedly:', err);
    return finishImportJob(jobId, {
      httpStatus: 500,
      body: { error: '后台导入任务执行异常，请重试或联系管理员' },
    });
  }
}

/** 给测试用：清空内存任务表。 */
export function resetImportJobsForTests(): void {
  const state = getStore();
  state.jobs.clear();
  state.reservations.clear();
}
