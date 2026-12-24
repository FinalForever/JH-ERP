import { NextRequest } from 'next/server';
import { z } from 'zod';
import { noStoreJson, withNoStore } from '@/lib/api-cache';
import { requireAuth, getClientIp } from '@/lib/auth';
import { writeAuditLog } from '@/lib/audit';
import { requirePermission } from '@/lib/permissions';
import { enterTenantSchema, prisma } from '@/lib/prisma';
import { readJsonBody } from '@/lib/request-json';
import { lockProducts } from '@/lib/row-locks';

const BatchStockAlertSchema = z.object({
  enabled: z.boolean(),
  productIds: z.array(z.string().trim().min(1)).max(500).optional(),
}).strict();

const UPDATE_CHUNK_SIZE = 500;

export async function POST(req: NextRequest) {
  const auth = await requireAuth();
  if (auth.error) return withNoStore(auth.error);
  const permissionError = requirePermission(auth.user, 'products.edit');
  if (permissionError) return withNoStore(permissionError);
  enterTenantSchema(auth.user.tenantSchema);

  const jsonBody = await readJsonBody(req);
  if (!jsonBody.ok) return withNoStore(jsonBody.response);
  const parsed = BatchStockAlertSchema.safeParse(jsonBody.body);
  if (!parsed.success) {
    return noStoreJson({ error: '批量更新库存预警参数无效' }, { status: 400 });
  }

  const { enabled } = parsed.data;
  const requestedIds = parsed.data.productIds
    ? Array.from(new Set(parsed.data.productIds.map((id) => id.trim()).filter(Boolean)))
    : null;
  if (requestedIds && requestedIds.length === 0) {
    return noStoreJson({ error: '请至少选择一个商品' }, { status: 400 });
  }

  const clientIp = getClientIp(req);
  const result = await prisma.$transaction(async (tx) => {
    const matchedProducts = await tx.product.findMany({
      where: {
        isActive: true,
        ...(requestedIds ? { id: { in: requestedIds } } : {}),
      },
      select: { id: true, stockAlertEnabled: true },
      orderBy: { id: 'asc' },
    });

    const targetIds = matchedProducts
      .filter((product) => product.stockAlertEnabled !== enabled)
      .map((product) => product.id);

    let updatedCount = 0;
    if (targetIds.length > 0) {
      await lockProducts(tx, targetIds);
      for (let idx = 0; idx < targetIds.length; idx += UPDATE_CHUNK_SIZE) {
        const chunk = targetIds.slice(idx, idx + UPDATE_CHUNK_SIZE);
        const res = await tx.product.updateMany({
          where: { id: { in: chunk }, isActive: true },
          data: { stockAlertEnabled: enabled },
        });
        updatedCount += res.count;
      }
    }

    await writeAuditLog({
      userId: auth.user.userId,
      username: auth.user.username,
      action: 'PRODUCT_BATCH_STOCK_ALERT',
      entityType: 'Product',
      entityId: requestedIds ? 'batch' : 'all',
      ipAddress: clientIp,
      summary: `${requestedIds ? `批量勾选(${matchedProducts.length}个)` : '全量在售商品'}${enabled ? '开启' : '关闭'}库存预警（变更 ${updatedCount} 个）`,
    }, tx);

    return {
      activeCount: matchedProducts.length,
      updatedCount,
    };
  }, { maxWait: 15_000, timeout: 60_000 });

  return noStoreJson({
    ok: true,
    enabled,
    activeCount: result.activeCount,
    updatedCount: result.updatedCount,
  });
}
