import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
export const MAX_FILES_PER_ENTITY = 5;

export function getUploadDir(): string {
  return process.env.UPLOAD_DIR || path.join(/*turbopackIgnore: true*/ process.cwd(), 'uploads');
}

export function getFallbackUploadDir(): string {
  return path.join(os.tmpdir(), 'jh-erp-uploads');
}

function safeSchema(schema: string): string {
  if (typeof schema !== 'string' || !/^(public|jh_t_[a-z0-9_]{3,40})$/.test(schema)) {
    throw new Error('JH-ERP: 拒绝使用缺失或非法的上传账套 schema');
  }
  return schema;
}
const UPLOAD_PREVIEW_TTL_MS = 12 * 60 * 60 * 1000;

export async function isRecentUploadOwner(filename: string, schema: string, userId: string): Promise<boolean> {
  if (!isSafeUploadFilename(filename)) return false;
  const tenant = safeSchema(schema);
  const metadataPaths = [
    path.join(getUploadDir(), tenant, '.upload-auth', `${filename}.json`),
    path.join(getFallbackUploadDir(), tenant, '.upload-auth', `${filename}.json`),
  ];
  for (const metadataPath of metadataPaths) {
    try {
      const metadata = JSON.parse(await fs.readFile(metadataPath, 'utf8')) as { userId?: unknown; uploadedAt?: unknown };
      const uploadedAt = typeof metadata.uploadedAt === 'number' ? metadata.uploadedAt : 0;
      const age = Date.now() - uploadedAt;
      if (metadata.userId === userId && age >= 0 && age <= UPLOAD_PREVIEW_TTL_MS) return true;
    } catch {
      // Missing or malformed metadata is a deny, not a broader fallback.
    }
  }
  return false;
}

export async function readUploadedFile(filename: string, schema: string): Promise<Buffer> {
  if (!isSafeUploadFilename(filename)) {
    throw new Error('非法文件名');
  }
  const tenant = safeSchema(schema);
  const candidates = [path.join(getUploadDir(), tenant, filename), path.join(getFallbackUploadDir(), tenant, filename), ...(tenant === 'public' ? [path.join(getUploadDir(), filename), path.join(getFallbackUploadDir(), filename)] : [])];
  for (const p of candidates) {
    try {
      return await fs.readFile(p);
    } catch {
      // try next
    }
  }
  throw new Error('文件不存在');
}

export interface DetectedFileType {
  ext: 'jpg' | 'png' | 'webp' | 'pdf';
  mime: string;
}

/**
 * 严格校验文件真实 Magic Bytes，不信任客户端 Content-Type 与扩展名
 */
export function detectMagicBytes(buffer: Buffer): DetectedFileType | null {
  if (buffer.length < 12) return null;

  // JPEG: FF D8 FF
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return { ext: 'jpg', mime: 'image/jpeg' };
  }

  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return { ext: 'png', mime: 'image/png' };
  }

  // WEBP: RIFF....WEBP
  if (
    buffer[0] === 0x52 &&
    buffer[1] === 0x49 &&
    buffer[2] === 0x46 &&
    buffer[3] === 0x46 &&
    buffer[8] === 0x57 &&
    buffer[9] === 0x45 &&
    buffer[10] === 0x42 &&
    buffer[11] === 0x50
  ) {
    return { ext: 'webp', mime: 'image/webp' };
  }

  // PDF: %PDF- (25 50 44 46 2D)
  if (
    buffer[0] === 0x25 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x44 &&
    buffer[3] === 0x46 &&
    buffer[4] === 0x2d
  ) {
    return { ext: 'pdf', mime: 'application/pdf' };
  }

  return null;
}

export interface SavedUpload {
  filename: string;
  url: string;
  mime: string;
  size: number;
}

/**
 * v2.2.77 F-02：账套备份期间对上传目录的轻量 per-schema 协调守卫。
 *
 * 同一进程（包括 Next.js 不同路由 chunk）里：备份从扫描/哈希附件到把附件写入备份库期间持有守卫；
 * 孤儿清理入口看到守卫生效就跳过该账套（跨进程则由 product-image-orphan-cleanup 的
 * 备份咨询锁 `pg_try_advisory_xact_lock(hashtext('jh-erp:tenant-backup:<schema>'))` 协调）。
 * 状态挂在 globalThis 上，避免构建拆分 chunk 后各持一份 Map 互不可见。
 */
const uploadGuardGlobal = globalThis as unknown as {
  __jhErpUploadBackupGuards?: Map<string, number>;
};

function uploadBackupGuards(): Map<string, number> {
  return (uploadGuardGlobal.__jhErpUploadBackupGuards ??= new Map());
}

