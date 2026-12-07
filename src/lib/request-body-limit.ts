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
export async function readBodyTextWithLimit(
  request: { headers: Headers; body: ReadableStream<Uint8Array> | null },
  limitBytes: number,
): Promise<string> {
  if (declaredLengthExceeds(request.headers, limitBytes)) throw new RequestBodyTooLargeError(limitBytes);
  if (!request.body) return '';
  const reader = request.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;
      total += value.byteLength;
      if (total > limitBytes) {
        await reader.cancel().catch(() => {});
        throw new RequestBodyTooLargeError(limitBytes);
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch { // already released or cancelled
    }
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk.buffer, chunk.byteOffset, chunk.byteLength)), total).toString('utf8');
}
