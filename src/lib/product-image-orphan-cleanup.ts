import fs from 'node:fs/promises';
import path from 'node:path';
import { getFallbackUploadDir, getUploadDir, isSafeUploadFilename, isUploadBackupActive } from './upload';
import { getPrismaForSchema, isValidTenantSchema } from './prisma';
import { deleteImageVariantCache } from './image-variants';
import { getUploadReferenceCandidates, normalizeUploadReference } from './upload-reference.mjs';

/**
 * v2.1.30：上传文件引用检查只看真正保存上传地址的列（与 upload-access.ts 的读授权完全一致），
 * 不再对整个账套所有表加 SHARE 锁并做 to_jsonb 全表扫描。
 *
 * 账套 jh_t_* 只能读取自己目录下的文件（readUploadedFile），因此只需检查本账套 Schema；
 * public 账套额外读取上传根目录，但其他账套读不到根目录文件，所以同样只检查 public。
 */
export const UPLOAD_REFERENCE_TABLES = [
  'fund_flows',
  'print_templates',
  'product_variants',
  'products',
  'purchase_orders',
  'sales_orders',
  'system_settings',
] as const;

/**
 * v2.1.90：图片变体引用（`/api/uploads/<uuid>.png?w=320`）也要算引用。
 *
 * 旧写法只比对规范地址 `$1`，图片被「按宽度取过」之后库里存的可能是带 `?w=` 的变体地址，
 * 于是源文件看起来「无引用」被删掉，而变体缓存/页面仍在引用它（裂图）。
 * 现在 `$1` 是该文件的**全部合法地址形式**（`getUploadReferenceCandidates`），
 * 数组列用 `&&`（overlap）、单值列用 `= ANY($1::text[])`。
 */
export function uploadReferenceSql(schema: string): string {
  const s = `"${schema}"`;
  return `SELECT (
       EXISTS (SELECT 1 FROM ${s}."products" WHERE "images" && $1::text[])
    OR EXISTS (SELECT 1 FROM ${s}."product_variants" WHERE "image" = ANY($1::text[]))
    OR EXISTS (SELECT 1 FROM ${s}."sales_orders" WHERE "attachments" && $1::text[])
    OR EXISTS (SELECT 1 FROM ${s}."purchase_orders" WHERE "attachments" && $1::text[])
    OR EXISTS (SELECT 1 FROM ${s}."fund_flows" WHERE "attachments" && $1::text[])
    OR EXISTS (SELECT 1 FROM ${s}."system_settings" WHERE "shop_logo_url" = ANY($1::text[]) OR "shop_stamp_url" = ANY($1::text[]))
    OR EXISTS (SELECT 1 FROM ${s}."print_templates" WHERE strpos("layout_json"::text, $2) > 0)
  ) AS found`;
}

export function parseOwnedUploadUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  // v2.1.90：复用 normalizeUploadReference——带 `?w=<width>` 的合法图片变体地址也算本地上传文件，
  // 仍然只接受本站 uploads 目录下的 UUID 文件名（外部地址、路径穿越、未知参数一律 null）。
  const canonical = normalizeUploadReference(value, 'attachment');
  if (!canonical) return null;
  const filename = canonical.slice(canonical.lastIndexOf('/') + 1);
  return isSafeUploadFilename(filename) ? filename : null;
}

export function collectProductImageUrls(images: unknown, variants: unknown): unknown[] {
  const primaryImages = Array.isArray(images) ? images : [];
  const variantImages = Array.isArray(variants)
    ? variants.flatMap((variant) => {
        if (!variant || typeof variant !== 'object' || Array.isArray(variant)) return [];
        const image = (variant as Record<string, unknown>).image;
        return image === null || image === undefined ? [] : [image];
      })
    : [];
  return [...primaryImages, ...variantImages];
}

export function isUploadUrlReferenced(rows: unknown[], url: string): boolean {
  const visit = (value: unknown): boolean => {
    if (typeof value === 'string') return value.includes(url);
    if (Array.isArray(value)) return value.some(visit);
    if (value && typeof value === 'object') return Object.values(value as Record<string, unknown>).some(visit);
    return false;
  };
  return rows.some(visit);
}

export async function removeUnreferencedProductUploads(
  previousUrls: unknown[], currentUrls: unknown[], tenantSchema: string,
  dependencies: {
    removeIfUnreferenced: (url: string, filename: string) => Promise<void>;
  }
): Promise<void> {
  const current = new Set(currentUrls.map(parseOwnedUploadUrl).filter((name): name is string => Boolean(name)));
  const candidates = new Set(previousUrls.map(parseOwnedUploadUrl).filter((name): name is string => Boolean(name)));
  for (const filename of candidates) {
    if (current.has(filename)) continue;
    await dependencies.removeIfUnreferenced(`/api/uploads/${filename}`, filename);
  }
  void tenantSchema;
}

