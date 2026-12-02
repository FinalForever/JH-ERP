import { hasPermission } from './permissions';
import type { SessionUser } from './auth';
import { isValidTenantSchema, prisma } from './prisma';
import { isRecentUploadOwner } from './upload';

export const UPLOAD_WRITE_PERMISSIONS = [
  'products.create', 'products.edit', 'products.import',
  'sales.create', 'sales.edit', 'sales.return.create', 'sales.quote.create',
  'purchases.create', 'purchases.edit', 'suppliers.manage',
  'inventory.stocktake', 'finance.collect', 'finance.record',
  'settings.edit', 'settings.print.manage',
];

function containsExactUrl(value: unknown, target: string): boolean {
  if (value === target) return true;
  if (Array.isArray(value)) return value.some((item) => containsExactUrl(item, target));
  if (value && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some((item) => containsExactUrl(item, target));
  }
  return false;
}

/**
 * 授权只依据当前 Schema 中实际引用该文件的业务对象；新上传且尚未保存到对象时，
 * 仅允许同一用户在短期预览窗口内读取。全程不根据客户端传入的 scope 作授权判断。
 */
export async function canReadUploadedFile(
  user: SessionUser,
  tenantSchema: string,
  filename: string
): Promise<boolean> {
  if (!isValidTenantSchema(tenantSchema) || user.isSuperAdmin) return false;
  if (user.role === 'ADMIN') return true;

  const fileUrl = `/api/uploads/${filename}`;
  const readable: Array<Promise<boolean>> = [];

  if (['products.view', 'sales.view', 'purchases.view', 'inventory.view'].some((key) => hasPermission(user, key))) {
    readable.push((async () => {
      const [productImage, variantImage] = await Promise.all([
        prisma.product.findFirst({ where: { images: { has: fileUrl } }, select: { id: true } }),
        prisma.productVariant.findFirst({ where: { image: fileUrl }, select: { id: true } }),
      ]);
      return Boolean(productImage || variantImage);
    })());
  }
  if (hasPermission(user, 'sales.view')) {
    readable.push(prisma.salesOrder.findFirst({ where: { attachments: { has: fileUrl } }, select: { id: true } }).then(Boolean));
  }
  if (hasPermission(user, 'purchases.view')) {
    readable.push(prisma.purchaseOrder.findFirst({ where: { attachments: { has: fileUrl } }, select: { id: true } }).then(Boolean));
  }
  if (hasPermission(user, 'finance.view') || hasPermission(user, 'finance.collect')) {
    readable.push(prisma.fundFlow.findFirst({ where: { attachments: { has: fileUrl } }, select: { id: true } }).then(Boolean));
  }
  if (['products.view', 'sales.view', 'purchases.view', 'inventory.view', 'finance.view', 'analytics.view', 'settings.view'].some((key) => hasPermission(user, key))) {
    readable.push(prisma.systemSetting.findFirst({
      where: { OR: [{ shopLogoUrl: fileUrl }, { shopStampUrl: fileUrl }] },
      select: { id: true },
    }).then(Boolean));
  }
  if (hasPermission(user, 'settings.print.manage')) {
    readable.push(prisma.printTemplate.findMany({ select: { layoutJson: true } }).then((templates) =>
      templates.some((template) => containsExactUrl(template.layoutJson, fileUrl))
    ));
  }

  try {
    if ((await Promise.all(readable)).some(Boolean)) return true;
  } catch {
    // A failed authorization lookup must not fall back to broader tenant-wide access.
    return false;
  }
  if (!UPLOAD_WRITE_PERMISSIONS.some((key) => hasPermission(user, key))) return false;
  return isRecentUploadOwner(filename, tenantSchema, user.userId);
}
