import { enterTenantSchema, isValidTenantSchema } from '@/lib/prisma';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getOrCreateImageVariant, parseImageVariantWidth, selectImageVariantFormat } from '@/lib/image-variants';
import { isSafeUploadFilename, readUploadedFile } from '@/lib/upload';
import { canReadUploadedFile } from '@/lib/upload-access';
import { noStoreJson, withNoStore } from '@/lib/api-cache';

const MIME_MAP: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
  '.pdf': 'application/pdf',
};

export const runtime = 'nodejs';
export const dynamic = 'force-dynamic';

export async function GET(
  req: NextRequest,
  context: { params: Promise<{ filename: string }> }
) {
  const auth = await requireAuth();
  // v2.1.94：附件读取的所有错误分支（鉴权、账套无效、非法文件名、无权访问、尺寸不支持）统一 no-store，
  // 旧代码只给成功响应写头，404/403 正文可能被缓存给下一个使用者
  if (auth.error) return withNoStore(auth.error);

  const tenantSchema = auth.user.tenantSchema;
  if (!isValidTenantSchema(tenantSchema)) {
    return noStoreJson({ error: '当前账套无效' }, { status: 403 });
  }
  enterTenantSchema(tenantSchema);

  const { filename } = await context.params;
  if (!isSafeUploadFilename(filename)) {
    return noStoreJson({ error: '非法文件名' }, { status: 400 });
  }
  if (!(await canReadUploadedFile(auth.user, tenantSchema, filename))) {
    return noStoreJson({ error: '文件不存在或无权访问' }, { status: 404 });
  }

  const widthParamPresent = req.nextUrl.searchParams.has('w');
  const requestedWidth = parseImageVariantWidth(req.nextUrl.searchParams.get('w'));
  if (widthParamPresent && requestedWidth === null) {
    return noStoreJson({ error: '不支持的图片尺寸' }, { status: 400 });
  }
  if (requestedWidth !== null && filename.toLowerCase().endsWith('.pdf')) {
    return noStoreJson({ error: 'PDF 附件不支持图片变体' }, { status: 415 });
  }

  try {
    const original = await readUploadedFile(filename, tenantSchema);
    let body = original;
    let contentType = MIME_MAP[filename.slice(filename.lastIndexOf('.')).toLowerCase()] || 'application/octet-stream';

    if (requestedWidth !== null) {
      const format = selectImageVariantFormat(req.headers.get('accept'));
      if (format) {
        try {
          const variant = await getOrCreateImageVariant(original, tenantSchema, filename, requestedWidth, format);
          body = variant.buffer;
          contentType = variant.mime;
        } catch {
          // 原图始终可用；编码/缓存问题不应导致原有图片或打印流程失效。
        }
      }
    }

    // v2.2.75：使用 O(1) 弱 ETag（上传文件名含随机不可变标识），避免全量 SHA-256 开销同时确保 200 下发 ETag、If-None-Match 304 可达
    const etag = `W/"${filename}-${requestedWidth ?? 'orig'}-${contentType}-${body.length.toString(16)}"`;
    const headers = new Headers({
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store, max-age=0',
      Vary: 'Accept',
      ETag: etag,
    });
    if (contentType === 'application/pdf') {
      headers.set('Content-Disposition', `attachment; filename="${filename}"`);
    }
    if (req.headers.get('if-none-match')?.split(',').map((value) => value.trim()).includes(etag)) {
      return new NextResponse(null, { status: 304, headers });
    }
    return new NextResponse(new Uint8Array(body), { status: 200, headers });
  } catch {
    return noStoreJson({ error: '文件不存在' }, { status: 404 });
  }
}