/** 该账套可读取的上传目录（与 readUploadedFile 的查找顺序一致）。 */
export function uploadRootsForSchema(tenantSchema: string): string[] {
  return [
    path.join(getUploadDir(), tenantSchema),
    path.join(getFallbackUploadDir(), tenantSchema),
    ...(tenantSchema === 'public' ? [getUploadDir(), getFallbackUploadDir()] : []),
  ].map((root) => path.resolve(root));
}

async function unlinkIfPresent(target: string): Promise<void> {
  await fs.unlink(target).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== 'ENOENT') throw error;
  });
}

type FileAction = 'delete' | 'trash';

async function disposeUploadFile(tenantSchema: string, filename: string, action: FileAction): Promise<void> {
  for (const root of uploadRootsForSchema(tenantSchema)) {
    const target = path.resolve(root, filename);
    if (path.dirname(target) !== root) continue;
    if (action === 'trash') {
      // 后台清理只移入 .trash，保留 30 天可人工找回，再由下一轮清理彻底删除。
      const trashDir = path.join(root, '.trash');
      try {
        await fs.access(target);
      } catch {
        continue;
      }
      await fs.mkdir(trashDir, { recursive: true });
      const trashed = path.join(trashDir, filename);
      await fs.rename(target, trashed);
      const now = new Date();
      await fs.utimes(trashed, now, now).catch(() => undefined);
    } else {
      await unlinkIfPresent(target);
    }
    await unlinkIfPresent(path.join(root, '.upload-auth', `${filename}.json`));
  }
  await deleteImageVariantCache(tenantSchema, filename);
}

/**
 * 在一个短事务内：对 7 张引用表加 SHARE 锁（阻止并发写入在检查与删除之间新增引用），
 * 用精确列查询确认无引用后处理文件。lock_timeout 防止在繁忙时长时间阻塞业务写入；
 * 拿不到锁就放弃，本次不清理，交给后台定时清理。
 */
export async function removeUploadIfUnreferenced(
  tenantSchema: string, filename: string, action: FileAction = 'delete'
): Promise<'removed' | 'referenced' | 'skipped'> {
  if (!isValidTenantSchema(tenantSchema) || !isSafeUploadFilename(filename)) return 'skipped';
  // v2.2.77 F-02：本账套正在备份（同一进程）时不移走附件，避免备份快照引用的文件在复制前被清理。
  if (isUploadBackupActive(tenantSchema)) return 'skipped';
  const url = `/api/uploads/${filename}`;
  // v2.1.90：候选引用 = 规范地址 + 所有合法图片变体地址（`?w=`），少一种就会误删仍在被引用的文件
  const referenceCandidates = getUploadReferenceCandidates(url, 'attachment');
  if (referenceCandidates.length === 0) return 'referenced';
  const prisma = getPrismaForSchema(tenantSchema);
  return prisma.$transaction(async (tx) => {
    await tx.$executeRawUnsafe("SET LOCAL lock_timeout = '3s'");
    await tx.$executeRawUnsafe("SET LOCAL statement_timeout = '15s'");
    // v2.2.77 F-02：跨进程协调——tenant-backup 在整段备份/恢复期间持有会话级咨询锁
    // `jh-erp:tenant-backup:<schema>`；这里在同一事务里尝试同名事务级咨询锁，拿不到说明正在备份，
    // 本轮不清理（事务提交/回滚时自动释放，不会长期占锁）。
    const backupLock = await tx.$queryRawUnsafe<Array<{ locked: boolean }>>(
      "SELECT pg_try_advisory_xact_lock(hashtext($1)) AS locked",
      `jh-erp:tenant-backup:${tenantSchema}`,
    );
    if (backupLock[0]?.locked !== true) return 'skipped';
    if (isUploadBackupActive(tenantSchema)) return 'skipped';
    const existing = await tx.$queryRawUnsafe<Array<{ table_name: string }>>(
      `SELECT table_name FROM information_schema.tables
        WHERE table_schema = $1 AND table_type = 'BASE TABLE' AND table_name = ANY($2::text[])`,
      tenantSchema, [...UPLOAD_REFERENCE_TABLES]
    );
    if (existing.length !== UPLOAD_REFERENCE_TABLES.length) return 'skipped';
    const tableList = UPLOAD_REFERENCE_TABLES.map((table) => `"${tenantSchema}"."${table}"`).join(', ');
    await tx.$executeRawUnsafe(`LOCK TABLE ${tableList} IN SHARE MODE`);
    const found = await tx.$queryRawUnsafe<Array<{ found: boolean }>>(uploadReferenceSql(tenantSchema), referenceCandidates, url);
    if (found[0]?.found !== false) return 'referenced';
    await disposeUploadFile(tenantSchema, filename, action);
    return 'removed';
  }, { maxWait: 15_000, timeout: 30_000 });
}

export async function cleanupProductImageUploads(previousUrls: unknown[], currentUrls: unknown[], tenantSchema: string): Promise<void> {
  if (!isValidTenantSchema(tenantSchema)) return;
  await removeUnreferencedProductUploads(previousUrls, currentUrls, tenantSchema, {
    removeIfUnreferenced: async (_url, filename) => {
      await removeUploadIfUnreferenced(tenantSchema, filename, 'delete');
    },
  });
}
