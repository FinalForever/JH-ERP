import crypto from 'crypto';
import fs from 'fs/promises';
import os from 'os';
import path from 'path';

export const MAX_FILE_SIZE = 10 * 1024 * 1024; // 10MB
export const MAX_FILES_PER_ENTITY = 5;
/** v2.2.78（L8）：单账套附件总容量配额（MB，可通过 TENANT_UPLOAD_QUOTA_MB 调整，默认 2048MB）。 */
export const DEFAULT_TENANT_UPLOAD_QUOTA_MB = 2048;

/** v2.2.78（L8）：上传接口可选声明的基础实体/用途白名单（未传时保持兼容）。 */
export const ALLOWED_UPLOAD_ENTITIES = [
  'product', 'variant', 'print-template', 'setting', 'sales-order', 'purchase-order', 'fund-flow', 'other',
] as const;

export class UploadQuotaExceededError extends Error {}

export function getTenantUploadQuotaBytes(): number {
  const raw = process.env.TENANT_UPLOAD_QUOTA_MB;
  const parsed = raw != null && raw.trim() !== '' ? Number(raw) : NaN;
  const quotaMb = Number.isFinite(parsed) && parsed > 0 ? parsed : DEFAULT_TENANT_UPLOAD_QUOTA_MB;
  return Math.floor(quotaMb * 1024 * 1024);
}

async function directoryFileBytes(dir: string): Promise<number> {
  let total = 0;
  let entries;
  try {
    entries = await fs.readdir(dir, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const entry of entries) {
    if (entry.name === '.upload-auth') continue;
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      total += await directoryFileBytes(full);
      continue;
    }
    if (!entry.isFile()) continue;
    try {
      total += (await fs.stat(full)).size;
    } catch {
      // 并发删除/不可读文件不计入
    }
  }
  return total;
}

/** 统计某账套（schema）当前已占用的附件字节数（不含 .upload-auth 元数据）。 */
export async function getTenantUploadUsageBytes(schema: string): Promise<number> {
  const tenant = safeSchema(schema);
  const primary = await directoryFileBytes(path.join(getUploadDir(), tenant));
  const fallback = await directoryFileBytes(path.join(getFallbackUploadDir(), tenant));
  return primary + fallback;
}

/** v2.2.78（L8）：上传前校验账套附件总容量配额，超限抛 UploadQuotaExceededError。
 * v2.2.78（P4）：可选传入已扫描的预检查用量 precomputedUsageBytes，避免同一请求重复全目录扫描。 */
export async function assertTenantUploadQuota(schema: string, additionalBytes: number, precomputedUsageBytes?: number): Promise<void> {
  if (!Number.isFinite(additionalBytes) || additionalBytes <= 0) return;
  const quotaBytes = getTenantUploadQuotaBytes();
  const usedBytes = precomputedUsageBytes !== undefined && Number.isFinite(precomputedUsageBytes) && precomputedUsageBytes >= 0
    ? precomputedUsageBytes
    : await getTenantUploadUsageBytes(schema);
  if (usedBytes + additionalBytes > quotaBytes) {
    const quotaMb = Math.max(1, Math.round(quotaBytes / (1024 * 1024)));
    const usedMb = (usedBytes / (1024 * 1024)).toFixed(1);
    const needMb = (additionalBytes / (1024 * 1024)).toFixed(1);
    throw new UploadQuotaExceededError(
      `账套附件总容量已超出配额（限额 ${quotaMb} MB，已用 ${usedMb} MB，本次需 ${needMb} MB）；请清理历史附件，或在 .env 中调大 TENANT_UPLOAD_QUOTA_MB 后重新部署 app`
    );
  }
}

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
export interface SaveValidatedUploadBatchOptions {
  /** 路由在读取文件内容前已调用 getTenantUploadUsageBytes() 得到的用量；传入后本函数不再重复扫目录。 */
  precomputedUsageBytes?: number;
}

export async function saveValidatedUploadBatch(
  buffers: readonly Buffer[],
  schema: string,
  uploadedBy?: string,
  options?: SaveValidatedUploadBatchOptions,
): Promise<SavedUpload[]> {
  // v2.2.78（L8）：整批落盘前先校验租户附件总容量配额（默认 2048MB，TENANT_UPLOAD_QUOTA_MB 可调）
  // v2.2.78（P4）：路由已预检时传入 precomputedUsageBytes，仅做算术校验，不重复扫目录；
  // 单测/其他调用方不传时保持默认全量配额校验行为。
  await assertTenantUploadQuota(schema, buffers.reduce((sum, buf) => sum + buf.length, 0), options?.precomputedUsageBytes);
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
