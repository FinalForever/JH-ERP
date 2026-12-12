'use strict';
/**
 * v2.1.54：Node HTTP 层的请求体上限（由 scripts/peer-stamp.cjs 调用，先于 Next.js 运行）。
 *
 * Next.js 在执行 src/proxy.ts 之前会把整个请求体（最多 proxyClientMaxBodySize = 210MB）读进内存，
 * 因此在 proxy 里按 Content-Length 拒绝已经来不及。这里在 http.Server 收到请求头时就判定：
 *   - 声明的 Content-Length 超过该路径上限 → 413；
 *   - 有正文（Transfer-Encoding）却不声明 Content-Length → 411；
 * 并立即关闭连接，不读取正文。
 *
 * PDF 在这里固定为 20 MiB 硬上限；较低的超管配置值由 Next Proxy 和 PDF 路由继续执行。
 * 其他路径上限与 src/lib/request-body-limit.ts 保持一致。
 */
const MIB = 1024 * 1024;
const MULTIPART_OVERHEAD_BYTES = 1 * MIB;
const DEFAULT_API_MAX_BODY_BYTES = 8 * MIB;
// The UI-configured limit is enforced in src/proxy.ts and the API route.
// This earlier Node layer is only a fixed hard ceiling so requests up to 20 MiB can reach those checks.
const DEFAULT_PDF_EXPORT_MAX_BODY_BYTES = 20 * MIB;
const ROUTE_BODY_LIMITS = {
  '/api/uploads': 5 * 10 * MIB + MULTIPART_OVERHEAD_BYTES,
  '/api/products/import': 20 * MIB + MULTIPART_OVERHEAD_BYTES,
  '/api/customers/import': 20 * MIB + MULTIPART_OVERHEAD_BYTES,
  '/api/sales/import': 20 * MIB + MULTIPART_OVERHEAD_BYTES,
  '/api/settings/backup/import': 100 * MIB + MULTIPART_OVERHEAD_BYTES,
  '/api/superadmin/ip-databases': 200 * MIB + MULTIPART_OVERHEAD_BYTES,
};

function pdfExportMaxBodyBytes(env) {
  return DEFAULT_PDF_EXPORT_MAX_BODY_BYTES;
}

function pathnameOf(url) {
  const raw = String(url || '/');
  const q = raw.indexOf('?');
  let p = q >= 0 ? raw.slice(0, q) : raw;
  try { p = decodeURIComponent(p); } catch { /* keep raw */ }
  if (p.length > 1 && p.endsWith('/')) p = p.replace(/\/+$/, '');
  return p;
}

function requestBodyLimitForPath(pathname, env) {
  if (pathname === '/api/export/pdf') return pdfExportMaxBodyBytes(env);
  return Object.prototype.hasOwnProperty.call(ROUTE_BODY_LIMITS, pathname) ? ROUTE_BODY_LIMITS[pathname] : DEFAULT_API_MAX_BODY_BYTES;
}

/** @returns {{ ok: true } | { ok: false, status: 411 | 413, limitBytes: number }} */
function precheck(method, url, headers, env) {
  const upper = String(method || 'GET').toUpperCase();
  if (upper === 'GET' || upper === 'HEAD' || upper === 'OPTIONS') return { ok: true };
  const limitBytes = requestBodyLimitForPath(pathnameOf(url), env);
  const raw = headers['content-length'];
  if (raw !== undefined && String(raw).trim() !== '') {
    const text = String(raw).trim();
    if (!/^\d+$/.test(text)) return { ok: false, status: 411, limitBytes };
    return Number(text) > limitBytes ? { ok: false, status: 413, limitBytes } : { ok: true };
  }
  if (headers['transfer-encoding'] !== undefined) return { ok: false, status: 411, limitBytes };
  return { ok: true };
}

function reject(req, res, result) {
  const message = result.status === 413
    ? `请求内容超过 ${Math.floor(result.limitBytes / MIB)} MB 上限，已拒绝`
    : '请求缺少 Content-Length，已拒绝';
  const body = JSON.stringify({ error: message });
  try {
    res.writeHead(result.status, {
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': Buffer.byteLength(body),
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      Connection: 'close',
    });
    res.end(body, () => {
      // 不读取（也不等待）剩余正文：响应发出后直接断开。
      setImmediate(() => { try { req.socket.destroy(); } catch { /* already closed */ } });
    });
  } catch {
    try { req.socket.destroy(); } catch { /* already closed */ }
  }
}

module.exports = { precheck, requestBodyLimitForPath, pathnameOf, reject, ROUTE_BODY_LIMITS, DEFAULT_API_MAX_BODY_BYTES };
