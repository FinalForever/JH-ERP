import fs from 'node:fs/promises';
import path from 'node:path';
import { getPrismaForSchema, isValidTenantSchema, publicPrisma } from './prisma';
import { parseOwnedUploadUrl, removeUploadIfUnreferenced, uploadRootsForSchema } from './product-image-orphan-cleanup';
import { getPlatformRuntimeSettings, type PlatformRuntimeSettings } from './platform-runtime-settings';
import { cleanupAllTenantExports } from './export-cleanup';
import { isUploadBackupActive } from './upload';

/**
 * v2.1.30：后台孤儿上传文件清理。
 * 覆盖即时清理照顾不到的情况：商品删除、导入覆盖、上传后未保存、单据作废后附件不再引用等。
 * - 只处理超过 UPLOAD_ORPHAN_MIN_AGE_HOURS（默认 72 小时）未修改的文件，避开上传预览窗口（12 小时）。
 * - 确认无引用的文件先移入同目录 .trash/，保留 UPLOAD_ORPHAN_TRASH_DAYS（默认 30 天）后才彻底删除，可人工找回。
 * - UPLOAD_ORPHAN_SWEEP=off 可关闭。
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

export interface SweepResult { scanned: number; trashed: number; referenced: number; skipped: number; purged: number }

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

export async function sweepSchemaUploads(
  schema: string,
  now = Date.now(),
  budget = { left: 500 },
  runtimeSettings?: PlatformRuntimeSettings,
): Promise<SweepResult> {
  if (!isValidTenantSchema(schema)) {
    throw new Error(`Invalid tenant schema: ${schema}`);
  }
  // v2.2.77 F-02：本账套正在备份/恢复时跳过整轮清理，不让孤儿清理与备份附件快照交锉。
  if (isUploadBackupActive(schema)) {
    return { scanned: 0, trashed: 0, referenced: 0, skipped: 0, purged: 0 };
  }
  const uploadSettings = (runtimeSettings ?? await getPlatformRuntimeSettings()).uploadCleanup;
  const minAgeMs = uploadSettings.minAgeHours * HOUR;
  const trashMs = uploadSettings.trashDays * DAY;
  const result: SweepResult = { scanned: 0, trashed: 0, referenced: 0, skipped: 0, purged: 0 };

  // v2.1.91：`.trash/` 到期清理由自己的时间预算，不占孤儿扫描预算（从前每删一个孤儿都先扣一次预算）。
  result.purged += await purgeTrashUploads(schema, now, trashMs);

  /**
   * v2.1.91：先一次只读查询把本账套 7 张表的引用文件名全部拉回来，
   * 在内存里与磁盘文件求差集；只有**没命中**的疑似孤儿才去走 `removeUploadIfUnreferenced`
   * （那里仍有 LOCK TABLE SHARE + 终审，并发安全）。
   * 旧实现每个文件都跑一次 7 张表、带 LOCK TABLE 的事务：一个 10 万文件的账套要开 10 万次锁表，
   * 不仅慢，还会把开单/改单的写入卡在锁等待上。
   */
  const references = await collectReferencedUploadNames(schema).catch(() => null);
  if (!references) {
    // 表结构异常（老账套缺表）时宁可不清：误删仍是比“少清几回”严重得多的后果。
    return result;
  }

  const seen = new Set<string>();
  for (const root of uploadRootsForSchema(schema)) {
    for (const name of await listFiles(root)) {
      if (seen.has(name) || !parseOwnedUploadUrl(`/api/uploads/${name}`)) continue;
      seen.add(name);
      if (references.names.has(name) || references.layoutTexts.some((text) => text.includes(name))) {
        result.referenced += 1;
        continue;
      }
      const stat = await fs.stat(path.join(root, name)).catch(() => null);
      if (!stat || now - stat.mtimeMs < minAgeMs) continue;
      if (budget.left <= 0) return result;
      budget.left -= 1;
      result.scanned += 1;
      try {
        const outcome = await removeUploadIfUnreferenced(schema, name, 'trash');
        if (outcome === 'removed') result.trashed += 1;
        else if (outcome === 'referenced') result.referenced += 1;
        else result.skipped += 1;
      } catch {
        result.skipped += 1;
      }
    }
  }
  return result;
}

/** `.trash/` 中超过保留期的文件直接删除（不占孤儿扫描预算）。 */
export async function purgeTrashUploads(schema: string, now = Date.now(), trashMs = 30 * DAY): Promise<number> {
  if (!isValidTenantSchema(schema)) {
    throw new Error(`Invalid tenant schema: ${schema}`);
  }
  let purged = 0;
  for (const root of uploadRootsForSchema(schema)) {
    for (const name of await listFiles(path.join(root, '.trash'))) {
      const target = path.join(root, '.trash', name);
      const stat = await fs.stat(target).catch(() => null);
      if (stat && now - stat.mtimeMs > trashMs) {
        await fs.unlink(target).catch(() => undefined);
        purged += 1;
      }
    }
  }
  return purged;
}

/**
 * 单次只读查询拉出本账套全部被引用的上传文件名，外加打印模板 `layout_json` 原文
 * （模板里是自由布局 JSON，直接从拼接后的文本里搜文件名最稳）。
 */
