import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { requireAuth } from '@/lib/auth';
import { getAccessibleImportJob } from '@/lib/import-jobs';

/**
 * GET /api/import-jobs/[jobId]
 * v2.2.62：查询异步导入任务进度与最终结果。
 * 严格校验登录态、tenantSchema 与 userId：仅任务发起人或同租户管理员可查，跨租户/越权统一 404。
 */
export async function GET(
  _req: NextRequest,
  context: { params: Promise<{ jobId: string }> },
) {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  const { jobId } = await context.params;
  const job = getAccessibleImportJob(jobId, auth.user);
  if (!job) {
    return noStoreJson({ error: '导入任务不存在或已过期' }, { status: 404 });
  }
  return noStoreJson(job);
}
