import { safeErrorMessage } from '@/lib/api-error';
import { enterTenantSchema } from '@/lib/prisma';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { hasAnyPermission } from '@/lib/permissions';
import { MAX_FILE_SIZE, MAX_FILES_PER_ENTITY, saveValidatedUpload } from '@/lib/upload';
import { readFormDataWithLimit, RequestBodyTooLargeError, UPLOAD_ROUTE_MAX_BODY_BYTES } from '@/lib/request-body-limit';
import { UPLOAD_WRITE_PERMISSIONS } from '@/lib/upload-access';

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return auth.error;
  if (!hasAnyPermission(auth.user, UPLOAD_WRITE_PERMISSIONS)) {
    return NextResponse.json({ error: '权限不足' }, { status: 403 });
  }
  enterTenantSchema(auth.user.tenantSchema || 'public');

  try {
    const formData = await readFormDataWithLimit(req, UPLOAD_ROUTE_MAX_BODY_BYTES);
    enterTenantSchema(auth.user.tenantSchema || 'public');
    const files = formData.getAll('files').filter((f): f is File => f instanceof File);

    if (files.length === 0) {
      const single = formData.get('file');
      if (single instanceof File) files.push(single);
    }

    if (files.length === 0) {
      return NextResponse.json({ error: '请选择要上传的文件' }, { status: 400 });
    }
    if (files.length > MAX_FILES_PER_ENTITY) {
      return NextResponse.json({ error: `单次最多上传 ${MAX_FILES_PER_ENTITY} 个附件` }, { status: 400 });
    }

    // v2.1.54：先检查每个文件声明的大小，再逐个读入内存
    if (files.some((file) => file.size > MAX_FILE_SIZE)) {
      return NextResponse.json({ error: '单个附件不能超过 10MB' }, { status: 400 });
    }
    const uploaded = [];
    for (const file of files) {
      const arrayBuf = await file.arrayBuffer();
      const buffer = Buffer.from(arrayBuf);
      const saved = await saveValidatedUpload(buffer, auth.user.tenantSchema || 'public', auth.user.userId);
      uploaded.push(saved);
    }

    return NextResponse.json({ files: uploaded }, { status: 201 });
  } catch (err) {
    if (err instanceof RequestBodyTooLargeError) {
      return NextResponse.json({ error: `单次上传总大小不能超过 ${MAX_FILES_PER_ENTITY} × 10MB` }, { status: 413 });
    }
    const message = safeErrorMessage(err, '附件上传失败');
    return NextResponse.json({ error: message }, { status: 400 });
  }
}
