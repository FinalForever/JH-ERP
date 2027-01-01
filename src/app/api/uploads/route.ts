import { safeErrorMessage } from '@/lib/api-error';
import { enterTenantSchema } from '@/lib/prisma';
import { NextRequest } from 'next/server';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { requireAuth } from '@/lib/auth';
import { hasAnyPermission } from '@/lib/permissions';
import { ALLOWED_UPLOAD_ENTITIES, MAX_FILE_SIZE, MAX_FILES_PER_ENTITY, UploadQuotaExceededError, UploadQuotaLockError, UploadStorageReadError, acquireTenantUploadQuotaLease, acquireUploadConcurrencySlot, assertTenantUploadQuota, getTenantUploadUsageBytes, getUploadBodyReadTimeoutMs, saveValidatedUploadBatch } from '@/lib/upload';
import { readFormDataWithLimit, RequestBodyTimeoutError, RequestBodyTooLargeError, UPLOAD_ROUTE_MAX_BODY_BYTES } from '@/lib/request-body-limit';
import { UPLOAD_WRITE_PERMISSIONS } from '@/lib/upload-access';

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  if (!hasAnyPermission(auth.user, UPLOAD_WRITE_PERMISSIONS)) {
    return noStoreJson({ error: '权限不足' }, { status: 403 });
  }
  enterTenantSchema(auth.user.tenantSchema);

  // 第四轮审查 A-06：在缓冲请求体（readFormDataWithLimit）之前先占轻量级进程内并发上传槽位（按用户 3 / 账套 6 / 全局 16），
  // 防止并发慢速大体积上传耗尽内存；不提前占用 PostgreSQL 配额租约，避免慢速上传长占 DB 连接。finally 释放。
  const uploadSlot = acquireUploadConcurrencySlot(auth.user.tenantSchema, auth.user.userId);
  if (!uploadSlot.allowed) {
    return noStoreJson({ error: uploadSlot.error }, { status: 429 });
  }

  try {
    // 第五轮审查 A-07：读请求体带硬超时（默认 2 分钟 < 槽位 TTL 5 分钟）并与客户端断开信号联动，
    // 慢速/停滞上传到点主动取消读取并返回 408，finally 释放槽位；读体完成后立即 pin() 取消槽位 TTL，
    // 避免进入配额租约/写盘阶段的活跃上传被提前回收。
    const formData = await readFormDataWithLimit(req, UPLOAD_ROUTE_MAX_BODY_BYTES, {
      timeoutMs: getUploadBodyReadTimeoutMs(),
      signal: req.signal,
    });
    uploadSlot.pin();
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
    // 第三轮审查 A-03：扫描用量、配额校验、写盘整段在租户租约内完成（进程内队列 + PostgreSQL 会话级咨询锁），
    // 两个并发上传不会各自读到旧用量而双双放行；写盘失败/抛错时 finally 释放租约。
    const quotaLease = await acquireTenantUploadQuotaLease(auth.user.tenantSchema);
    try {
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
    } finally {
      await quotaLease.release();
    }
  } catch (err) {
    if (err instanceof RequestBodyTimeoutError) {
      return noStoreJson({ error: '上传请求读取超时或连接已中断，请检查网络后重试' }, { status: 408 });
    }
    if (err instanceof RequestBodyTooLargeError) {
      return noStoreJson({ error: `单次上传总大小不能超过 ${MAX_FILES_PER_ENTITY} × 10MB` }, { status: 413 });
    }
    if (err instanceof UploadQuotaExceededError) {
      return noStoreJson({ error: err.message }, { status: 413 });
    }
    if (err instanceof UploadStorageReadError || err instanceof UploadQuotaLockError) {
      // A-03：附件目录不可读或配额协调锁不可用时 fail-closed，统一 503 拒传
      return noStoreJson({ error: err.message }, { status: 503 });
    }
    const message = safeErrorMessage(err, '附件上传失败');
    return noStoreJson({ error: message }, { status: 400 });
  } finally {
    uploadSlot.release();
  }
}