export function beginUploadBackupGuard(schema: string): () => void {
  const tenant = safeSchema(schema);
  const guards = uploadBackupGuards();
  guards.set(tenant, (guards.get(tenant) ?? 0) + 1);
  let released = false;
  return () => {
    if (released) return;
    released = true;
    const next = (guards.get(tenant) ?? 1) - 1;
    if (next <= 0) guards.delete(tenant);
    else guards.set(tenant, next);
  };
}

export function isUploadBackupActive(schema: string): boolean {
  return (uploadBackupGuards().get(schema) ?? 0) > 0;
}

/** 删除本批次已落盘的上传文件及其 .upload-auth 元数据（F-03 批次回滚用）。 */
export async function removeSavedUpload(schema: string, filename: string): Promise<void> {
  if (!isSafeUploadFilename(filename)) return;
  const tenant = safeSchema(schema);
  const roots = [path.join(getUploadDir(), tenant), path.join(getFallbackUploadDir(), tenant)];
  if (tenant === 'public') roots.push(getUploadDir(), getFallbackUploadDir());
  for (const root of roots) {
    for (const target of [path.join(root, filename), path.join(root, '.upload-auth', `${filename}.json`)]) {
      try {
        await fs.unlink(target);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') {
          console.error(`[ERP][UPLOAD] 回滚删除上传文件失败：${err instanceof Error ? err.message : err}`);
        }
      }
    }
  }
}

export async function saveValidatedUpload(buffer: Buffer, schema: string, uploadedBy?: string): Promise<SavedUpload> {
  if (buffer.length === 0) {
    throw new Error('上传文件不能为空');
  }
  if (buffer.length > MAX_FILE_SIZE) {
    throw new Error('单文件大小不能超过 10MB');
  }

  const detected = detectMagicBytes(buffer);
  if (!detected) {
    throw new Error('不支持的文件格式：仅允许真实 JPG、PNG、WEBP 或 PDF 文件');
  }

  const filename = `${crypto.randomUUID()}.${detected.ext}`;
  const tenant = safeSchema(schema);
  const primaryDir = path.join(getUploadDir(), tenant);
  let storageDir = primaryDir;
  try {
    await fs.mkdir(primaryDir, { recursive: true });
    await fs.writeFile(path.join(primaryDir, filename), buffer);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException)?.code;
    const allowTmpFallback = process.env.NODE_ENV !== 'production' || process.env.UPLOAD_ALLOW_TMP_FALLBACK === '1';
    if ((code === 'EACCES' || code === 'EPERM' || code === 'EROFS') && !allowTmpFallback) {
      // v1.51.2：生产环境不再静默写到容器临时目录（重建容器即丢失、也不在备份里），直接报出原因
      console.error(`[ERP][UPLOAD] 附件目录 ${primaryDir} 无写入权限（${code}）`);
      throw new Error("服务器附件目录没有写入权限，请管理员在宿主机执行 chown -R 1001:1001 ./uploads 后重试");
    }
    if (code === 'EACCES' || code === 'EPERM' || code === 'EROFS') {
      const fallbackDir = path.join(getFallbackUploadDir(), tenant);
      await fs.mkdir(fallbackDir, { recursive: true });
      await fs.writeFile(path.join(fallbackDir, filename), buffer);
      storageDir = fallbackDir;
    } else {
      throw err;
    }
  }

  if (uploadedBy) {
    const metadataDir = path.join(storageDir, '.upload-auth');
    try {
      await fs.mkdir(metadataDir, { recursive: true });
      await fs.writeFile(
        path.join(metadataDir, `${filename}.json`),
        JSON.stringify({ userId: uploadedBy, uploadedAt: Date.now() }),
        { mode: 0o600 }
      );
    } catch (err) {
      await fs.unlink(path.join(storageDir, filename)).catch(() => {});
      await fs.unlink(path.join(storageDir, '.upload-auth', `${filename}.json`)).catch(() => {});
      throw err;
    }
  }

  return {
    filename,
    url: `/api/uploads/${filename}`,
    mime: detected.mime,
    size: buffer.length,
  };
}

/**
 * v2.2.77 F-03：顺序保存整批上传文件；其中任一个校验或落盘失败时，
 * 先清理本批次此前已写入的文件与 `.upload-auth` 元数据，再把原始错误抛给调用方，
 * 不在磁盘上留下调用方拿不到文件名的孤儿文件。
 */
export async function saveValidatedUploadBatch(
  buffers: readonly Buffer[],
  schema: string,
  uploadedBy?: string,
): Promise<SavedUpload[]> {
  const saved: SavedUpload[] = [];
  try {
    for (const buffer of buffers) {
      saved.push(await saveValidatedUpload(buffer, schema, uploadedBy));
    }
    return saved;
  } catch (err) {
    for (const item of saved) {
      await removeSavedUpload(schema, item.filename);
    }
    throw err;
  }
}

export function isSafeUploadFilename(filename: string): boolean {
  return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(jpg|png|webp|pdf)$/i.test(
    filename
  );
}
