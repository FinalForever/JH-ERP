import fs from 'node:fs/promises';
import path from 'node:path';
import { getFallbackUploadDir, getUploadDir, isSafeUploadFilename } from './upload';
import { getPrismaForSchema, isValidTenantSchema } from './prisma';
import { deleteImageVariantCache } from './image-variants';

export function parseOwnedUploadUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const match = /^\/api\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\.(?:jpg|png|webp|pdf))$/i.exec(value);
  if (!match || !isSafeUploadFilename(match[1])) return null;
  return match[1];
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

export async function cleanupProductImageUploads(previousUrls: unknown[], currentUrls: unknown[], tenantSchema: string): Promise<void> {
  if (!isValidTenantSchema(tenantSchema)) return;
  const prisma = getPrismaForSchema(tenantSchema);

  const removeSource = async (filename: string) => {
    const roots = [
      path.join(getUploadDir(), tenantSchema),
      path.join(getFallbackUploadDir(), tenantSchema),
      ...(tenantSchema === 'public' ? [getUploadDir(), getFallbackUploadDir()] : []),
    ];
    for (const root of roots) {
      const target = path.resolve(root, filename);
      if (path.dirname(target) !== path.resolve(root)) continue;
      await fs.unlink(target).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
      });
    }
  };

  await removeUnreferencedProductUploads(previousUrls, currentUrls, tenantSchema, {
    removeIfUnreferenced: async (url, filename) => {
      await prisma.$transaction(async (tx) => {
        // Public fallback files may be referenced from any tenant. Lock and scan all
        // managed business schemas there; tenant-scoped files need only their own schema.
        const schemas = tenantSchema === 'public'
          ? await tx.$queryRawUnsafe<Array<{ schema_name: string }>>(
              "SELECT nspname AS schema_name FROM pg_namespace WHERE nspname = 'public' OR nspname ~ '^jh_t_[a-z0-9_]{3,40}$' ORDER BY nspname"
            )
          : [{ schema_name: tenantSchema }];

        const tables: Array<{ schema: string; table: string; canWrite: boolean }> = [];
        for (const { schema_name: schema } of schemas) {
          if (schema !== 'public' && !isValidTenantSchema(schema)) continue;
          const rows = await tx.$queryRawUnsafe<Array<{ table_name: string; can_write: boolean }>>(
            `SELECT table_name,
                    has_table_privilege(current_user, format('%I.%I', table_schema, table_name), 'INSERT')
                    OR has_table_privilege(current_user, format('%I.%I', table_schema, table_name), 'UPDATE')
                    OR has_table_privilege(current_user, format('%I.%I', table_schema, table_name), 'DELETE') AS can_write
             FROM information_schema.tables
             WHERE table_schema = $1 AND table_type = 'BASE TABLE'
             ORDER BY table_name`,
            schema
          );
          for (const { table_name: table, can_write: canWrite } of rows) {
            if (/^[a-zA-Z0-9_]+$/.test(table)) tables.push({ schema, table, canWrite });
          }
        }
        tables.sort((a, b) => a.schema.localeCompare(b.schema) || a.table.localeCompare(b.table));

        // Runtime-writable business tables are locked through the final reference scan
        // and file removal, so normal app writes cannot add a shared reference between
        // check/unlink. Read-only technical tables (such as role metadata) remain scanned
        // but are not lockable by this least-privilege role and cannot be changed by app writes.
        for (const { schema, table, canWrite } of tables) {
          if (!canWrite) continue;
          await tx.$executeRawUnsafe(`LOCK TABLE "${schema}"."${table}" IN SHARE MODE`);
        }

        for (const { schema, table } of tables) {
          const found = await tx.$queryRawUnsafe<Array<{ found: boolean }>>(
            `SELECT EXISTS (SELECT 1 FROM "${schema}"."${table}" AS row_data WHERE to_jsonb(row_data)::text LIKE $1) AS found`,
            `%${url}%`
          );
          if (found[0]?.found) return;
        }

        await removeSource(filename);
        await deleteImageVariantCache(tenantSchema, filename);
      }, { maxWait: 15_000, timeout: 30_000 });
    },
  });
}
