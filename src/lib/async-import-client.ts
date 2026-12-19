/**
 * v2.2.62：前端异步导入工具。
 *
 * 三处导入弹窗（销售单、商品、客户）提交时带 `?async=1`：
 * - 服务端校验通过后立刻返回 202 + jobId（不再被反代 20s 超时截断成 504）；
 * - 这里每秒轮询 `GET /api/import-jobs/[jobId]`，通过 onProgress 回传可读的进度文案；
 * - 任务结束后返回原始同步接口等效的 HTTP 状态码与响应体（成功 / 部分成功 / 报错详情），
 *   前端沿用原有的结果展示与列表刷新逻辑。
 */

export type ImportJobStatus = 'queued' | 'running' | 'completed' | 'failed';
export type ImportJobPhase = 'queued' | 'parsing' | 'validating' | 'importing' | 'completed' | 'failed';

export interface ImportJobView {
  jobId: string;
  kind?: string;
  fileName?: string;
  status: ImportJobStatus;
  phase: ImportJobPhase;
  currentBatch: number;
  totalBatches: number;
  processed: number;
  total: number;
  httpStatus: number | null;
  result: Record<string, unknown> | null;
  error: string | null;
  rowErrors: string[] | null;
}

export interface SubmitAsyncImportResult {
  status: number;
  body: Record<string, unknown>;
  job?: ImportJobView;
}

export interface SubmitAsyncImportOptions {
  onProgress?: (message: string, job: ImportJobView | null) => void;
  intervalMs?: number;
  fetchImpl?: typeof fetch;
  sleep?: (ms: number) => Promise<void>;
  maxTransientErrors?: number;
}

export const IMPORT_JOB_CLIENT_POLL_MS = 1000;

export function formatImportJobProgress(job: ImportJobView): string {
  const total = Number.isFinite(job.total) ? Math.max(0, job.total) : 0;
  const processed = Number.isFinite(job.processed) ? Math.max(0, job.processed) : 0;
  const totalBatches = Number.isFinite(job.totalBatches) ? Math.max(0, job.totalBatches) : 0;
  const currentBatch = Number.isFinite(job.currentBatch) ? Math.max(0, job.currentBatch) : 0;
  switch (job.phase) {
    case 'queued':
      return '导入任务已创建，等待后台处理…';
    case 'parsing':
      return '正在解析 Excel 文件…';
    case 'validating':
      return total > 0 ? `正在全表校验（共 ${total} 条）…` : '正在全表校验…';
    case 'importing':
      if (totalBatches > 0) {
        const detail = total > 0 ? `（已处理 ${processed} / ${total} 条）` : '';
        return `正在导入第 ${Math.max(1, currentBatch)} / ${totalBatches} 批…${detail}`;
      }
      return total > 0 ? `正在导入（已处理 ${processed} / ${total} 条）…` : '正在导入…';
    case 'completed':
      return '导入完成，正在整理结果…';
    case 'failed':
      return '导入失败';
    default:
      return '后台导入中…';
  }
}

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

function isJobView(value: unknown): value is ImportJobView {
  if (!value || typeof value !== 'object') return false;
  const job = value as Partial<ImportJobView>;
  return typeof job.jobId === 'string' && typeof job.status === 'string' && typeof job.phase === 'string';
}

export async function submitAsyncImport(
  url: string,
  formData: FormData,
  options: SubmitAsyncImportOptions = {},
): Promise<SubmitAsyncImportResult> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const sleep = options.sleep ?? defaultSleep;
  const intervalMs = options.intervalMs ?? IMPORT_JOB_CLIENT_POLL_MS;
  const maxTransientErrors = options.maxTransientErrors ?? 5;
  const asyncUrl = `${url}${url.includes('?') ? '&' : '?'}async=1`;

  const postResponse = await fetchImpl(asyncUrl, { method: 'POST', body: formData, cache: 'no-store' });
  const postBody = await postResponse.json().catch(() => ({} as Record<string, unknown>));
  if (postResponse.status !== 202 || typeof postBody?.jobId !== 'string') {
    return { status: postResponse.status, body: postBody };
  }

  const jobId = postBody.jobId as string;
  options.onProgress?.('导入任务已创建，正在后台处理…', null);

  let transientErrors = 0;
  for (;;) {
    await sleep(intervalMs);
    let pollResponse: Response;
    try {
      pollResponse = await fetchImpl(`/api/import-jobs/${encodeURIComponent(jobId)}`, { cache: 'no-store' });
    } catch {
      transientErrors += 1;
      if (transientErrors > maxTransientErrors) {
        throw new Error('查询导入进度失败，请检查服务器连接');
      }
      continue;
    }
    if (pollResponse.status >= 500) {
      transientErrors += 1;
      if (transientErrors > maxTransientErrors) {
        return { status: pollResponse.status, body: { error: `查询导入进度失败（HTTP ${pollResponse.status}）` } };
      }
      continue;
    }
    transientErrors = 0;
    const jobBody = await pollResponse.json().catch(() => ({} as Record<string, unknown>));
    if (!pollResponse.ok) {
      if (pollResponse.status === 404) {
        return { status: 404, body: { error: typeof jobBody?.error === 'string' ? jobBody.error : '导入任务不存在或已过期' } };
      }
      return {
        status: pollResponse.status,
        body: { error: typeof jobBody?.error === 'string' ? jobBody.error : `查询导入进度失败（HTTP ${pollResponse.status}）` },
      };
    }
    if (!isJobView(jobBody)) {
      throw new Error('导入进度响应格式异常');
    }
    options.onProgress?.(formatImportJobProgress(jobBody), jobBody);
    if (jobBody.status === 'completed' || jobBody.status === 'failed') {
      const httpStatus = jobBody.httpStatus ?? (jobBody.status === 'completed' ? 200 : 400);
      const result = jobBody.result && typeof jobBody.result === 'object'
        ? jobBody.result
        : (jobBody.error || jobBody.rowErrors
          ? {
              ...(jobBody.error ? { error: jobBody.error } : {}),
              ...(jobBody.rowErrors ? { rowErrors: jobBody.rowErrors } : {}),
            }
          : {});
      return { status: httpStatus, body: result, job: jobBody };
    }
  }
}