export async function collectReferencedUploadNames(schema: string): Promise<{ names: Set<string>; layoutTexts: string[] }> {
  if (!isValidTenantSchema(schema)) {
    throw new Error(`Invalid tenant schema: ${schema}`);
  }
  const db = getPrismaForSchema(schema);
  const s = `"${schema}"`;
  const rows = await db.$queryRawUnsafe<Array<{ value: string | null }>>(`
    SELECT DISTINCT value FROM (
      SELECT unnest(COALESCE("images", ARRAY[]::text[])) AS value FROM ${s}."products"
      UNION ALL SELECT "image" FROM ${s}."product_variants"
      UNION ALL SELECT unnest(COALESCE("attachments", ARRAY[]::text[])) FROM ${s}."sales_orders"
      UNION ALL SELECT unnest(COALESCE("attachments", ARRAY[]::text[])) FROM ${s}."purchase_orders"
      UNION ALL SELECT unnest(COALESCE("attachments", ARRAY[]::text[])) FROM ${s}."fund_flows"
      UNION ALL SELECT "shop_logo_url" FROM ${s}."system_settings"
      UNION ALL SELECT "shop_stamp_url" FROM ${s}."system_settings"
    ) refs WHERE value IS NOT NULL
  `);
  const names = new Set<string>();
  for (const row of rows) {
    const name = parseOwnedUploadUrl(row.value);
    if (name) names.add(name);
  }
  const layoutRows = await db.$queryRawUnsafe<Array<{ text: string }>>(
    `SELECT "layout_json"::text AS text FROM ${s}."print_templates" WHERE "layout_json" IS NOT NULL`,
  );
  return { names, layoutTexts: layoutRows.map((row) => row.text || '') };
}

export async function sweepAllUploadOrphans(): Promise<SweepResult> {
  const runtimeSettings = await getPlatformRuntimeSettings();
  if (!runtimeSettings.uploadCleanup.enabled) return { scanned: 0, trashed: 0, referenced: 0, skipped: 0, purged: 0 };
  const tenants = await publicPrisma.tenant.findMany({
    where: { schemaName: { startsWith: 'jh_t_' } },
    select: { schemaName: true },
  });
  const schemas = ['public', ...[...new Set(tenants.map((t) => t.schemaName))].sort()];
  const total: SweepResult = { scanned: 0, trashed: 0, referenced: 0, skipped: 0, purged: 0 };
  const configuredBudget = Number(process.env.UPLOAD_ORPHAN_MAX_FILES_PER_RUN);
  const budget = { left: Number.isInteger(configuredBudget) && configuredBudget >= 1 ? configuredBudget : 500 };
  // v2.1.91：轮转游标——上个月被预算耗尽的账套排在前面的话，后面的账套永远轮不到。
  const ordered = schemas.length > 1
    ? [...schemas.slice(schemaRotation % schemas.length), ...schemas.slice(0, schemaRotation % schemas.length)]
    : schemas;
  for (const schema of ordered) {
    schemaRotation = (schemas.indexOf(schema) + 1) % schemas.length;
    const r = await sweepSchemaUploads(schema, Date.now(), budget, runtimeSettings);
    for (const key of Object.keys(total) as Array<keyof SweepResult>) total[key] += r[key];
    if (budget.left <= 0) break;
  }
  await cleanupAllTenantExports();
  return total;
}

/** 跨轮次保留的账套轮转位置（每个账套都有机会拿到被前面的账套耗尽的预算）。 */
let schemaRotation = 0;

const SWEEPER_KEY = Symbol.for('jh-erp.upload-orphan-sweeper');

export function startUploadOrphanSweeper(): void {
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[SWEEPER_KEY]) return;
  let running = false;
  let lastSweepAt: number | null = null;
  let nextSweepAt: number | null = null;
  let appliedIntervalMs: number | null = null;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const settings = (await getPlatformRuntimeSettings()).uploadCleanup;
      const now = Date.now();
      if (settings.intervalMs !== appliedIntervalMs) {
        appliedIntervalMs = settings.intervalMs;
        nextSweepAt = lastSweepAt === null ? now + Math.min(10 * 60_000, settings.intervalMs) : lastSweepAt + settings.intervalMs;
      }
      if (settings.enabled && nextSweepAt !== null && now >= nextSweepAt) {
        const r = await sweepAllUploadOrphans();
        lastSweepAt = Date.now();
        nextSweepAt = lastSweepAt + settings.intervalMs;
        if (r.trashed || r.purged) {
          console.info(`[ERP][UPLOAD-SWEEP] 检查 ${r.scanned} 个文件，移入回收站 ${r.trashed} 个，彻底删除过期回收文件 ${r.purged} 个`);
        }
      }
    } catch (err) {
      console.error('[ERP][UPLOAD-SWEEP] 孤儿文件清理失败：', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, Math.min(60_000, 10 * 60_000));
  const timer = setInterval(tick, 60_000);
  first.unref?.();
  timer.unref?.();
  g[SWEEPER_KEY] = timer;
}
