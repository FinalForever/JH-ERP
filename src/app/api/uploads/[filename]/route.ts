import { createHash } from 'node:crypto';
import { enterTenantSchema, isValidTenantSchema } from '@/lib/prisma';
import { NextRequest, NextResponse } from 'next/server';
import { requireAuth } from '@/lib/auth';
import { getOrCreateImageVariant, parseImageVariantWidth, selectImageVariantFormat } from '@/lib/image-variants';
import { isSafeUploadFilename, readUploadedFile } from '@/lib/upload';
import { canReadUploadedFile } from '@/lib/upload-access';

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
  if (auth.error) return auth.error;

  const tenantSchema = auth.user.tenantSchema || 'public';
  if (!isValidTenantSchema(tenantSchema)) {
    return NextResponse.json({ error: '当前账套无效' }, { status: 403 });
  }
  enterTenantSchema(tenantSchema);

  const { filename } = await context.params;
  if (!isSafeUploadFilename(filename)) {
    return NextResponse.json({ error: '非法文件名' }, { status: 400 });
  }
  if (!(await canReadUploadedFile(auth.user, tenantSchema, filename))) {
    return NextResponse.json({ error: '文件不存在或无权访问' }, { status: 404 });
  }

  const widthParamPresent = req.nextUrl.searchParams.has('w');
  const requestedWidth = parseImageVariantWidth(req.nextUrl.searchParams.get('w'));
  if (widthParamPresent && requestedWidth === null) {
    return NextResponse.json({ error: '不支持的图片尺寸' }, { status: 400 });
  }
  if (requestedWidth !== null && filename.toLowerCase().endsWith('.pdf')) {
    return NextResponse.json({ error: 'PDF 附件不支持图片变体' }, { status: 415 });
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

    const etag = `"${createHash('sha256').update(body).digest('hex')}"`;
    const headers = new Headers({
      'Content-Type': contentType,
      'Content-Length': String(body.length),
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': 'private, no-store, max-age=0',
      Vary: 'Accept',
      ETag: etag,
    });
    if (req.headers.get('if-none-match')?.split(',').map((value) => value.trim()).includes(etag)) {
      return new NextResponse(null, { status: 304, headers });
    }
    return new NextResponse(new Uint8Array(body), { status: 200, headers });
  } catch {
    return NextResponse.json({ error: '文件不存在' }, { status: 404 });
  }
}
