/**
 * 嘉恒进销存移动端 API 客户端。
 *
 * 只请求相对地址 `/api/...`：在 iOS / Android App 内由原生桥（mobile/www/erp-mobile-bridge.js）
 * 改写到用户保存的服务器地址，并附带 Bearer 会话令牌与 X-JH-Client 标识；本文件不接触令牌，
 * 因此同一套代码也能在浏览器 / 未来的 Android 壳中原样运行。
 *
 * 注意：服务器 CORS 预检只允许 authorization / content-type / x-jh-client / x-jh-elevated-token /
 * x-jh-system-init-token 这几个请求头，这里除 Content-Type 外不得添加其他自定义请求头。
 */

export type QueryValue = string | number | boolean | null | undefined;

export class ApiError extends Error {
  readonly status: number;
  readonly data: unknown;
  constructor(status: number, message: string, data?: unknown) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

/** 拼接查询串：跳过 undefined / null / 空字符串 / false，保持参数顺序稳定。 */
export function buildQuery(params: Record<string, QueryValue> = {}): string {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value === undefined || value === null || value === '' || value === false) continue;
    search.set(key, value === true ? '1' : String(value));
  }
  const text = search.toString();
  return text ? `?${text}` : '';
}

export function apiPath(path: string, params?: Record<string, QueryValue>): string {
  if (!/^\/api(?:\/|$)/.test(path)) throw new Error(`只允许请求服务器 /api 接口：${path}`);
  return `${path}${buildQuery(params)}`;
}

/** 从服务器 JSON 错误体中取出可读的中文原因。 */
export function errorMessageFrom(status: number, data: unknown): string {
  if (data && typeof data === 'object') {
    const record = data as Record<string, unknown>;
    if (typeof record.error === 'string' && record.error.trim()) return record.error;
    if (typeof record.message === 'string' && record.message.trim()) return record.message;
  }
  if (status === 401) return '登录已失效，请重新登录';
  if (status === 403) return '权限不足';
  if (status === 404) return '数据不存在或已被删除';
  if (status === 429) return '请求过于频繁，请稍后再试';
  if (status >= 500) return `服务器暂时异常（HTTP ${status}）`;
  return `请求失败（HTTP ${status}）`;
}

export interface ApiClientOptions {
  fetchImpl?: typeof fetch;
  /** 已登录状态下收到 401：会话失效 / 被管理员踢下线 */
  onUnauthorized?: (path: string) => void;
}

export interface RequestOptions {
  method?: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE';
  query?: Record<string, QueryValue>;
  body?: unknown;
  /** multipart 上传（/api/uploads）：不手动设置 Content-Type，由浏览器带 boundary */
  formData?: FormData;
  signal?: AbortSignal;
}

export interface UploadedFile { filename: string; url: string; mime?: string; size?: number }

/** 这些接口的 401 表示「账号密码错误 / 需要二次验证」，不能当成会话失效处理。 */
const AUTH_PATHS = new Set([
  '/api/auth/login',
  '/api/auth/reauth',
  '/api/auth/me',
  '/api/auth/logout',
  '/api/auth/verify-biometric-login',
  '/api/auth/password',
  '/api/auth/2fa',
  '/api/auth/device-recovery',
  '/api/settings/system-init/access',
]);

export function createApiClient(options: ApiClientOptions = {}) {
  const getFetch = () => options.fetchImpl ?? globalThis.fetch.bind(globalThis);

  async function send(path: string, request: RequestOptions = {}): Promise<Response> {
    const url = apiPath(path, request.query);
    const init: RequestInit = { method: request.method || 'GET', cache: 'no-store', signal: request.signal };
    if (request.formData) {
      init.body = request.formData;
    } else if (request.body !== undefined) {
      init.headers = { 'Content-Type': 'application/json' };
      init.body = JSON.stringify(request.body);
    }
    let response: Response;
    try {
      response = await getFetch()(url, init);
    } catch (error) {
      if (error && typeof error === 'object' && (error as { name?: string }).name === 'AbortError') throw error;
      const reason = error instanceof Error ? error.message : String(error);
      throw new ApiError(0, `无法连接服务器：${reason || '网络错误'}`);
    }
    if (response.status === 401 && !AUTH_PATHS.has(path)) options.onUnauthorized?.(path);
    return response;
  }

  async function readJson(response: Response): Promise<unknown> {
    const text = await response.text();
    if (!text) return null;
    try { return JSON.parse(text); } catch { return null; }
  }

  async function request<T = unknown>(path: string, request: RequestOptions = {}): Promise<T> {
    const response = await send(path, request);
    const data = await readJson(response);
    if (!response.ok) throw new ApiError(response.status, errorMessageFrom(response.status, data), data);
    return data as T;
  }

  /** 二进制下载（PDF、Excel 等），失败时解析 JSON 错误体。 */
  async function blob(path: string, request: RequestOptions = {}): Promise<{ blob: Blob; filename: string | null }> {
    const response = await send(path, request);
    if (!response.ok) {
      const data = await readJson(response);
      throw new ApiError(response.status, errorMessageFrom(response.status, data), data);
    }
    return { blob: await response.blob(), filename: filenameFromDisposition(response.headers.get('Content-Disposition')) };
  }

  /** 上传图片等附件到服务器 /api/uploads（与电脑版 AttachmentUploader 相同接口），返回 /api/uploads/... 地址。 */
  async function upload(file: Blob, filename: string): Promise<UploadedFile> {
    const form = new FormData();
    form.append('file', file, filename);
    const data = await request<{ files?: UploadedFile[] }>('/api/uploads', { method: 'POST', formData: form });
    const saved = data?.files?.[0];
    if (!saved?.url) throw new ApiError(500, '服务器未返回上传结果');
    return saved;
  }

  return {
    request,
    blob,
    upload,
    get: <T = unknown>(path: string, query?: Record<string, QueryValue>, signal?: AbortSignal) => request<T>(path, { query, signal }),
    post: <T = unknown>(path: string, body?: unknown) => request<T>(path, { method: 'POST', body: body ?? {} }),
    put: <T = unknown>(path: string, body?: unknown) => request<T>(path, { method: 'PUT', body: body ?? {} }),
    patch: <T = unknown>(path: string, body?: unknown) => request<T>(path, { method: 'PATCH', body: body ?? {} }),
    del: <T = unknown>(path: string, query?: Record<string, QueryValue>) => request<T>(path, { method: 'DELETE', query }),
  };
}

export type ApiClient = ReturnType<typeof createApiClient>;

export function filenameFromDisposition(disposition: string | null): string | null {
  const value = String(disposition || '');
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(value);
  if (star) {
    try { return decodeURIComponent(star[1].trim().replace(/^"|"$/g, '')); } catch { /* fall through */ }
  }
  const plain = /filename\s*=\s*"?([^";]+)"?/i.exec(value);
  if (plain) {
    try { return decodeURIComponent(plain[1].trim()); } catch { return plain[1].trim(); }
  }
  return null;
}

export function isPermissionError(error: unknown): boolean {
  return error instanceof ApiError && error.status === 403;
}

export function describeError(error: unknown, fallback = '操作失败'): string {
  if (error instanceof ApiError) return error.message;
  if (error instanceof Error && error.message) return error.message;
  return fallback;
}
