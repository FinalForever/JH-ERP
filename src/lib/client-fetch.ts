/**
 * 列表页统一的请求/解析辅助（v2.1.81）。
 *
 * 旧代码普遍写成 `const data = await res.json()`：服务端返回 5xx/503 且响应体不是 JSON 时，
 * 这一行会抛出未捕获的 `SyntaxError`，或者把 `data.items` 当成 undefined 而把列表清空；
 * 用户看到的是「空白列表」，完全不知道后台其实报错了。
 *
 * `fetchJson` 把三种失败（网络异常、非 2xx、响应体无法解析）都收成一个结果对象，
 * 调用方只需要 `if (!result.ok) { appAlert(result.error); return; }`，
 * 就能在**保留当前已有列表数据**的前提下给出明确错误提示。
 */
export type FetchJsonResult<T> =
  | { ok: true; status: number; data: T }
  | { ok: false; status: number; error: string };

function errorMessageFromPayload(payload: unknown): string {
  if (payload && typeof payload === 'object') {
    const record = payload as Record<string, unknown>;
    for (const key of ['error', 'message']) {
      const value = record[key];
      if (typeof value === 'string' && value.trim()) return value.trim();
    }
  }
  return '';
}

export function httpErrorMessage(status: number): string {
  if (status === 401) return '登录状态已失效，请重新登录';
  if (status === 403) return '没有权限访问该数据';
  if (status === 429) return '操作过于频繁，请稍后再试';
  if (status >= 500) return `服务暂时不可用（HTTP ${status}），请稍后重试`;
  return `请求失败（HTTP ${status}）`;
}

/**
 * 请求一个返回 JSON 的接口。
 * - 非 2xx：返回 `{ ok: false, error }`，优先使用服务端的 `error` 字段，否则给出按状态码的可读提示
 * - 响应体不是 JSON / 是 HTML 错误页：同样返回 `ok: false`，绝不把解析异常抛给调用方
 * - 网络中断或超时：返回 `ok: false`，`status` 为 0
 */
export async function fetchJson<T = unknown>(
  input: RequestInfo | URL,
  init?: RequestInit,
  fallbackError = '加载失败',
): Promise<FetchJsonResult<T>> {
  let res: Response;
  try {
    res = await fetch(input, init);
  } catch (error) {
    return { ok: false, status: 0, error: `${fallbackError}：${error instanceof Error ? error.message : '网络异常'}` };
  }

  const payload = await res.json().catch(() => null);
  if (!res.ok) {
    return { ok: false, status: res.status, error: errorMessageFromPayload(payload) || `${fallbackError}，${httpErrorMessage(res.status)}` };
  }
  if (payload === null || typeof payload !== 'object') {
    return { ok: false, status: res.status, error: `${fallbackError}：服务端返回内容无法解析，请稍后重试` };
  }
  return { ok: true, status: res.status, data: payload as T };
}
