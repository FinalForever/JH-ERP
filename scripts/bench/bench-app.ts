// @ts-nocheck -- 压测/造数工具，不参与构建类型检查
import { getPrismaForSchema, enterTenantSchema } from '../../src/lib/prisma';
import { sortProductsByRelevance } from '../../src/lib/product-relevance';
enterTenantSchema('public');
const prisma = getPrismaForSchema('public');
async function time(label: string, fn: () => Promise<number>) {
  const t = Date.now(); const n = await fn(); const mem = Math.round(process.memoryUsage().rss / 1e6);
  console.log(label.padEnd(36), String(Date.now() - t).padStart(6) + 'ms', 'rows=' + n, 'rss=' + mem + 'MB');
}
const qp = (q: string) => async () => {
  const candidates = await prisma.product.findMany({ where: { isActive: true, OR: [
    { name: { contains: q, mode: 'insensitive' } }, { spec: { contains: q, mode: 'insensitive' } }, { pinyin: { contains: q.toLowerCase() } },
    { skuCode: { contains: q, mode: 'insensitive' } }, { barcode: { contains: q, mode: 'insensitive' } },
    { variants: { some: { OR: [ { specName: { contains: q, mode: 'insensitive' } }, { skuCode: { contains: q, mode: 'insensitive' } }, { barcode: { contains: q, mode: 'insensitive' } } ] } } } ] },
    select: { id: true, name: true, spec: true, pinyin: true, skuCode: true, barcode: true, updatedAt: true, variants: { select: { specName: true, skuCode: true, barcode: true } } },
    orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
  const ids = sortProductsByRelevance(candidates, q).slice(0, 12).map((p) => p.id);
  await prisma.product.findMany({ where: { id: { in: ids } }, include: { variants: true } });
  return candidates.length;
};
const sales = (q: string) => async () => {
  const where: any = { status: { not: 'VOIDED' } };
  if (q) where.OR = [ { orderNo: { contains: q, mode: 'insensitive' } }, { customerName: { contains: q, mode: 'insensitive' } }, { remark: { contains: q, mode: 'insensitive' } },
    { items: { some: { OR: [ { productName: { contains: q, mode: 'insensitive' } }, { skuCode: { contains: q, mode: 'insensitive' } }, { barcode: { contains: q, mode: 'insensitive' } } ] } } } ];
  const [rows, total] = await Promise.all([
    prisma.salesOrder.findMany({ where, include: { items: { orderBy: { lineNo: 'asc' } }, customer: { select: { name: true } } }, orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }], take: 20 }),
    prisma.salesOrder.count({ where }),
    prisma.salesOrder.aggregate({ where, _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true } }),
  ]);
  return total as number;
};
(async () => {
  const which = process.argv[2] || 'all';
  if (which !== 'sales') for (const q of ['螺丝', 'ls', '6', 'SKU-123']) await time(`开单联想 q=${q}`, qp(q));
  if (which !== 'products') for (const q of ['', '张记', '螺丝', 'XSD2025']) await time(`销售单搜索 q=${q || '(空)'}`, sales(q));
  process.exit(0);
})();
