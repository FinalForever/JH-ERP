import fs from 'fs/promises';
import path from 'path';
import { getUploadDir } from '@/lib/upload';

/** v2.2.37：明文导出记录留存期 7 天 */
export const EXPORT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;

/** 清理单个租户导出目录中超过留存期的 .xlsx 与 .meta.json */
export async function cleanupOldExports(dir: string, nowMs = Date.now()): Promise<number> {
  let removed = 0;
  try {
    const entries = await fs.readdir(dir);
    const cutoff = nowMs - EXPORT_RETENTION_MS;
    for (const name of entries) {
      if (!name.endsWith('.xlsx')) continue;
      const st = await fs.stat(path.join(dir, name)).catch(() => null);
      if (st && st.mtimeMs < cutoff) {
        await fs.unlink(path.join(dir, name)).catch(() => {});
        await fs.unlink(path.join(dir, `${name}.meta.json`)).catch(() => {});
        removed += 1;
      }
    }
  } catch {
    // ignore missing or unreadable export directory
  }
  return removed;
}

/** v2.2.64：供全局后台清扫任务遍历全部租户（含停用/归档账套）导出目录，防止明文 .xlsx 长期滞留磁盘 */
export async function cleanupAllTenantExports(nowMs = Date.now()): Promise<number> {
  const exportsRoot = path.join(getUploadDir(), 'exports');
  let totalRemoved = 0;
  try {
    const entries = await fs.readdir(exportsRoot, { withFileTypes: true });
    for (const ent of entries) {
      if (!ent.isDirectory()) continue;
      totalRemoved += await cleanupOldExports(path.join(exportsRoot, ent.name), nowMs);
    }
  } catch {
    // ignore if exports root does not exist yet
  }
  return totalRemoved;
}
