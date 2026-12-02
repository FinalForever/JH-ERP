// @ts-nocheck -- 压测工具：验证 v1.36 内存检索索引路径
import { getPrismaForSchema, enterTenantSchema } from '../../src/lib/prisma';
import { sortProductsByRelevance } from '../../src/lib/product-relevance';
import { limitIds, searchCustomers, searchProducts } from '../../src/lib/search-cache';
enterTenantSchema('public');
const prisma = getPrismaForSchema('public');
async function time(label, fn) { const t = Date.now(); const n = await fn(); console.log(label.padEnd(36), String(Date.now() - t).padStart(6) + 'ms', 'rows=' + n, 'rss=' + Math.round(process.memoryUsage().rss / 1e6) + 'MB'); }
const qp = (q) => async () => {
  const c = await searchProducts('public', q, { activeOnly: true });
  const ids = sortProductsByRelevance(c, q).slice(0, 12).map((p) => p.id);
  await prisma.product.findMany({ where: { id: { in: ids } }, include: { variants: true } });
  await prisma.salesOrderItem.groupBy({ by: ['productId'], where: { productId: { in: ids }, order: { status: 'COMPLETED', orderType: 'SALE' } }, _min: { unitPrice: true }, _max: { unitPrice: true } });
  return c.length;
};
const sales = (q) => async () => {
  const where = { status: { not: 'VOIDED' } };
  if (q) {
    const cust = limitIds(await searchCustomers('public', q, { fields: ['name', 'pinyin'] }));
    const prod = limitIds(await searchProducts('public', q));
    where.OR = [ { orderNo: { contains: q, mode: 'insensitive' } }, ...(cust.ids.length ? [{ customerId: { in: cust.ids } }] : []), ...(prod.ids.length ? [{ items: { some: { productId: { in: prod.ids } } } }] : []) ];
  }
  const [rows, total] = await Promise.all([
    prisma.salesOrder.findMany({ where, include: { items: { orderBy: { lineNo: 'asc' } }, customer: { select: { name: true } } }, orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }], take: 20 }),
    prisma.salesOrder.count({ where }),
    prisma.salesOrder.aggregate({ where, _sum: { receivableAmount: true, receivedAmount: true, unpaidAmount: true } }),
  ]);
  return total;
};
(async () => {
  await time('首次加载内存索引(冷启动)', async () => (await searchProducts('public', '')).length + (await searchCustomers('public', '')).length);
  for (const q of ['螺丝', '不锈钢螺', '6', 'SKU-123', '6900000012345']) await time(`开单联想 q=${q}`, qp(q));
  await prisma.$executeRawUnsafe(`update products set retail_price = retail_price, updated_at = now() where id in ('p1','p2','p3')`);
  await time('有 3 个商品被修改后再联想(增量刷新)', qp('螺丝'));
  for (const q of ['', '张记', '螺丝', 'XSD2025', '张记五金店123']) await time(`销售单搜索 q=${q || '(空)'}`, sales(q));
  process.exit(0);
})();
