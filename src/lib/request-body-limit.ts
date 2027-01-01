/**
 * v2.1.25（N1）：按接口单独限制请求体。全站 proxyClientMaxBodySize 为 210MB（IP 库上传需要），
 * PDF 导出等 JSON 接口必须在读取正文时自行设上限，并在超限时立即中止读取。
 */

export const DEFAULT_PDF_EXPORT_MAX_BODY_BYTES = 5 * 1024 * 1024;

export class RequestBodyTooLargeError extends Error {
  constructor(public readonly limitBytes: number) {
    super(`Request body exceeds ${limitBytes} bytes`);
    this.name = 'RequestBodyTooLargeError';
  }
}

/**
 * 第五轮审查 A-07：请求体读取的硬超时/客户端中断错误。
 * 慢速或停滞的请求体在限定时间内读不完时，读取器会被主动 cancel 并抛出本错误，
 * 由路由映射为 HTTP 408，避免一直占着上传并发槽位/内存。
 */
export class RequestBodyTimeoutError extends Error {
  constructor(
    public readonly timeoutMs: number,
    public readonly reason: 'timeout' | 'aborted' = 'timeout',
  ) {
    super(reason === 'aborted' ? 'Request body read aborted by client' : `Request body read timed out after ${timeoutMs} ms`);
    this.name = 'RequestBodyTimeoutError';
  }
}

export interface BodyReadControlOptions {
  /** 读取整个请求体的硬超时（毫秒）；未传或非正数时不启用超时。 */
  timeoutMs?: number;
  /** 外部取消信号（如 NextRequest.signal）：客户端断开时中止读取并释放读取器锁。 */
  signal?: AbortSignal;
}

/** 解析 PDF_EXPORT_MAX_BODY_BYTES（默认 5MB，允许 1MB–20MB）。 */
export function pdfExportMaxBodyBytes(env: Record<string, string | undefined> = process.env): number {
  const value = Number.parseInt(String(env.PDF_EXPORT_MAX_BODY_BYTES ?? ''), 10);
  if (!Number.isFinite(value)) return DEFAULT_PDF_EXPORT_MAX_BODY_BYTES;
  return Math.max(1024 * 1024, Math.min(20 * 1024 * 1024, value));
}

/** Content-Length 明确超过上限时返回 true（用于在读取正文前快速拒绝）。 */
export function declaredLengthExceeds(headers: Headers, limitBytes: number): boolean {
  const raw = headers.get('content-length');
  if (!raw || !/^\d+$/.test(raw.trim())) return false;
  return Number(raw.trim()) > limitBytes;
}

/**
 * 流式读取正文，累计字节超过上限立即 cancel 并抛 RequestBodyTooLargeError；
 * 不依赖 Content-Length（分块传输同样受限）。
 */
export async function readBodyBytesWithLimit(
  request: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
  options: BodyReadControlOptions = {},
): Promise<Buffer> {
  if (declaredLengthExceeds(request.headers, limitBytes)) throw new RequestBodyTooLargeError(limitBytes);
  if (!request.body) return Buffer.alloc(0);
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  const timeoutMs = typeof options.timeoutMs === 'number' && Number.isFinite(options.timeoutMs) && options.timeoutMs > 0
    ? options.timeoutMs
    : null;
  const signal = options.signal;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let onAbort: (() => void) | undefined;
  let cancelPromise: Promise<void> | null = null;
  let failure: RequestBodyTimeoutError | null = null;
  const cancelReader = (): Promise<void> => {
    if (!cancelPromise) cancelPromise = reader.cancel().catch(() => {});
    return cancelPromise;
  };
  // 超时或客户端中断与当前 read() 竞速：先主动 cancel 释放底层流，再抛专用错误。
  // 不传 timeoutMs 且无 signal 时 control 永不 settle，行为与旧版完全一致。
  let rejectControl: ((reason: Error) => void) | null = null;
  const control = new Promise<never>((_, reject) => {
    rejectControl = reject;
  });
  // 防止控制 Promise 在竞速结束后被拒绝时产生未处理拒绝告警。
  control.catch(() => {});
  try {
    if (signal?.aborted) {
      void cancelReader();
      throw new RequestBodyTimeoutError(timeoutMs ?? 0, 'aborted');
    }
    if (timeoutMs !== null) {
      timer = setTimeout(() => {
        failure = new RequestBodyTimeoutError(timeoutMs, 'timeout');
        rejectControl?.(failure);
        // cancel() 会让挂起的 read() 立刻以 { done: true } 结算；先记 failure 并拒绝竞速，
        // 循环中再以 failure 优先抛出，确保超时绝不会被当成正常 EOF。
        void cancelReader();
      }, timeoutMs);
    }
    if (signal) {
      onAbort = () => {
        failure = new RequestBodyTimeoutError(timeoutMs ?? 0, 'aborted');
        rejectControl?.(failure);
        void cancelReader();
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }
    for (;;) {
      const readPromise = reader.read();
      // 超时/中止抢先时 read() 可能稍后才 settle，挂一个空 catch 防止未处理拒绝。
      readPromise.catch(() => {});
      const { done, value } = await Promise.race([readPromise, control]);
      if (failure) throw failure;
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        await cancelReader();
        throw new RequestBodyTooLargeError(limitBytes);
      }
      chunks.push(value);
    }
  } finally {
    if (timer !== undefined) clearTimeout(timer);
    if (signal && onAbort) signal.removeEventListener('abort', onAbort);
    try { reader.releaseLock(); } catch { // already released or cancelled
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)), total);
}

