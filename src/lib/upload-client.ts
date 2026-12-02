/**
 * v1.51.2：浏览器端统一上传入口。
 * 原先各处直接 res.json()：接口不存在（404 返回 HTML 页面）、文件太大被 frp/反代拦截（413）、登录过期等情况
 * 一律显示成「上传网络异常」，没法判断原因；有的地方（财务附件）失败了干脆不提示。
 */
export type UploadResult = { ok: true; urls: string[] } | { ok: false; error: string };

const MAX_SIZE = 10 * 1024 * 1024;

export async function uploadFilesToServer(files: File[]): Promise<UploadResult> {
  const tooBig = files.find((f) => f.size > MAX_SIZE);
  if (tooBig) return { ok: false, error: `文件「${tooBig.name}」超过 10MB` };
  const formData = new FormData();
  files.forEach((f) => formData.append('files', f));
  let res: Response;
  try {
    res = await fetch('/api/uploads', { method: 'POST', body: formData, credentials: 'same-origin' });
  } catch {
    return { ok: false, error: '网络连接失败，请检查网络后重试' };
  }
  let data: { error?: string; files?: Array<{ url?: string }> } = {};
  const isJson = (res.headers.get('content-type') || '').includes('application/json');
  if (isJson) data = await res.json().catch(() => ({}));
  if (!res.ok) {
    if (data.error) return { ok: false, error: data.error };
    if (res.status === 401) return { ok: false, error: '登录已过期，请重新登录后再上传' };
    if (res.status === 403) return { ok: false, error: '没有上传附件的权限，或请求来源校验未通过' };
    if (res.status === 404) return { ok: false, error: '服务器上找不到上传接口（HTTP 404），请确认部署的版本完整（含 src/app/api/uploads）' };
    if (res.status === 413) return { ok: false, error: '文件太大，被服务器或 frp / 反向代理拒绝（HTTP 413）' };
    return { ok: false, error: `上传失败（HTTP ${res.status}）` };
  }
  const urls = (data.files || []).map((f) => f.url).filter((u): u is string => Boolean(u));
  if (!urls.length) return { ok: false, error: '服务器没有返回文件地址，上传未完成' };
  return { ok: true, urls };
}
