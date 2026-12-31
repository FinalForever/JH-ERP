import { safeErrorMessage } from '@/lib/api-error';
import { enterTenantSchema } from '@/lib/prisma';
import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { requireAuth } from '@/lib/auth';
import { hasAnyPermission } from '@/lib/permissions';
import { ALLOWED_UPLOAD_ENTITIES, MAX_FILE_SIZE, MAX_FILES_PER_ENTITY, UploadQuotaExceededError, assertTenantUploadQuota, getTenantUploadUsageBytes, saveValidatedUploadBatch } from '@/lib/upload';
import { readFormDataWithLimit, RequestBodyTooLargeError, UPLOAD_ROUTE_MAX_BODY_BYTES } from '@/lib/request-body-limit';
import { UPLOAD_WRITE_PERMISSIONS } from '@/lib/upload-access';

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  if (!hasAnyPermission(auth.user, UPLOAD_WRITE_PERMISSIONS)) {
    return noStoreJson({ error: '权限不足' }, { status: 403 });
  }
  enterTenantSchema(auth.user.tenantSchema);

  try {
    const formData = await readFormDataWithLimit(req, UPLOAD_ROUTE_MAX_BODY_BYTES);
    enterTenantSchema(auth.user.tenantSchema);
    const files = formData.getAll('files').filter((f): f is File => f instanceof File);

    if (files.length === 0) {
      const single = formData.get('file');
      if (single instanceof File) files.push(single);
    }

    if (files.length === 0) {
      return noStoreJson({ error: '请选择要上传的文件' }, { status: 400 });
    }
    // v2.2.78（L8）：若客户端声明了 entity/purpose，校验在基础实体白名单内（未声明时保持兼容）
    const entityRaw = formData.get('entity') ?? formData.get('purpose');
    if (typeof entityRaw === 'string' && entityRaw.trim()) {
      const entity = entityRaw.trim();
      if (!(ALLOWED_UPLOAD_ENTITIES as readonly string[]).includes(entity)) {
        return noStoreJson({ error: '不支持的上传用途/实体类型' }, { status: 400 });
      }
    }
    if (files.length > MAX_FILES_PER_ENTITY) {
      return noStoreJson({ error: `单次最多上传 ${MAX_FILES_PER_ENTITY} 个附件` }, { status: 400 });
    }

    // v2.1.54：先检查每个文件声明的大小，再逐个读入内存
    if (files.some((file) => file.size > MAX_FILE_SIZE)) {
      return noStoreJson({ error: '单个附件不能超过 10MB' }, { status: 400 });
    }
    // v2.2.78（L8）：租户附件总容量配额（默认 2048MB，TENANT_UPLOAD_QUOTA_MB 可调），在读文件内容前先按声明大小早拒，超限返回 413
    // v2.2.78（P4）：这里只扫一次目录，把用量传给 saveValidatedUploadBatch，避免整批保存时重复扫描
    const usedBytes = await getTenantUploadUsageBytes(auth.user.tenantSchema);
    await assertTenantUploadQuota(auth.user.tenantSchema, files.reduce((sum, file) => sum + file.size, 0), usedBytes);
    // v2.2.77 F-03：整批顺序保存，后续任一文件失败时由 saveValidatedUploadBatch 回滚本批已落盘文件
    const buffers: Buffer[] = [];
    for (const file of files) {
      const arrayBuf = await file.arrayBuffer();
      buffers.push(Buffer.from(arrayBuf));
    }
    const uploaded = await saveValidatedUploadBatch(buffers, auth.user.tenantSchema, auth.user.userId, { precomputedUsageBytes: usedBytes });

    return noStoreJson({ files: uploaded }, { status: 201 });
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return noStoreJson({ error: `单次上传总大小不能超过 ${MAX_FILES_PER_ENTITY} × 10MB` }, { status: 413 });
    }
    if (err instanceof UploadQuotaExceededError) {
      return noStoreJson({ error: err.message }, { status: 413 });
    }
    const message = safeErrorMessage(err, '附件上传失败');
    return noStoreJson({ error: message }, { status: 400 });
  }
}
