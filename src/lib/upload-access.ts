import { hasPermission } from './permissions';
import type { SessionUser } from './auth';
import { isValidTenantSchema, prisma } from './prisma';
import { isRecentUploadOwner } from './upload';
import { PrintDocType } from '@/generated/prisma/client';
import { getImageUploadReferenceCandidates, getUploadReferenceCandidates, normalizeUploadReference } from './upload-reference.mjs';

export const UPLOAD_WRITE_PERMISSIONS = [
  'products.create', 'products.edit', 'products.import',
  'sales.create', 'sales.edit', 'sales.return.create', 'sales.quote.create',
  'purchases.create', 'purchases.edit', 'suppliers.manage',
  'inventory.stocktake', 'finance.collect', 'finance.pay', 'finance.record',
  'settings.edit', 'settings.print.manage',
];

function containsExactImageReference(value: unknown, target: string): boolean {
  const canonicalTarget = normalizeUploadReference(target, 'image');
  if (!canonicalTarget || !value || typeof value !== 'object' || Array.isArray(value)) return false;
  const elements = (value as Record<string, unknown>).elements;
  return Array.isArray(elements) && elements.some((element) =>
    element && typeof element === 'object' && !Array.isArray(element)
    && (element as Record<string, unknown>).type === 'image'
    && normalizeUploadReference((element as Record<string, unknown>).imageUrl, 'image') === canonicalTarget
  );
}

const PRINT_TEMPLATE_IMAGE_ACCESS: Array<{ docType: PrintDocType; permissions: string[] }> = [
  { docType: PrintDocType.SALES_ORDER, permissions: ['sales.view'] },
  { docType: PrintDocType.QUOTE, permissions: ['sales.view', 'sales.quote.create'] },
  { docType: PrintDocType.PURCHASE_ORDER, permissions: ['purchases.view'] },
  { docType: PrintDocType.RECEIPT, permissions: ['finance.view', 'finance.collect', 'finance.pay'] },
  { docType: PrintDocType.CUSTOMER_STATEMENT, permissions: ['customers.statement'] },
  { docType: PrintDocType.PRODUCT_LABEL, permissions: ['products.view'] },
];

async function canReadReferencedPrintImage(user: SessionUser, fileUrl: string): Promise<boolean> {
  const canManageTemplates = hasPermission(user, 'settings.print.manage');
  const permittedDocTypes = canManageTemplates
    ? PRINT_TEMPLATE_IMAGE_ACCESS.map((entry) => entry.docType)
    : PRINT_TEMPLATE_IMAGE_ACCESS
      .filter((entry) => entry.permissions.some((permission) => hasPermission(user, permission)))
      .map((entry) => entry.docType);
  if (permittedDocTypes.length === 0) return false;
  const templates = await prisma.printTemplate.findMany({
    where: { docType: { in: permittedDocTypes } },
    select: { layoutJson: true },
  });
  return templates.some((template) => containsExactImageReference(template.layoutJson, fileUrl));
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
  const imageReferences = getImageUploadReferenceCandidates(fileUrl);
  const attachmentReferences = getUploadReferenceCandidates(fileUrl, 'attachment');
  // v2.2.74：按命中率短路顺序查库，单图请求最多占用 1 条租户连接，避免 7 路并发打满连接池误返 404
  const checks: Array<() => Promise<boolean>> = [];

  if (imageReferences.length && ['products.view', 'sales.view', 'purchases.view', 'inventory.view'].some((key) => hasPermission(user, key))) {
    checks.push(async () => Boolean(await prisma.product.findFirst({ where: { images: { hasSome: imageReferences } }, select: { id: true } })));
    checks.push(async () => Boolean(await prisma.productVariant.findFirst({ where: { image: { in: imageReferences } }, select: { id: true } })));
  }
  if (imageReferences.length && ['products.view', 'sales.view', 'purchases.view', 'inventory.view', 'finance.view', 'analytics.view', 'settings.view'].some((key) => hasPermission(user, key))) {
    checks.push(async () => Boolean(await prisma.systemSetting.findFirst({
      where: { OR: [{ shopLogoUrl: { in: imageReferences } }, { shopStampUrl: { in: imageReferences } }] },
      select: { id: true },
    })));
  }
  if (attachmentReferences.length && hasPermission(user, 'sales.view')) {
    checks.push(async () => Boolean(await prisma.salesOrder.findFirst({ where: { attachments: { hasSome: attachmentReferences } }, select: { id: true } })));
  }
  if (attachmentReferences.length && hasPermission(user, 'purchases.view')) {
    checks.push(async () => Boolean(await prisma.purchaseOrder.findFirst({ where: { attachments: { hasSome: attachmentReferences } }, select: { id: true } })));
  }
  if (attachmentReferences.length && ['finance.view', 'finance.collect', 'finance.pay'].some((key) => hasPermission(user, key))) {
    checks.push(async () => Boolean(await prisma.fundFlow.findFirst({ where: { attachments: { hasSome: attachmentReferences } }, select: { id: true } })));
  }
  if (imageReferences.length) {
    checks.push(() => canReadReferencedPrintImage(user, fileUrl));
  }

  try {
    for (const check of checks) {
      if (await check()) return true;
    }
  } catch {
    // A failed authorization lookup must not fall back to broader tenant-wide access.
    return false;
  }
  if (!UPLOAD_WRITE_PERMISSIONS.some((key) => hasPermission(user, key))) return false;
  return isRecentUploadOwner(filename, tenantSchema, user.userId);
}