export async function readBodyTextWithLimit(
  request: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
  options: BodyReadControlOptions = {},
): Promise<string> {
  return (await readBodyBytesWithLimit(request, limitBytes, options)).toString('utf8');
}

/**
 * v2.1.54：先按总字节上限读取 multipart 正文，再交给标准 FormData 解析器。
 * 取代直接 `req.formData()`：后者会在任何业务大小检查之前把整个请求体读进内存。
 */
export async function readFormDataWithLimit(
  request: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
  options: BodyReadControlOptions = {},
): Promise<FormData> {
  const bytes = await readBodyBytesWithLimit(request, limitBytes, options);
  const contentType = request.headers.get('content-type') || '';
  // Buffer 是 Uint8Array 子类，undici Response 可直接使用；仅类型声明需要转换（避免再复制一份正文）。
  return new Response(bytes as unknown as BodyInit, {
    headers: { 'content-type': contentType },
  }).formData();
}

const MIB = 1024 * 1024;
/** multipart 边界、表单字段等额外开销的余量 */
export const MULTIPART_OVERHEAD_BYTES = 1 * MIB;
/** 普通 JSON / 表单接口的请求体上限（远大于任何正常业务请求） */
export const DEFAULT_API_MAX_BODY_BYTES = 8 * MIB;
export const UPLOAD_ROUTE_MAX_BODY_BYTES = 5 * 10 * MIB + MULTIPART_OVERHEAD_BYTES;
export const XLSX_IMPORT_MAX_FILE_BYTES = 20 * MIB;
export const XLSX_IMPORT_ROUTE_MAX_BODY_BYTES = XLSX_IMPORT_MAX_FILE_BYTES + MULTIPART_OVERHEAD_BYTES;
export const BACKUP_IMPORT_ROUTE_MAX_BODY_BYTES = 100 * MIB + MULTIPART_OVERHEAD_BYTES;
/** IP 归属地库上传（.mmdb/.xdb 最大 200MB），与 next.config.ts 的 proxyClientMaxBodySize 210mb 对应 */
export const IP_DB_ROUTE_MAX_BODY_BYTES = 200 * MIB + MULTIPART_OVERHEAD_BYTES;

const ROUTE_BODY_LIMITS: Record<string, number> = {
  '/api/uploads': UPLOAD_ROUTE_MAX_BODY_BYTES,
  '/api/products/import': XLSX_IMPORT_ROUTE_MAX_BODY_BYTES,
  '/api/customers/import': XLSX_IMPORT_ROUTE_MAX_BODY_BYTES,
  '/api/sales/import': XLSX_IMPORT_ROUTE_MAX_BODY_BYTES,
  '/api/settings/backup/import': BACKUP_IMPORT_ROUTE_MAX_BODY_BYTES,
  '/api/superadmin/ip-databases': IP_DB_ROUTE_MAX_BODY_BYTES,
};

/**
 * v2.1.54：每个路径允许的最大请求体。src/proxy.ts 在 Next.js 缓冲请求体之前按 Content-Length 拒绝超限请求，
 * 路由内再用 readBodyBytesWithLimit / readFormDataWithLimit 做流式兜底。
 */
export function requestBodyLimitForPath(pathname: string, env: Record<string, string | undefined> = process.env): number {
  if (pathname === '/api/export/pdf') return pdfExportMaxBodyBytes(env);
  return ROUTE_BODY_LIMITS[pathname] ?? DEFAULT_API_MAX_BODY_BYTES;
}

export type BodyPrecheck = { ok: true } | { ok: false; status: 411 | 413; limitBytes: number };

/**
 * 读取请求体之前的检查：
 * - 声明的 Content-Length 超过该路径上限 → 413；
 * - 有请求体（Transfer-Encoding）却不声明 Content-Length → 411。浏览器、Windows 客户端与 App 发出的
 *   JSON / FormData 请求都会带 Content-Length；只有流式上传才会不带，本系统不使用。
 *   不声明长度时 Next.js 只能先把整个请求体（最多 210MB）缓冲进内存，因此直接拒绝。
 */
export function precheckRequestBody(method: string, pathname: string, headers: Headers, env: Record<string, string | undefined> = process.env): BodyPrecheck {
  const upper = method.toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return { ok: true };
  const limitBytes = requestBodyLimitForPath(pathname, env);
  const rawLength = headers.get('content-length');
  if (rawLength !== null && rawLength.trim() !== '') {
    if (!/^\d+$/.test(rawLength.trim())) return { ok: false, status: 411, limitBytes };
    return Number(rawLength.trim()) > limitBytes ? { ok: false, status: 413, limitBytes } : { ok: true };
  }
  if (headers.has('transfer-encoding')) return { ok: false, status: 411, limitBytes };
  return { ok: true };
}
