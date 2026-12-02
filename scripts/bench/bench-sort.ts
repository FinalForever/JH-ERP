// @ts-nocheck -- 压测工具，不参与构建类型检查
// v1.37：列表按加密列排序的新旧做法对比（旧：全量读出+解密+内存排序；新：只取 ID + 内存已解密排序键）
import { getPrismaForSchema, enterTenantSchema } from '../../src/lib/prisma';
import { sortListItems } from '../../src/lib/list-sorting';
import { customerNameRanks, pageIdsBySortKey } from '../../src/lib/search-cache';
enterTenantSchema('public');
const prisma = getPrismaForSchema('public');
async function time(label: string, fn: () => Promise<unknown>) {
  const t = Date.now(); const out = await fn(); const mem = Math.round(process.memoryUsage().rss / 1e6);
  console.log(label.padEnd(40), String(Date.now() - t).padStart(6) + 'ms', 'rss=' + mem + 'MB', JSON.stringify(out).slice(0, 60));
}
const productInclude = { variants: { orderBy: [{ sortOrder: 'asc' }, { id: 'asc' }] } };
const oldProducts = (field: string) => async () => {
  const rows = await prisma.product.findMany({ where: { isActive: true }, include: productInclude, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
  return sortListItems(rows, (r) => r[field], 'asc').slice(0, 20).map((r) => r.name).slice(0, 2);
};
const newProducts = (field: string) => async () => {
  const ids = (await prisma.product.findMany({ where: { isActive: true }, select: { id: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] })).map((r) => r.id);
  const page = await pageIdsBySortKey('product', 'public', ids, field, 'asc', 0, 20);
  const rows = await prisma.product.findMany({ where: { id: { in: page } }, include: productInclude });
  const m = new Map(rows.map((r) => [r.id, r]));
  return page.map((id) => m.get(id).name).slice(0, 2);
};
const oldCustomers = async () => {
  const rows = await prisma.customer.findMany({ where: { isActive: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] });
  return sortListItems(rows, (r) => r.name, 'asc').slice(0, 20).map((r) => r.name).slice(0, 2);
};
const newCustomers = async () => {
  const ids = (await prisma.customer.findMany({ where: { isActive: true }, select: { id: true }, orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }] })).map((r) => r.id);
  const page = await pageIdsBySortKey('customer', 'public', ids, 'name', 'asc', 0, 20);
  const rows = await prisma.customer.findMany({ where: { id: { in: page } } });
  const m = new Map(rows.map((r) => [r.id, r]));
  return page.map((id) => m.get(id).name).slice(0, 2);
};
const salesInclude = { items: { orderBy: { lineNo: 'asc' } }, customer: { select: { name: true } } };
const oldSales = async () => {
  const rows = await prisma.salesOrder.findMany({ where: { status: { not: 'VOIDED' } }, include: salesInclude, orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }] });
  return sortListItems(rows, (o) => o.customerName, 'asc').slice(0, 20).map((o) => o.customer?.name).slice(0, 2);
};
const newSales = async () => {
  const [idRows, ranks] = await Promise.all([
    prisma.salesOrder.findMany({ where: { status: { not: 'VOIDED' } }, select: { id: true, customerId: true }, orderBy: [{ orderDate: 'desc' }, { createdAt: 'desc' }, { id: 'asc' }] }),
    customerNameRanks('public'),
  ]);
  const page = idRows.map((r, i) => ({ id: r.id, i, k: ranks.get(r.customerId) ?? 1e15 })).sort((a, b) => a.k - b.k || a.i - b.i).slice(0, 20).map((r) => r.id);
  const rows = await prisma.salesOrder.findMany({ where: { id: { in: page } }, include: salesInclude });
  const m = new Map(rows.map((r) => [r.id, r]));
  return page.map((id) => m.get(id).customer?.name).slice(0, 2);
};
(async () => {
  const mode = process.argv[2] || 'new';
  if (mode === 'old') {
    await time('[旧] 商品按名称排序 第1页', oldProducts('name'));
    await time('[旧] 客户按名称排序 第1页', oldCustomers);
    await time('[旧] 销售单按客户名排序 第1页', oldSales);
  } else {
    await time('[新] 首次（含建立内存索引）商品按名称', newProducts('name'));
    await time('[新] 商品按名称排序 第1页', newProducts('name'));
    await time('[新] 商品按规格排序 第1页', newProducts('spec'));
    await time('[新] 客户按名称排序 第1页（含首次建索引）', newCustomers);
    await time('[新] 客户按名称排序 第1页', newCustomers);
    await time('[新] 销售单按客户名排序 第1页', newSales);
    await time('[新] 销售单按客户名排序 第1页（再次）', newSales);
  }
  process.exit(0);
})();
