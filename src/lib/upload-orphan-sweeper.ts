import fs from 'node:fs/promises';
import path from 'node:path';
import { publicPrisma } from './prisma';
import { parseOwnedUploadUrl, removeUploadIfUnreferenced, uploadRootsForSchema } from './product-image-orphan-cleanup';

/**
 * v2.1.30：后台孤儿上传文件清理。
 * 覆盖即时清理照顾不到的情况：商品删除、导入覆盖、上传后未保存、单据作废后附件不再引用等。
 * - 只处理超过 UPLOAD_ORPHAN_MIN_AGE_HOURS（默认 72 小时）未修改的文件，避开上传预览窗口（12 小时）。
 * - 确认无引用的文件先移入同目录 .trash/，保留 UPLOAD_ORPHAN_TRASH_DAYS（默认 30 天）后才彻底删除，可人工找回。
 * - UPLOAD_ORPHAN_SWEEP=off 可关闭。
 */
const HOUR = 3_600_000;
const DAY = 24 * HOUR;

function numberEnv(name: string, fallback: number, min: number): number {
  const value = Number(process.env[name]);
  return Number.isFinite(value) && value >= min ? value : fallback;
}

export interface SweepResult { scanned: number; trashed: number; referenced: number; skipped: number; purged: number }

async function listFiles(dir: string): Promise<string[]> {
  try {
    const entries = await fs.readdir(dir, { withFileTypes: true });
    return entries.filter((entry) => entry.isFile()).map((entry) => entry.name);
  } catch {
    return [];
  }
}

export async function sweepSchemaUploads(schema: string, now = Date.now(), budget = { left: 500 }): Promise<SweepResult> {
  const minAgeMs = numberEnv('UPLOAD_ORPHAN_MIN_AGE_HOURS', 72, 24) * HOUR;
  const trashMs = numberEnv('UPLOAD_ORPHAN_TRASH_DAYS', 30, 1) * DAY;
  const result: SweepResult = { scanned: 0, trashed: 0, referenced: 0, skipped: 0, purged: 0 };
  const seen = new Set<string>();
  for (const root of uploadRootsForSchema(schema)) {
    for (const name of await listFiles(path.join(root, '.trash'))) {
      const target = path.join(root, '.trash', name);
      const stat = await fs.stat(target).catch(() => null);
      if (stat && now - stat.mtimeMs > trashMs) {
        await fs.unlink(target).catch(() => undefined);
        result.purged += 1;
      }
    }
    for (const name of await listFiles(root)) {
      if (seen.has(name) || !parseOwnedUploadUrl(`/api/uploads/${name}`)) continue;
      seen.add(name);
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

export async function sweepAllUploadOrphans(): Promise<SweepResult> {
  const tenants = await publicPrisma.tenant.findMany({
    where: { schemaName: { startsWith: 'jh_t_' } },
    select: { schemaName: true },
  });
  const schemas = ['public', ...[...new Set(tenants.map((t) => t.schemaName))].sort()];
  const total: SweepResult = { scanned: 0, trashed: 0, referenced: 0, skipped: 0, purged: 0 };
  const budget = { left: numberEnv('UPLOAD_ORPHAN_MAX_FILES_PER_RUN', 500, 1) };
  for (const schema of schemas) {
    const r = await sweepSchemaUploads(schema, Date.now(), budget);
    for (const key of Object.keys(total) as Array<keyof SweepResult>) total[key] += r[key];
    if (budget.left <= 0) break;
  }
  return total;
}

const SWEEPER_KEY = Symbol.for('jh-erp.upload-orphan-sweeper');

export function startUploadOrphanSweeper(): void {
  if ((process.env.UPLOAD_ORPHAN_SWEEP || '').toLowerCase() === 'off') return;
  const g = globalThis as unknown as Record<symbol, unknown>;
  if (g[SWEEPER_KEY]) return;
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      const r = await sweepAllUploadOrphans();
      if (r.trashed || r.purged) {
        console.info(`[ERP][UPLOAD-SWEEP] 检查 ${r.scanned} 个文件，移入回收站 ${r.trashed} 个，彻底删除过期回收文件 ${r.purged} 个`);
      }
    } catch (err) {
      console.error('[ERP][UPLOAD-SWEEP] 孤儿文件清理失败：', err instanceof Error ? err.message : err);
    } finally {
      running = false;
    }
  };
  const intervalMs = numberEnv('UPLOAD_ORPHAN_SWEEP_INTERVAL_MS', 6 * HOUR, 60_000);
  const first = setTimeout(tick, Math.min(10 * 60_000, intervalMs));
  const timer = setInterval(tick, intervalMs);
  first.unref?.();
  timer.unref?.();
  g[SWEEPER_KEY] = timer;
}
