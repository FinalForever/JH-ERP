import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { sanitizeCspCssValue } from '@/lib/csp-style-sheet';
import {
  PDF_HTML_DEFAULT_LIMITS,
  PdfHtmlLimitError,
  prescanPdfHtml,
  replaceImgUploadSources,
  sanitizePdfHtmlDetailed,
} from '@/lib/pdf-html-sanitizer.mjs';

export { PDF_HTML_DEFAULT_LIMITS, PdfHtmlLimitError, prescanPdfHtml, replaceImgUploadSources, sanitizePdfHtmlDetailed };

export type PdfHtmlLimits = {
  maxHtmlChars: number;
  maxElements: number;
  maxDepth: number;
};

export type SanitizedPdfHtml = { html: string; uploadRefs: string[] };

/**
 * Parse untrusted markup using the HTML5 parser, then build a fresh inert tree from
 * an explicit allowlist. This avoids regex-repair bypasses where malformed input
 * can be reassembled by a browser into active elements such as meta refresh.
 * v2.1.25：解析前先做线性预扫描（字符数 / 元素数 / 嵌套深度），序列化为非递归实现。
 * Export styles are supplied separately and revalidated before receiving a nonce.
 */
export function sanitizePdfHtml(html: string, limits: Partial<PdfHtmlLimits> = {}): string {
  return (sanitizePdfHtmlDetailed(String(html || ''), limits) as SanitizedPdfHtml).html;
}

/** 超时或 worker 异常终止；路由按 422 / 500 处理。 */
export class PdfSanitizeTimeoutError extends Error {
  constructor(message = 'PDF HTML sanitization timed out') {
    super(message);
    this.name = 'PdfSanitizeTimeoutError';
  }
}

function sanitizerWorkerPath(): string | null {
  // 生产镜像与 prepare-standalone 均把 worker 及其同目录 ESM 依赖原样复制到 src/lib；
  // 开发 / 单测在源码根目录运行，路径相同。任一缺失时回退到同线程净化（仍受预扫描上限约束）。
  const libDir = path.join(/*turbopackIgnore: true*/ process.cwd(), 'src', 'lib');
  const candidate = path.join(libDir, 'pdf-sanitize-worker.mjs');
  const requiredSiblings = ['pdf-html-sanitizer.mjs', 'upload-reference.mjs'];
  if (!fs.existsSync(candidate)) return null;
  if (!requiredSiblings.every((file) => fs.existsSync(path.join(libDir, file)))) return null;
  return candidate;
}

/**
 * 在独立 worker 线程中净化，主线程只等待结果；超过 timeoutMs 立即 terminate() 并抛 PdfSanitizeTimeoutError。
 * 超出预扫描上限抛 PdfHtmlLimitError（code: too_large / too_many_elements / too_deep）。
 */
