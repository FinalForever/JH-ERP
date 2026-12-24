export const BATCH_STOCK_ALERT_CHUNK_SIZE = 500;

export function chunkProductIds(productIds: readonly string[], chunkSize = BATCH_STOCK_ALERT_CHUNK_SIZE): string[][] {
  const uniqueIds = Array.from(new Set(productIds.map((id) => id.trim()).filter(Boolean)));
  const size = Math.max(1, Math.floor(chunkSize));
  const chunks: string[][] = [];
  for (let i = 0; i < uniqueIds.length; i += size) {
    chunks.push(uniqueIds.slice(i, i + size));
  }
  return chunks;
}

export interface BatchStockAlertResult {
  ok: boolean;
  activeCount: number;
  updatedCount: number;
  completedChunks: number;
  error?: string;
}

export async function executeBatchStockAlert(
  productIds: readonly string[],
  enabled: boolean,
  fetcher: typeof fetch = fetch,
): Promise<BatchStockAlertResult> {
  const chunks = chunkProductIds(productIds);
  let activeCount = 0;
  let updatedCount = 0;
  let completedChunks = 0;

  for (const chunk of chunks) {
    try {
      const res = await fetcher('/api/products/stock-alert', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ enabled, productIds: chunk }),
      });
      const d = await res.json().catch(() => ({}));
      if (!res.ok) {
        return {
          ok: false,
          activeCount,
          updatedCount,
          completedChunks,
          error: typeof d?.error === 'string' && d.error ? d.error : undefined,
        };
      }
      activeCount += Number(d?.activeCount ?? chunk.length);
      updatedCount += Number(d?.updatedCount ?? 0);
      completedChunks += 1;
    } catch {
      return {
        ok: false,
        activeCount,
        updatedCount,
        completedChunks,
        error: `网络异常，批量${enabled ? '开启' : '关闭'}库存预警失败`,
      };
    }
  }

  return { ok: true, activeCount, updatedCount, completedChunks };
}