export async function sanitizePdfHtmlIsolated(
  html: string,
  options: { timeoutMs?: number; limits?: Partial<PdfHtmlLimits>; workerPath?: string | null; signal?: AbortSignal } = {},
): Promise<SanitizedPdfHtml> {
  const limits = { ...PDF_HTML_DEFAULT_LIMITS, ...(options.limits || {}) };
  const source = String(html || '');
  if (options.signal?.aborted) throw new DOMException('PDF HTML sanitization aborted', 'AbortError');
  // 主线程先做 O(n) 预扫描：明显超限的输入不必启动 worker
  prescanPdfHtml(source, limits);
  const workerPath = options.workerPath === undefined ? sanitizerWorkerPath() : options.workerPath;
  if (!workerPath) {
    const result = sanitizePdfHtmlDetailed(source, limits) as SanitizedPdfHtml;
    if (options.signal?.aborted) throw new DOMException('PDF HTML sanitization aborted', 'AbortError');
    return result;
  }
  const timeoutMs = Math.max(100, Math.min(60_000, options.timeoutMs ?? 5_000));

  return new Promise<SanitizedPdfHtml>((resolve, reject) => {
    let settled = false;
    const worker = new Worker(workerPath, {
      execArgv: [],
      workerData: { html: source, limits },
      resourceLimits: { maxOldGenerationSizeMb: 256, maxYoungGenerationSizeMb: 64, stackSizeMb: 4 },
    });
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (options.signal && abortHandler) options.signal.removeEventListener('abort', abortHandler);
      fn();
      void worker.terminate().catch(() => {});
    };
    const timer = setTimeout(() => finish(() => reject(new PdfSanitizeTimeoutError())), timeoutMs);
    const abortHandler = () => finish(() => reject(new DOMException('PDF HTML sanitization aborted', 'AbortError')));
    options.signal?.addEventListener('abort', abortHandler, { once: true });
    if (options.signal?.aborted) {
      abortHandler();
      return;
    }
    worker.once('message', (message: { ok: boolean; html?: string; uploadRefs?: string[]; code?: string; message?: string }) => {
      finish(() => {
        if (message && message.ok) {
          resolve({ html: String(message.html || ''), uploadRefs: Array.isArray(message.uploadRefs) ? message.uploadRefs : [] });
        } else if (message && (message.code === 'too_large' || message.code === 'too_many_elements' || message.code === 'too_deep')) {
          reject(new PdfHtmlLimitError(message.code, message.message || 'PDF HTML limit exceeded'));
        } else {
          reject(new Error(message?.message || 'PDF HTML sanitizer failed'));
        }
      });
    });
    worker.once('error', (error) => finish(() => reject(error)));
    worker.once('exit', (code) => finish(() => reject(new PdfSanitizeTimeoutError(`PDF HTML sanitizer worker exited (${code})`))));
  });
}

/** Accept only generated `.jh-pdf-N` rules with CSS properties/values from the shared allowlist. */
export function sanitizePdfStyleSheet(cssText: string): string {
  if (cssText.length > 1_000_000) throw new Error('PDF CSS stylesheet is too large');
  const pattern = /\.jh-pdf-(\d{1,6})\s*\{([^{}]*)\}/gi;
  const rules = new Map<string, string>();
  let offset = 0;
  let match: RegExpExecArray | null;
  while ((match = pattern.exec(cssText)) !== null) {
    if (cssText.slice(offset, match.index).trim() !== '') throw new Error('PDF CSS contains an unsupported selector');
    offset = pattern.lastIndex;
    const className = `jh-pdf-${Number(match[1])}`;
    const declarations = new Map<string, string>();
    for (const source of match[2].split(';')) {
      if (!source.trim()) continue;
      const separator = source.indexOf(':');
      if (separator < 1) throw new Error('PDF CSS declaration is malformed');
      const property = source.slice(0, separator).trim().toLowerCase();
      const rawValue = source.slice(separator + 1).trim();
      if (!rawValue.endsWith('!important')) throw new Error('PDF CSS declaration must be explicit');
      const value = sanitizeCspCssValue(property, rawValue.slice(0, -10));
      if (value === null) throw new Error(`PDF CSS property is not allowed: ${property}`);
      declarations.set(property, value);
    }
    if (declarations.size === 0) continue;
    const canonical = Array.from(declarations.entries()).sort(([a], [b]) => a.localeCompare(b));
    const rule = `.${className}{${canonical.map(([property, value]) => `${property}:${value}!important`).join(';')}}`;
    const previous = rules.get(className);
    if (previous && previous !== rule) throw new Error('PDF CSS class is duplicated with conflicting declarations');
    rules.set(className, rule);
  }
  if (cssText.slice(offset).trim() !== '') throw new Error('PDF CSS contains an unsupported selector');
  return Array.from(rules.values()).join('\n');
}

export function buildPdfCsp(nonce: string): string {
  if (!/^[A-Za-z0-9+/]{16,128}={0,2}$/.test(nonce)) throw new Error('Invalid PDF CSP nonce');
  return [
    "default-src 'none'",
    "script-src 'none'",
    'img-src data:',
    'font-src data:',
    `style-src 'nonce-${nonce}'`,
    "style-src-attr 'none'",
    "frame-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'none'",
  ].join('; ');
}
