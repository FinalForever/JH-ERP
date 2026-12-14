import ExcelJS from 'exceljs';
import { session, db, check, BASE } from './lib.mjs';
const ACC = process.argv[2];
const SUPERADMIN_USERNAME = process.env.E2E_SUPERADMIN_USERNAME || 'root';
const SUPERADMIN_PASSWORD = process.env.E2E_SUPERADMIN_PASSWORD;
const TENANT_ADMIN_USERNAME = process.env.E2E_TENANT_ADMIN_USERNAME || 'admin';
const TENANT_ADMIN_PASSWORD = process.env.E2E_TENANT_ADMIN_PASSWORD;
if (!ACC || !SUPERADMIN_PASSWORD || !TENANT_ADMIN_PASSWORD) {
  console.error('Provide E2E_SUPERADMIN_PASSWORD and E2E_TENANT_ADMIN_PASSWORD environment variables, plus an account-code argument.');
  process.exit(1);
}
const sa = session();
const setup = await sa.call('GET', '/api/superadmin/setup');
if (setup.body?.initialized === false) {
  const bootstrap = await sa.call('POST', '/api/superadmin/setup', {
    username: SUPERADMIN_USERNAME, name: 'E2E测试管理员', password: SUPERADMIN_PASSWORD, enableTotp: false,
  });
  check('E2E可在空平台库完成超管首次初始化', bootstrap.status === 201 && bootstrap.body?.ok === true, bootstrap.status + ' ' + (bootstrap.body?.error || ''));
  if (bootstrap.status !== 201 || bootstrap.body?.ok !== true) process.exit(1);
} else {
  check('E2E平台超管已完成初始化', setup.status === 200 && setup.body?.initialized === true, setup.status + ' ' + JSON.stringify(setup.body));
  if (setup.status !== 200 || setup.body?.initialized !== true) process.exit(1);
}
const saLogin = await sa.call('POST', '/api/auth/login', {
  loginType: 'superadmin', username: SUPERADMIN_USERNAME, password: SUPERADMIN_PASSWORD,
});
check('E2E超级管理员真实登录成功', saLogin.status === 200, saLogin.status + ' ' + (saLogin.body?.error || ''));
if (saLogin.status !== 200) process.exit(1);
const tr = await sa.call('POST', '/api/tenants', {
  accountCode: ACC, shopName: '测试店', adminUsername: TENANT_ADMIN_USERNAME,
  adminName: '老板', adminPassword: TENANT_ADMIN_PASSWORD,
});
const S = tr.body?.tenant?.schemaName;
check('E2E真实创建独立租户schema成功', tr.status === 201 && Boolean(S), tr.status + ' ' + (tr.body?.error || ''));
if (tr.status !== 201 || !S) process.exit(1);
console.log('tenant', S);
const u = session();
let r = await u.call('POST', '/api/auth/login', { account: ACC, username: TENANT_ADMIN_USERNAME, password: TENANT_ADMIN_PASSWORD });
console.log('login', r.status, JSON.stringify(r.body).slice(0, 100));
const c = await db(S);
const q = async (s, p) => (await c.query(s, p)).rows;
const acc = (await q("select id,name,balance from fund_accounts order by is_default desc"))[0];
await q("update system_settings set allow_negative_stock=false where id=1");
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '负库存关闭新建拒绝', initialStock: -2 });
check('允许负库存关闭时新建商品拒绝负库存', r.status === 400 && /库存不能为负数/.test(r.body?.error || ''), r.status + ' ' + (r.body?.error || ''));
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '负库存关闭规格新建拒绝', hasMultiSpec: true, variants: [{ specName: '规格A', initialStock: -2, stockQty: -2 }] });
check('允许负库存关闭时新建多规格商品拒绝负库存', r.status === 400 && /库存不能为负数/.test(r.body?.error || ''), r.status + ' ' + (r.body?.error || ''));
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '负库存关闭编辑拒绝', initialStock: 3 });
const STOCK_GUARD_PRODUCT = r.body.product?.id;
// 当前契约（isDecimalValue）：库存只接受 JSON 数字，字符串/非有限值一律按 Decimal(12,2) 精度错误拒绝。
const invalidStockError = (error) => /有限数字|Decimal\(12,2\) 精度范围/.test(String(error || ''));
for (const invalidStock of [null, 'NaN', 'Infinity', 'not-a-number']) {
  r = await u.call('PATCH', `/api/products/${STOCK_GUARD_PRODUCT}`, { stockQty: invalidStock });
  const unchangedStock = (await q('select stock_qty from products where id=$1', [STOCK_GUARD_PRODUCT]))[0]?.stock_qty;
  check(`商品 PATCH 拒绝非法/非有限父库存参数 ${String(invalidStock)}`, r.status === 400 && invalidStockError(r.body?.error) && Number(unchangedStock) === 3, r.status + ' ' + (r.body?.error || '') + ` stock=${unchangedStock}`);
}
r = await u.call('PATCH', `/api/products/${STOCK_GUARD_PRODUCT}`, { stockQty: '3.5' });
check('商品 PATCH 拒绝库存字符串参数（契约只接受数字）', r.status === 400 && invalidStockError(r.body?.error), r.status + ' ' + (r.body?.error || ''));
r = await u.call('PATCH', `/api/products/${STOCK_GUARD_PRODUCT}`, { stockQty: 3.5 });
let stockGuardParentRow = (await q('select stock_qty from products where id=$1', [STOCK_GUARD_PRODUCT]))[0];
check('商品 PATCH 保存两位小数父库存数值', r.status === 200 && Number(stockGuardParentRow?.stock_qty) === 3.5, r.status + ' ' + JSON.stringify(stockGuardParentRow));
const parentLogCountBeforeOmitted = (await q('select count(*)::int as n from inventory_logs where product_id=$1', [STOCK_GUARD_PRODUCT]))[0]?.n;
r = await u.call('PATCH', `/api/products/${STOCK_GUARD_PRODUCT}`, { remark: 'stockQty intentionally omitted' });
stockGuardParentRow = (await q('select stock_qty from products where id=$1', [STOCK_GUARD_PRODUCT]))[0];
const parentLogCountAfterOmitted = (await q('select count(*)::int as n from inventory_logs where product_id=$1', [STOCK_GUARD_PRODUCT]))[0]?.n;
check('商品 PATCH 省略 stockQty 时保留现有库存且不新增库存流水', r.status === 200 && Number(stockGuardParentRow?.stock_qty) === 3.5 && parentLogCountBeforeOmitted === parentLogCountAfterOmitted, r.status + ' ' + JSON.stringify({ product: stockGuardParentRow, beforeLogs: parentLogCountBeforeOmitted, afterLogs: parentLogCountAfterOmitted }));
r = await u.call('PATCH', `/api/products/${STOCK_GUARD_PRODUCT}`, { stockQty: -1 });
check('允许负库存关闭时编辑商品拒绝负库存', r.status === 400 && /库存不能为负数/.test(r.body?.error || ''), r.status + ' ' + (r.body?.error || ''));
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '负库存关闭规格编辑拒绝', hasMultiSpec: true, variants: [{ specName: '规格A', initialStock: 3, stockQty: 3 }] });
const STOCK_GUARD_VARIANT_PRODUCT = r.body.product?.id;
const stockGuardVariant = (await q("select id from product_variants where product_id=$1", [STOCK_GUARD_VARIANT_PRODUCT]))[0];
for (const invalidStock of [null, 'NaN', 'Infinity', 'not-a-number']) {
  r = await u.call('PATCH', `/api/products/${STOCK_GUARD_VARIANT_PRODUCT}`, { hasMultiSpec: true, variants: [{ id: stockGuardVariant?.id, specName: '规格A', initialStock: 3, stockQty: invalidStock }] });
  const unchangedVariantStock = (await q('select stock_qty from product_variants where id=$1', [stockGuardVariant?.id]))[0]?.stock_qty;
  check(`商品 PATCH 拒绝非法/非有限规格库存参数 ${String(invalidStock)}`, r.status === 400 && invalidStockError(r.body?.error) && Number(unchangedVariantStock) === 3, r.status + ' ' + (r.body?.error || '') + ` stock=${unchangedVariantStock}`);
}
r = await u.call('PATCH', `/api/products/${STOCK_GUARD_VARIANT_PRODUCT}`, { hasMultiSpec: true, variants: [{ id: stockGuardVariant?.id, specName: '规格A', initialStock: 3, stockQty: -1 }] });
check('允许负库存关闭时编辑规格库存拒绝负数', r.status === 400 && /库存不能为负数/.test(r.body?.error || ''), r.status + ' ' + (r.body?.error || ''));

await q("update system_settings set allow_negative_stock=true where id=1");
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '负库存开启新建成功', initialStock: -3 });
const NEGATIVE_STOCK_PRODUCT = r.body.product?.id;
let negativeStockRow = (await q("select stock_qty from products where id=$1", [NEGATIVE_STOCK_PRODUCT]))[0];
check('允许负库存开启时新建商品可保存负库存', r.status === 201 && Number(negativeStockRow?.stock_qty) === -3, r.status + ' ' + JSON.stringify(negativeStockRow));
r = await u.call('PATCH', `/api/products/${NEGATIVE_STOCK_PRODUCT}`, { stockQty: -5 });
negativeStockRow = (await q("select stock_qty from products where id=$1", [NEGATIVE_STOCK_PRODUCT]))[0];
check('允许负库存开启时编辑商品可保存负库存并更新库存流水', r.status === 200 && Number(negativeStockRow?.stock_qty) === -5, r.status + ' ' + JSON.stringify(negativeStockRow));
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '负库存开启规格新建成功', hasMultiSpec: true, variants: [{ specName: '规格A', initialStock: -4, stockQty: -4 }] });
const NEGATIVE_VARIANT_PRODUCT = r.body.product?.id;
let negativeVariant = (await q("select id, stock_qty from product_variants where product_id=$1", [NEGATIVE_VARIANT_PRODUCT]))[0];
check('允许负库存开启时新建规格可保存负库存', r.status === 201 && Number(negativeVariant?.stock_qty) === -4, r.status + ' ' + JSON.stringify(negativeVariant));
r = await u.call('PATCH', `/api/products/${NEGATIVE_VARIANT_PRODUCT}`, { hasMultiSpec: true, variants: [{ id: negativeVariant?.id, specName: '规格A', initialStock: -4, stockQty: -6 }] });
negativeVariant = (await q("select id, stock_qty from product_variants where product_id=$1", [NEGATIVE_VARIANT_PRODUCT]))[0];
check('允许负库存开启时编辑规格可保存负库存', r.status === 200 && Number(negativeVariant?.stock_qty) === -6, r.status + ' ' + JSON.stringify(negativeVariant));

await q("update system_settings set allow_negative_stock=false where id=1");
r = await u.call('PATCH', `/api/products/${NEGATIVE_STOCK_PRODUCT}`, { stockQty: -6 });
check('关闭允许负库存后再次编辑已负库存商品仍会被拒绝', r.status === 400 && /库存不能为负数/.test(r.body?.error || ''), r.status + ' ' + (r.body?.error || ''));
r = await u.call('POST', '/api/suppliers', { name: '供应商甲' }); const sup = r.body.supplier?.id || r.body.id; console.log('sup', r.status, JSON.stringify(r.body).slice(0,80));
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '测试螺丝A', initialStock: 10, initialCost: 5, purchasePrice: 5, wholesalePrice: 10, retailPrice: 12 });
console.log('prodA', r.status, r.body.error || ''); const A = r.body.product?.id;
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '测试灯B', hasMultiSpec: true, variants: [ { specName: '5W', initialStock: 5, stockQty: 5, initialCost: 8, purchasePrice: 8, wholesalePrice: 20 }, { specName: '9W', initialStock: 5, stockQty: 5, initialCost: 10, purchasePrice: 10, wholesalePrice: 25 } ] });
console.log('prodB', r.status, r.body.error || ''); const B = r.body.product?.id;
const [v1, v2] = await q("select id from product_variants where product_id=$1 order by sort_order, initial_cost", [B]);
// v1.38.1 多规格父成本必须按各规格库存加权，创建与编辑口径一致
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '多规格成本加权验证', hasMultiSpec: true, variants: [
  { specName: '低价规格', initialStock: 10, stockQty: 10, initialCost: 2, purchasePrice: 2, wholesalePrice: 3, retailPrice: 4 },
  { specName: '高价规格', initialStock: 10, stockQty: 10, initialCost: 10, purchasePrice: 10, wholesalePrice: 12, retailPrice: 14 },
] });
const WEIGHTED = r.body.product?.id;
let weightedParent = (await q("select stock_qty, cost_price from products where id=$1", [WEIGHTED]))[0];
check('v1.38.1 多规格新建父成本按库存加权=6', Number(weightedParent?.stock_qty) === 20 && Number(weightedParent?.cost_price) === 6, JSON.stringify(weightedParent));
const weightedVariants = await q("select id from product_variants where product_id=$1 order by sort_order", [WEIGHTED]);
r = await u.call('PATCH', `/api/products/${WEIGHTED}`, { hasMultiSpec: true, variants: [
  { id: weightedVariants[0]?.id, specName: '低价规格', initialStock: 10, stockQty: 10, initialCost: 2, purchasePrice: 2, wholesalePrice: 3, retailPrice: 4 },
  { id: weightedVariants[1]?.id, specName: '高价规格', initialStock: 10, stockQty: 10, initialCost: 14, purchasePrice: 14, wholesalePrice: 12, retailPrice: 14 },
] });
weightedParent = (await q("select stock_qty, cost_price from products where id=$1", [WEIGHTED]))[0];
check('v1.38.1 多规格编辑后父成本重算=8', r.status === 200 && Number(weightedParent?.stock_qty) === 20 && Number(weightedParent?.cost_price) === 8, r.status + ' ' + JSON.stringify(weightedParent));
r = await u.call('PATCH', `/api/products/${WEIGHTED}`, { hasMultiSpec: true, variants: [
  { id: weightedVariants[0]?.id, specName: '低价规格', initialStock: 0, stockQty: 0, initialCost: 4, purchasePrice: 5, wholesalePrice: 3, retailPrice: 4 },
  { id: weightedVariants[1]?.id, specName: '高价规格', initialStock: 0, stockQty: 0, initialCost: 7, purchasePrice: 8, wholesalePrice: 12, retailPrice: 14 },
] });
weightedParent = (await q("select stock_qty, cost_price from products where id=$1", [WEIGHTED]))[0];
check('v1.38.1 多规格库存为零时沿用父采购价成本回退=4', r.status === 200 && Number(weightedParent?.stock_qty) === 0 && Number(weightedParent?.cost_price) === 4, r.status + ' ' + JSON.stringify(weightedParent));
r = await u.call('POST', '/api/purchases', { supplierId: sup, paidAmount: 0, items: [{ productId: A, productName: '测试螺丝A', qty: 10, unitPrice: 7 }] });
console.log('purchase', r.status, r.body.error || '');
const pa = (await q("select stock_qty, cost_price, purchase_price from products where id=$1", [A]))[0];
check('进货后库存=20', Number(pa.stock_qty) === 20, JSON.stringify(pa));
check('移动加权成本=6', Number(pa.cost_price) === 6, pa.cost_price);
r = await u.call('POST', '/api/customers', { name: '客户X' }); const X = r.body.customer?.id;
const s1 = await u.call('POST', '/api/sales', { customerId: X, receivedAmount: 20, accountId: acc.id, items: [ { productId: A, productName: '测试螺丝A', qty: 3, unitPrice: 10 }, { productId: B, variantId: v1.id, productName: '测试灯B', qty: 2, unitPrice: 20 } ] });
console.log('S1', s1.status, s1.body.error || s1.body.order?.orderNo);
const S1 = s1.body.order.id;
const s2 = await u.call('POST', '/api/sales', { customerId: X, receivedAmount: 0, items: [ { productId: A, productName: '测试螺丝A', qty: 1, unitPrice: 10 } ] });
const S2 = s2.body.order.id;
let cx = (await q("select debt_balance from customers where id=$1", [X]))[0];
check('开单后客户欠款=60', Number(cx.debt_balance) === 60, cx.debt_balance);
const s1row = (await q("select gross_profit, cost_amount from sales_orders where id=$1", [S1]))[0];
check('S1 成本= 3*6 + 2*8 = 34', Number(s1row.cost_amount) === 34, JSON.stringify(s1row));
const cpv = await q("select product_id,last_sale_price from customer_prices where customer_id=$1", [X]);
check('多规格商品也记录客户历史成交价', cpv.some((p) => p.product_id === B), JSON.stringify(cpv));
// collect 55 against S2 only
r = await u.call('POST', `/api/customers/${X}/collect`, { accountId: acc.id, amount: 55, orderIds: [S2] });
console.log('collect', r.status, r.body.error || '');
cx = (await q("select debt_balance from customers where id=$1", [X]))[0];
const unpaidSum = (await q("select sum(case when order_type='SALE' then unpaid_amount when order_type='RETURN' then -unpaid_amount else 0 end) s from sales_orders where customer_id=$1 and status='COMPLETED'", [X]))[0].s;
check('指定单收款超额后 客户欠款 = 单据待收合计', Number(cx.debt_balance) === Number(unpaidSum), `debt=${cx.debt_balance} 单据待收=${unpaidSum}`);
// v1.37 更正：收款 55 指定 S2（欠 10），超出的 45 按 FIFO 核销到 S1，所以 S1、S2 都已有按单核销。
// 既定规则：已有核销的单据不能直接改单/作废（需先作废收款），因此这里预期 400，库存保持 20-3-1=16。
const o1 = (await u.call('GET', `/api/sales/${S1}`)).body.order;
r = await u.call('PUT', `/api/sales/${S1}`, { expectedUpdatedAt: o1.updatedAt, customerId: X, receivedAmount: 20, accountId: acc.id, items: [ { productId: A, productName: '测试螺丝A', qty: 5, unitPrice: 10 }, { productId: B, variantId: v1.id, productName: '测试灯B', qty: 2, unitPrice: 20 } ] });
check('已有 FIFO 核销的 S1 改单被拒（既定规则）', r.status === 400, r.status + ' ' + (r.body.error || ''));
let stA = (await q("select stock_qty from products where id=$1", [A]))[0].stock_qty;
check('改单被拒后 A 库存不变=16', Number(stA) === 16, stA);
r = await u.call('PATCH', `/api/sales/${S2}`, { action: 'void' });
check('已有核销的 S2 作废被拒（既定规则）', r.status === 400, r.status + ' ' + (r.body.error || ''));
// 无收款的单据可以改单：S3 卖 A 1 个 @10，改成 2 个 @9
const s3 = await u.call('POST', '/api/sales', { customerId: X, receivedAmount: 0, items: [ { productId: A, productName: '测试螺丝A', qty: 1, unitPrice: 10 } ] });
const S3 = s3.body.order.id;
const o3 = (await u.call('GET', `/api/sales/${S3}`)).body.order;
r = await u.call('PUT', `/api/sales/${S3}`, { expectedUpdatedAt: o3.updatedAt, customerId: X, receivedAmount: 0, items: [ { productId: A, productName: '测试螺丝A', qty: 2, unitPrice: 9 } ] });
check('无核销的 S3 改单成功', r.status === 200, r.status + ' ' + (r.body.error || ''));
stA = (await q("select stock_qty from products where id=$1", [A]))[0].stock_qty;
check('S3 改单后 A 库存=16-2=14', Number(stA) === 14, stA);
let cpA = (await q("select variant_key,last_sale_price,min_sale_price,max_sale_price from customer_prices where customer_id=$1 and product_id=$2", [X, A]));
check('v1.37 改单后客户历史价更新为 9', cpA.length === 1 && Number(cpA[0].last_sale_price) === 9 && Number(cpA[0].min_sale_price) === 9, JSON.stringify(cpA));
// 多规格按规格分别记录
r = await u.call('POST', '/api/sales', { customerId: X, receivedAmount: 0, items: [ { productId: B, variantId: v2.id, productName: '测试灯B', qty: 1, unitPrice: 25 } ] });
const cpB = await q("select variant_key,last_sale_price from customer_prices where customer_id=$1 and product_id=$2 order by last_sale_price", [X, B]);
check('v1.37 多规格历史价按规格分开（5W=20、9W=25）', cpB.length === 2 && cpB[0].variant_key === v1.id && Number(cpB[0].last_sale_price) === 20 && cpB[1].variant_key === v2.id && Number(cpB[1].last_sale_price) === 25, JSON.stringify(cpB));
// 多单位：C 基本单位个，1 箱=12 个；按箱卖 120 → 记 10/个
r = await u.call('POST', '/api/products', { name: '测试胶水C', primaryUnit: '个', multiUnits: [{ unit: '箱', rate: 12 }], initialStock: 100, initialCost: 5, purchasePrice: 5, wholesalePrice: 11, retailPrice: 12 });
const C = r.body.product?.id;
r = await u.call('POST', '/api/sales', { customerId: X, receivedAmount: 0, items: [ { productId: C, productName: '测试胶水C', unit: '箱', unitRate: 12, qty: 1, unitPrice: 120 } ] });
check('按箱开单成功', r.status === 201, r.status + ' ' + (r.body.error || ''));
const cpC = await q("select variant_key,last_sale_price from customer_prices where customer_id=$1 and product_id=$2", [X, C]);
check('v1.37 按箱 120 记为每个 10', cpC.length === 1 && Number(cpC[0].last_sale_price) === 10, JSON.stringify(cpC));
const qp = await u.call('GET', `/api/products/quick-price?q=${encodeURIComponent('测试')}&customerId=${X}`);
const qC = qp.body.items?.find((p) => p.id === C);
const qB = qp.body.items?.find((p) => p.id === B);
check('quick-price 单规格返回每基本单位价 10', Number(qC?.customerPrice?.lastSalePrice) === 10, JSON.stringify(qC?.customerPrice));
check('quick-price 多规格按规格返回且不串价', qB?.customerPrice === null && Number(qB?.variantCustomerPrices?.[v1.id]?.lastSalePrice) === 20 && Number(qB?.variantCustomerPrices?.[v2.id]?.lastSalePrice) === 25, JSON.stringify(qB?.variantCustomerPrices));
check('quick-price 历史最低/最高价按每基本单位折算', Number(qC?.historyMinPrice) === 10 && Number(qC?.historyMaxPrice) === 10, `${qC?.historyMinPrice}~${qC?.historyMaxPrice}`);
// v1.38.1 作废销售单后历史价回滚到最近剩余成交，并保留专属价
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '作废历史价验证商品', initialStock: 10, initialCost: 3, purchasePrice: 3, wholesalePrice: 5, retailPrice: 6 });
const VOID_PRICE_PRODUCT = r.body.product?.id;
await q("insert into customer_prices (id,customer_id,product_id,variant_key,custom_price,last_discount,updated_at) values ($1,$2,$3,'',99,100,now())", [`e2e_cp_${Date.now()}`, X, VOID_PRICE_PRODUCT]);
const vp1 = await u.call('POST', '/api/sales', { customerId: X, receivedAmount: 0, items: [{ productId: VOID_PRICE_PRODUCT, productName: '作废历史价验证商品', qty: 1, unitPrice: 8 }] });
const vp2 = await u.call('POST', '/api/sales', { customerId: X, receivedAmount: 0, items: [{ productId: VOID_PRICE_PRODUCT, productName: '作废历史价验证商品', qty: 1, unitPrice: 10 }] });
let voidPriceRow = (await q("select custom_price,last_sale_price,last_discount,min_sale_price,max_sale_price from customer_prices where customer_id=$1 and product_id=$2 and variant_key=''", [X, VOID_PRICE_PRODUCT]))[0];
check('v1.38.1 作废前历史价记录两次成交且保留专属价', vp1.status === 201 && vp2.status === 201 && Number(voidPriceRow?.last_sale_price) === 10 && Number(voidPriceRow?.min_sale_price) === 8 && Number(voidPriceRow?.max_sale_price) === 10 && Number(voidPriceRow?.custom_price) === 99, JSON.stringify(voidPriceRow));
let voidRes = await u.call('PATCH', `/api/sales/${vp2.body.order?.id}`, { action: 'void' });
voidPriceRow = (await q("select custom_price,last_sale_price,min_sale_price,max_sale_price from customer_prices where customer_id=$1 and product_id=$2 and variant_key=''", [X, VOID_PRICE_PRODUCT]))[0];
check('v1.38.1 作废最近单后恢复前一成交价', voidRes.status === 200 && Number(voidPriceRow?.last_sale_price) === 8 && Number(voidPriceRow?.min_sale_price) === 8 && Number(voidPriceRow?.max_sale_price) === 8 && Number(voidPriceRow?.custom_price) === 99, voidRes.status + ' ' + JSON.stringify(voidPriceRow));
voidRes = await u.call('PATCH', `/api/sales/${vp1.body.order?.id}`, { action: 'void' });
voidPriceRow = (await q("select custom_price,last_sale_price,last_discount,min_sale_price,max_sale_price from customer_prices where customer_id=$1 and product_id=$2 and variant_key=''", [X, VOID_PRICE_PRODUCT]))[0];
check('v1.38.1 无剩余成交时清空统计但保留专属价', voidRes.status === 200 && Number(voidPriceRow?.custom_price) === 99 && voidPriceRow?.last_sale_price == null && Number(voidPriceRow?.last_discount) === 100 && voidPriceRow?.min_sale_price == null && voidPriceRow?.max_sale_price == null, voidRes.status + ' ' + JSON.stringify(voidPriceRow));
// return
r = await u.call('POST', '/api/sales', { orderType: 'RETURN', customerId: X, receivedAmount: 0, items: [ { productId: A, productName: '测试螺丝A', qty: 1, unitPrice: 10 } ] });
console.log('return', r.status, r.body.error || '');
// walk-in
const walk = (await q("select id from customers where is_default_walk_in"))[0];
r = await u.call('POST', '/api/sales', { customerId: walk.id, receivedAmount: 0, accountId: acc.id, items: [ { productId: A, productName: '测试螺丝A', qty: 1, unitPrice: 10 } ] });
check('零售客户强制全款', r.status === 201 && Number(r.body.order?.unpaidAmount) === 0, r.status + ' ' + (r.body.error || r.body.order?.unpaidAmount));
// negative stock
r = await u.call('POST', '/api/sales', { customerId: X, items: [ { productId: B, variantId: v2.id, productName: '测试灯B', qty: 6, unitPrice: 25 } ] });
check('禁止负库存时超卖被拒', r.status === 400, r.body.error || r.status);
// concurrency: 12 parallel sales of v2 qty1（并发前库存由前面的用例决定，读出来作为期望成功数）
const v2Before = Number((await q("select stock_qty from product_variants where id=$1", [v2.id]))[0].stock_qty);
const res = await Promise.all(Array.from({ length: 12 }, () => u.call('POST', '/api/sales', { customerId: X, items: [ { productId: B, variantId: v2.id, productName: '测试灯B', qty: 1, unitPrice: 25 } ] })));
const okN = res.filter((x) => x.status === 201).length;
const v2s = (await q("select stock_qty from product_variants where id=$1", [v2.id]))[0].stock_qty;
check(`并发 12 单抢 ${v2Before} 件库存: 成功=${v2Before} 且库存=0`, okN === v2Before && Number(v2s) === 0, `成功${okN} 库存${v2s} 失败原因:${[...new Set(res.filter(x=>x.status!==201).map(x=>x.body.error))].join('|')}`);
const dup = await q("select order_no, count(*) from sales_orders group by 1 having count(*)>1");
check('单号无重复', dup.length === 0);
// invariants
const inv = await q(`select p.id as name, p.stock_qty, coalesce((select sum(change_qty) from inventory_logs l where l.product_id=p.id),0) + 0 logsum, p.initial_stock from products p`);
for (const p of inv) check(`库存=流水合计 ${p.name}`, Number(p.stock_qty) === Number(p.logsum) , `stock=${p.stock_qty} logs=${p.logsum} initial=${p.initial_stock}`);
const fa = await q(`select a.name, a.balance, 0 as initial_balance, coalesce((select sum(case when direction='IN' then amount else -amount end) from fund_flows f where f.account_id=a.id and f.status<>'VOIDED'),0) flows from fund_accounts a`);
for (const a of fa) check(`账户余额=期初+流水 ${a.name}`, Number(a.balance) === Number(a.initial_balance || 0) + Number(a.flows), JSON.stringify(a));
// v1.37 期初欠款单
r = await u.call('POST', '/api/customers', { name: '期初客户Y', debtBalance: 100 });
const Y = r.body.customer?.id;
r = await u.call('POST', '/api/customers', { name: '预收客户Z', debtBalance: -30 });
const Z = r.body.customer?.id;
const ops = await q("select customer_id, amount, doc_no from customer_opening_debts order by amount");
check('v1.37 新建客户生成期初欠款单（含负数预收）', ops.length === 2 && Number(ops[0].amount) === -30 && Number(ops[1].amount) === 100 && /^QCQ\d{12}$/.test(ops[1].doc_no), JSON.stringify(ops));
// 模拟 v1.36 遗留：无单据支撑的欠款
r = await u.call('POST', '/api/customers', { name: '遗留客户W' });
const W = r.body.customer?.id;
await q("update customers set debt_balance=50 where id=$1", [W]);
const dry = await u.call('POST', '/api/customers/recalc-debt?dryRun=1');
const dryIds = (dry.body.changes || []).map((c) => c.id);
check('v1.37 校准预览只列出无单据支撑的 W（50→0），不动 Y/Z/X', dry.status === 200 && dryIds.length === 1 && dryIds[0] === W && Number(dry.body.changes[0].after) === 0, JSON.stringify(dry.body));
const wBefore = (await q("select debt_balance from customers where id=$1", [W]))[0].debt_balance;
check('预览不写库', Number(wBefore) === 50, wBefore);
// 收款冲抵期初欠款：Y 直接收 40（不指定单据）
r = await u.call('POST', `/api/customers/${Y}/collect`, { accountId: acc.id, amount: 40 });
console.log('collect Y', r.status, r.body.error || '');
cx = (await q("select debt_balance from customers where id=$1", [X]))[0];
const unpaid2 = (await q("select sum(case when order_type='SALE' then unpaid_amount when order_type='RETURN' then -unpaid_amount else 0 end) s from sales_orders where customer_id=$1 and status='COMPLETED'", [X]))[0].s;
console.log('最终 客户欠款', cx.debt_balance, '单据口径', unpaid2);
r = await u.call('POST', '/api/customers/recalc-debt');
const after = Object.fromEntries((await q("select id, debt_balance from customers where id = any($1)", [[X, Y, Z, W]])).map((row) => [row.id, Number(row.debt_balance)]));
check('一键校准后 X 欠款 = 单据口径', after[X] === Number(cx.debt_balance), JSON.stringify(after));
check('一键校准后 Y = 期初100 − 收款40 = 60（期初欠款不再被抹掉）', after[Y] === 60, after[Y]);
check('一键校准后 Z = −30（期初预收保留）', after[Z] === -30, after[Z]);
check('一键校准后 W = 0（无单据支撑的欠款被清除）', after[W] === 0, after[W]);
// 对账单含期初欠款单
const today = new Date(Date.now() + 8 * 3600e3).toISOString().slice(0, 10);
const rec = await u.call('GET', `/api/finance/reconciliation?partyId=${Y}&dateFrom=${today}&dateTo=${today}`);
check('对账单列出期初欠款单且累计=60', rec.body.entries?.some((e) => e.docType === '期初欠款单' && e.debtDelta === 100) && Number(rec.body.party?.cumulativeDebt) === 60, JSON.stringify(rec.body.party));
// 排序走缓存
const sortName = await u.call('GET', '/api/products?sortBy=name&sortDir=asc&pageSize=50');
const names = (sortName.body.items || []).map((p) => p.name);
const coll = new Intl.Collator('zh-CN', { numeric: true, sensitivity: 'base' });
check('商品按名称排序正确', names.length >= 3 && names.every((n, i) => i === 0 || coll.compare(names[i - 1], n) <= 0), names.join(','));
const sortStock = await u.call('GET', '/api/products?sortBy=stockQty&sortDir=desc&pageSize=50');
const stocks = (sortStock.body.items || []).map((p) => Number(p.stockQty));
check('商品按库存 SQL 排序正确', stocks.every((n, i) => i === 0 || stocks[i - 1] >= n), stocks.join(','));
const sc = await u.call('GET', '/api/customers?sortBy=name&sortDir=desc&pageSize=50');
const cnames = (sc.body.items || []).map((c) => c.name);
check('客户按名称倒序正确', cnames.length >= 4 && cnames.every((n, i) => i === 0 || coll.compare(cnames[i - 1], n) >= 0), cnames.join(','));
const ss = await u.call('GET', '/api/sales?sortBy=customerName&sortDir=asc&pageSize=100');
const snames = (ss.body.items || []).map((o) => o.customerName);
check('销售单按客户名排序正确且总数一致', snames.length === Number(ss.body.total) && snames.every((n, i) => i === 0 || coll.compare(snames[i - 1], n) <= 0), snames.slice(0, 5).join(',') + ` total=${ss.body.total}`);
// v1.38 条码并发：8 个请求同时建档，都用同一个规格条码，只能成功 1 个
const bc = '69' + String(Date.now()).slice(-11);
const conc = await Promise.all(Array.from({ length: 8 }, (_, i) => u.call('POST', '/api/products', { primaryUnit: '件', name: `并发条码商品${i}`, hasMultiSpec: true, variants: [{ specName: '标准', barcode: bc, initialStock: 0, purchasePrice: 1, wholesalePrice: 2 }] })));
const concOk = conc.filter((x) => x.status === 201).length;
check('v1.38 并发建档同一规格条码只成功 1 个', concOk === 1 && conc.filter((x) => x.status === 409).length === 7, conc.map((x) => x.status).join(','));
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: '单位条码冲突商品', multiUnits: [{ unit: '箱', rate: 10, barcode: bc }] });
check('v1.38 多单位条码与已有规格条码冲突被拒', r.status === 409 && String(r.body.error).includes(bc), r.status + ' ' + r.body.error);
// 编辑时把主条码改成别人的规格条码
r = await u.call('PATCH', `/api/products/${A}`, { barcode: bc });
check('v1.38 改商品主条码为他人规格条码被拒', r.status === 409, r.status + ' ' + r.body.error);
// v1.38.1 开单联想跳过全局历史价聚合；查价弹窗仍保留完整统计
const full = await u.call('GET', `/api/products?q=${encodeURIComponent('测试')}&pageSize=15`);
const fullPrice = await u.call('GET', `/api/products/quick-price?q=${encodeURIComponent('测试')}&customerId=${X}&limit=15`);
const lite = await u.call('GET', `/api/products/quick-price?q=${encodeURIComponent('测试')}&customerId=${X}&limit=15&mode=suggest`);
const fullPriceBytes = Buffer.byteLength(JSON.stringify(fullPrice.body.items || []));
const liteBytes = Buffer.byteLength(JSON.stringify(lite.body.items || []));
console.log('INFO 响应体积 商品列表', JSON.stringify(full.body.items).length, '字节；完整查价', fullPriceBytes, '字节；开单轻量联想', liteBytes, '字节');
check('v1.38.1 开单联想不返回全局历史价/警戒库存/非必需字段', (lite.body.items || []).every((p) => !('historyMinPrice' in p) && !('historyMaxPrice' in p) && !('minStock' in p) && !('updatedAt' in p) && !('remark' in p) && !('images' in p) && !('pinyin' in p)), Object.keys(lite.body.items?.[0] || {}).join(','));
check('v1.38.1 快速查价弹窗完整模式仍返回最低最高价和库存警戒值', (fullPrice.body.items || []).every((p) => 'historyMinPrice' in p && 'historyMaxPrice' in p && 'minStock' in p));
check('v1.38.1 客户联想保留该客户的历史价数据', Number(lite.body.items?.find((p) => p.id === C)?.customerPrice?.lastSalePrice) === 10 && Number(lite.body.items?.find((p) => p.id === C)?.customerPrice?.minSalePrice) === 10, JSON.stringify(lite.body.items?.find((p) => p.id === C)?.customerPrice));
check('v1.38.1 开单联想响应体小于完整查价响应', liteBytes < fullPriceBytes, `${liteBytes} < ${fullPriceBytes}`);
// 主单位、多单位条码写入前去空白；查重兼容数据库中已有空白包裹的旧数据
const barcodeSuffix = Date.now();
const normMain = `NORM-MAIN-${barcodeSuffix}`;
const normUnit = `NORM-UNIT-${barcodeSuffix}`;
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: `条码规范化验证${barcodeSuffix}`, barcode: `  ${normMain}  `, multiUnits: [{ unit: '箱', rate: 12, barcode: ` ${normUnit} ` }] });
const normProductId = r.body.product?.id;
let normalizedBarcodeRow = (await q("select barcode,multi_units from products where id=$1", [normProductId]))[0];
check('v1.38.1 新建时规范化主条码和多单位条码', r.status === 201 && normalizedBarcodeRow?.barcode === normMain && normalizedBarcodeRow?.multi_units?.[0]?.barcode === normUnit, JSON.stringify(normalizedBarcodeRow));
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: `空白条码冲突验证${barcodeSuffix}`, barcode: ` ${normMain} ` });
check('v1.38.1 修剪后相同主条码被拒', r.status === 409, r.status + ' ' + r.body.error);
r = await u.call('PATCH', `/api/products/${normProductId}`, { barcode: ` PATCH-MAIN-${barcodeSuffix} `, multiUnits: [{ unit: '箱', rate: 12, barcode: ` PATCH-UNIT-${barcodeSuffix} ` }] });
normalizedBarcodeRow = (await q("select barcode,multi_units from products where id=$1", [normProductId]))[0];
check('v1.38.1 编辑时规范化主条码和多单位条码', r.status === 200 && normalizedBarcodeRow?.barcode === `PATCH-MAIN-${barcodeSuffix}` && normalizedBarcodeRow?.multi_units?.[0]?.barcode === `PATCH-UNIT-${barcodeSuffix}`, r.status + ' ' + JSON.stringify(normalizedBarcodeRow));
const legacyMain = `LEGACY-MAIN-${barcodeSuffix}`;
await q("update products set barcode=$1 where id=$2", [`  ${legacyMain}  `, normProductId]);
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: `旧主条码冲突${barcodeSuffix}`, barcode: legacyMain });
check('v1.38.1 查重兼容旧主条码首尾空白', r.status === 409, r.status + ' ' + r.body.error);
const legacyUnit = `LEGACY-UNIT-${barcodeSuffix}`;
await q("update products set multi_units=$1::jsonb where id=$2", [JSON.stringify([{ unit: '箱', rate: 12, barcode: ` ${legacyUnit} ` }]), normProductId]);
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: `旧辅单位条码冲突${barcodeSuffix}`, multiUnits: [{ unit: '件箱', rate: 12, barcode: legacyUnit }] });
check('v1.38.1 查重兼容旧JSON辅单位条码首尾空白', r.status === 409, r.status + ' ' + r.body.error);
const selfDuplicate = `SELF-DUP-${barcodeSuffix}`;
r = await u.call('POST', '/api/products', { primaryUnit: '件', name: `商品内条码重复${barcodeSuffix}`, barcode: ` ${selfDuplicate} `, multiUnits: [{ unit: '箱', rate: 12, barcode: selfDuplicate }] });
check('v1.38.1 同商品主条码与单位条码规范化后重复被拒', r.status === 409, r.status + ' ' + r.body.error);
// 真实Excel上传验证：导入写入条码规范化，且多规格父成本使用加权口径
const importSuffix = Date.now();
const singleImportName = `导入条码规范化-${importSuffix}`;
const multiImportName = `导入多规格成本-${importSuffix}`;
const importHeaders = ['商品名称', '型号', '规格', '多规格名称', '规格值', '条形码（主单位）', '条形码（辅单位）', '主单位', '辅单位', '换算率', '进货价（主单位）', '批发价（主单位）', '零售价（主单位）', '当前库存', '当前成本'];
const makeSingleImportRow = (barcode) => [singleImportName, 'IMP-SKU', '标准', '', '', barcode, `  IMP-SUB-${importSuffix}  `, '个', '箱', 12, 4, 8, 10, 10, 4];
const makeMultiImportRow = (spec, cost) => [multiImportName, '', '', '规格', spec, '', '', '件', '', '', cost, cost + 3, cost + 5, 10, cost];
async function postProductImport(rows, mode = 'skip') {
  const workbook = new ExcelJS.Workbook();
  const worksheet = workbook.addWorksheet('商品导入模板');
  worksheet.addRow(importHeaders);
  rows.forEach((row) => worksheet.addRow(row));
  const bytes = Buffer.from(await workbook.xlsx.writeBuffer());
  const form = new FormData();
  form.append('file', new Blob([bytes]), 'products.xlsx');
  form.append('mode', mode);
  const headers = { origin: BASE, cookie: [...u.jar].map(([key, value]) => `${key}=${value}`).join('; ') };
  const response = await fetch(`${BASE}/api/products/import`, { method: 'POST', headers, body: form });
  return { status: response.status, body: await response.json() };
}
let importResult = await postProductImport([
  makeSingleImportRow(`  IMP-MAIN-${importSuffix}  `),
  makeMultiImportRow('A', 2),
  makeMultiImportRow('B', 10),
]);
check('v1.38.1 商品Excel导入成功创建单品与多规格商品', importResult.status === 200 && importResult.body.created === 2 && importResult.body.createdVariants === 2, importResult.status + ' ' + JSON.stringify(importResult.body));
const importedProducts = await u.call('GET', '/api/products?page=1&pageSize=100&sortBy=updatedAt&sortDir=desc');
const importedSingle = (importedProducts.body.items || []).find((product) => product.name === singleImportName);
const importedMulti = (importedProducts.body.items || []).find((product) => product.name === multiImportName);
const importedSingleRow = importedSingle ? (await q("select barcode,multi_units from products where id=$1", [importedSingle.id]))[0] : null;
check('v1.38.1 Excel导入主/辅单位条码保存前已去除空白', importedSingleRow?.barcode === `IMP-MAIN-${importSuffix}` && importedSingleRow?.multi_units?.[0]?.barcode === `IMP-SUB-${importSuffix}`, JSON.stringify(importedSingleRow));
const importedMultiRow = importedMulti ? (await q("select stock_qty,cost_price from products where id=$1", [importedMulti.id]))[0] : null;
check('v1.38.1 Excel新建多规格父成本按库存加权=6', Number(importedMultiRow?.stock_qty) === 20 && Number(importedMultiRow?.cost_price) === 6, JSON.stringify(importedMultiRow));
importResult = await postProductImport([[`导入重复条码-${importSuffix}`, '', '', '', '', `IMP-MAIN-${importSuffix}`, '', '个', '', '', 4, 8, 10, 0, 4]]);
check('v1.38.1 Excel导入条码与现存商品冲突时拒绝整批', importResult.status === 409, importResult.status + ' ' + JSON.stringify(importResult.body));
importResult = await postProductImport([makeMultiImportRow('A', 2), makeMultiImportRow('B', 14)], 'update');
const importedMultiUpdated = importedMulti ? (await q("select stock_qty,cost_price from products where id=$1", [importedMulti.id]))[0] : null;
check('v1.38.1 Excel更新多规格成本后按现存库存重算父成本=8', importResult.status === 200 && Number(importedMultiUpdated?.stock_qty) === 20 && Number(importedMultiUpdated?.cost_price) === 8, importResult.status + ' ' + JSON.stringify(importedMultiUpdated));

// v1.51.4：真实 Excel 上传按租户负库存开关完整验证创建、覆盖更新与库存流水。
const stockImportSuffix = Date.now();
const stockSingleName = `导入库存单品-${stockImportSuffix}`;
const stockMultiName = `导入库存多规格-${stockImportSuffix}`;
const stockSingleRow = (name, qty) => [name, '', '标准', '', '', '', '', '件', '', '', 5, 8, 10, qty, 5];
const stockMultiRow = (name, spec, qty) => [name, '', '', '颜色', spec, '', '', '件', '', '', 5, 8, 10, qty, 5];
const getImportedProduct = async (name) => {
  const response = await u.call('GET', `/api/products?q=${encodeURIComponent(name)}&pageSize=20`);
  const product = (response.body.items || []).find((item) => item.name === name);
  if (!product) return null;
  const detail = await u.call('GET', `/api/products/${product.id}`);
  const row = (await q('select id,stock_qty,initial_stock from products where id=$1', [product.id]))[0];
  return row ? { ...row, variants: detail.body.product?.variants || [] } : null;
};
const getImportLogs = async (productId) => q('select variant_id,change_qty,before_qty,after_qty,biz_type from inventory_logs where product_id=$1 order by created_at,id', [productId]);

await q('update system_settings set allow_negative_stock=false where id=1');
importResult = await postProductImport([stockSingleRow(stockSingleName, -3)]);
check('v1.51.4 关闭负库存时 Excel 新建单规格负库存被拒且未建档', importResult.status === 400 && /库存不能为负数/.test(importResult.body?.error || '') && !(await getImportedProduct(stockSingleName)), importResult.status + ' ' + (importResult.body?.error || ''));
importResult = await postProductImport([stockMultiRow(stockMultiName, '红', -2), stockMultiRow(stockMultiName, '蓝', 4)]);
check('v1.51.4 关闭负库存时 Excel 新建多规格含负数被拒且未建档', importResult.status === 400 && /库存不能为负数/.test(importResult.body?.error || '') && !(await getImportedProduct(stockMultiName)), importResult.status + ' ' + (importResult.body?.error || ''));

importResult = await postProductImport([stockSingleRow(stockSingleName, 6), stockMultiRow(stockMultiName, '红', 5), stockMultiRow(stockMultiName, '蓝', 8)]);
let stockSingle = await getImportedProduct(stockSingleName);
let stockMulti = await getImportedProduct(stockMultiName);
check('v1.51.4 Excel 在关闭负库存时仍可创建单品与多规格正库存基线', importResult.status === 200 && Number(stockSingle?.stock_qty) === 6 && Number(stockMulti?.stock_qty) === 13, importResult.status + ' ' + JSON.stringify({ single: stockSingle?.stock_qty, multi: stockMulti?.stock_qty }));
const stockSingleLogsInitial = stockSingle ? await getImportLogs(stockSingle.id) : [];
const stockMultiLogsInitial = stockMulti ? await getImportLogs(stockMulti.id) : [];
check('v1.51.4 Excel 新建库存流水记录真实 INIT 数量（单品与各规格）', stockSingleLogsInitial.length === 1 && stockSingleLogsInitial[0].biz_type === 'INIT' && Number(stockSingleLogsInitial[0].change_qty) === 6 && Number(stockSingleLogsInitial[0].before_qty) === 0 && Number(stockSingleLogsInitial[0].after_qty) === 6 && stockMultiLogsInitial.length === 2 && stockMultiLogsInitial.every((log) => log.biz_type === 'INIT' && Number(log.before_qty) === 0 && Number(log.after_qty) === Number(log.change_qty)) && stockMultiLogsInitial.some((log) => Number(log.change_qty) === 5) && stockMultiLogsInitial.some((log) => Number(log.change_qty) === 8), JSON.stringify({ single: stockSingleLogsInitial, multi: stockMultiLogsInitial }));

const beforeRejectedSingleLogs = stockSingle ? (await getImportLogs(stockSingle.id)).length : -1;
importResult = await postProductImport([stockSingleRow(stockSingleName, -9)], 'update');
stockSingle = await getImportedProduct(stockSingleName);
check('v1.51.4 关闭负库存时 Excel 覆盖更新单品负库存被拒且库存与流水不变', importResult.status === 400 && Number(stockSingle?.stock_qty) === 6 && (await getImportLogs(stockSingle.id)).length === beforeRejectedSingleLogs, importResult.status + ' ' + JSON.stringify(stockSingle));
const beforeRejectedMultiLogs = stockMulti ? (await getImportLogs(stockMulti.id)).length : -1;
importResult = await postProductImport([stockSingleRow(stockSingleName, 99), stockMultiRow(stockMultiName, '红', -1), stockMultiRow(stockMultiName, '蓝', 9)], 'update');
stockSingle = await getImportedProduct(stockSingleName);
stockMulti = await getImportedProduct(stockMultiName);
check('v1.51.4 关闭负库存时多规格覆盖更新负数使整批拒绝，其他行不写入', importResult.status === 400 && Number(stockSingle?.stock_qty) === 6 && Number(stockMulti?.stock_qty) === 13 && (await getImportLogs(stockMulti.id)).length === beforeRejectedMultiLogs, importResult.status + ' ' + JSON.stringify({ single: stockSingle?.stock_qty, multi: stockMulti?.stock_qty, error: importResult.body?.error }));

await q('update system_settings set allow_negative_stock=true where id=1');
const allowedSingleName = `导入负库存单品-${stockImportSuffix}`;
const allowedMultiName = `导入负库存多规格-${stockImportSuffix}`;
importResult = await postProductImport([stockSingleRow(allowedSingleName, -3)]);
let allowedSingle = await getImportedProduct(allowedSingleName);
const allowedSingleLogsInit = allowedSingle ? await getImportLogs(allowedSingle.id) : [];
check('v1.51.4 开启负库存时 Excel 新建单规格可保存负数且 INIT 流水为 -3', importResult.status === 200 && Number(allowedSingle?.stock_qty) === -3 && allowedSingleLogsInit.length === 1 && allowedSingleLogsInit[0].biz_type === 'INIT' && Number(allowedSingleLogsInit[0].change_qty) === -3 && Number(allowedSingleLogsInit[0].before_qty) === 0 && Number(allowedSingleLogsInit[0].after_qty) === -3, importResult.status + ' ' + JSON.stringify({ product: allowedSingle, logs: allowedSingleLogsInit }));
importResult = await postProductImport([stockMultiRow(allowedMultiName, '红', -2), stockMultiRow(allowedMultiName, '蓝', 4)]);
let allowedMulti = await getImportedProduct(allowedMultiName);
let allowedMultiVariants = allowedMulti ? await q('select id,stock_qty from product_variants where product_id=$1 order by sort_order', [allowedMulti.id]) : [];
const allowedMultiLogsInit = allowedMulti ? await getImportLogs(allowedMulti.id) : [];
const allowedMultiVariantId = (specName) => allowedMulti?.variants.find((variant) => variant.specName === specName)?.id;
const allowedVariantRow = (specName) => allowedMultiVariants.find((variant) => variant.id === allowedMultiVariantId(specName));
check('v1.51.4 开启负库存时 Excel 新建多规格可分别保存负/正数并记真实 INIT 流水', importResult.status === 200 && Number(allowedMulti?.stock_qty) === 2 && allowedMultiVariants.length === 2 && Number(allowedVariantRow('红')?.stock_qty) === -2 && Number(allowedVariantRow('蓝')?.stock_qty) === 4 && allowedMultiLogsInit.length === 2 && allowedMultiLogsInit.every((log) => log.biz_type === 'INIT' && Number(log.before_qty) === 0 && Number(log.after_qty) === Number(log.change_qty)) && allowedMultiLogsInit.some((log) => Number(log.change_qty) === -2) && allowedMultiLogsInit.some((log) => Number(log.change_qty) === 4), importResult.status + ' ' + JSON.stringify({ product: allowedMulti, variants: allowedMultiVariants, logs: allowedMultiLogsInit }));

importResult = await postProductImport([stockSingleRow(allowedSingleName, -8)], 'update');
allowedSingle = await getImportedProduct(allowedSingleName);
const allowedSingleLogsUpdate = allowedSingle ? await getImportLogs(allowedSingle.id) : [];
const singleAdjustment = allowedSingleLogsUpdate.find((log) => log.biz_type === 'STOCKTAKE');
check('v1.51.4 开启负库存时 Excel 覆盖更新单品记录实际调整量 -5', importResult.status === 200 && Number(allowedSingle?.stock_qty) === -8 && Number(singleAdjustment?.change_qty) === -5 && Number(singleAdjustment?.before_qty) === -3 && Number(singleAdjustment?.after_qty) === -8, importResult.status + ' ' + JSON.stringify({ product: allowedSingle, adjustment: singleAdjustment }));
importResult = await postProductImport([stockMultiRow(allowedMultiName, '红', -5), stockMultiRow(allowedMultiName, '蓝', -1), stockMultiRow(allowedMultiName, '绿', -3)], 'update');
allowedMulti = await getImportedProduct(allowedMultiName);
allowedMultiVariants = allowedMulti ? await q('select id,stock_qty from product_variants where product_id=$1 order by sort_order', [allowedMulti.id]) : [];
const allowedMultiLogsUpdate = allowedMulti ? await getImportLogs(allowedMulti.id) : [];
const redVariantRow = allowedVariantRow('红');
const blueVariantRow = allowedVariantRow('蓝');
const greenVariantRow = allowedVariantRow('绿');
const redAdjustment = allowedMultiLogsUpdate.find((log) => log.biz_type === 'STOCKTAKE' && log.variant_id === redVariantRow?.id);
const blueAdjustment = allowedMultiLogsUpdate.find((log) => log.biz_type === 'STOCKTAKE' && log.variant_id === blueVariantRow?.id);
const greenOpening = allowedMultiLogsUpdate.find((log) => log.biz_type === 'INIT' && log.variant_id === greenVariantRow?.id);
check('v1.51.4 开启负库存时多规格覆盖更新记实际 STOCKTAKE，新增规格记 INIT', importResult.status === 200 && Number(allowedMulti?.stock_qty) === -9 && Number(redVariantRow?.stock_qty) === -5 && Number(blueVariantRow?.stock_qty) === -1 && Number(greenVariantRow?.stock_qty) === -3 && Number(redAdjustment?.change_qty) === -3 && Number(redAdjustment?.before_qty) === -2 && Number(redAdjustment?.after_qty) === -5 && Number(blueAdjustment?.change_qty) === -5 && Number(blueAdjustment?.before_qty) === 4 && Number(blueAdjustment?.after_qty) === -1 && Number(greenOpening?.change_qty) === -3 && Number(greenOpening?.before_qty) === 0 && Number(greenOpening?.after_qty) === -3, importResult.status + ' ' + JSON.stringify({ product: allowedMulti, variants: allowedMultiVariants, redAdjustment, blueAdjustment, greenOpening }));

const DECRYPTION_ERROR_MARKER = '[JH-ERP 加密数据异常：密钥不匹配或密文损坏，无法解密]';
const damagedCiphertext = 'enc:v1:e2e-corrupt-no-leak';
const [tenantAdmin] = await q('select id from users where username=$1', [TENANT_ADMIN_USERNAME]);
// 损坏检查前保存三处夹具的原始（库内）值，检查结束后必须原样恢复，
// 否则同租户续跑 e2e-templates / e2e-import 会被污染数据误伤（v1.51.9 修复）。
const [origCustomerRow] = await q('select name from customers where id=$1', [X]);
const [origAdminRow] = await q('select name, totp_enabled, totp_secret from users where id=$1', [tenantAdmin.id]);
await q('update customers set name=$1 where id=$2', [damagedCiphertext, X]);
const damagedCustomerList = await u.call('GET', '/api/customers?page=1&pageSize=100');
const damagedCustomer = (damagedCustomerList.body.items || []).find((item) => item.id === X);
check('损坏单个客户密文字段后客户列表仍返回 200 且标记异常值', damagedCustomerList.status === 200 && damagedCustomer?.name === DECRYPTION_ERROR_MARKER, damagedCustomerList.status + ' ' + String(damagedCustomer?.name || 'missing'));
check('客户列表错误标记不泄露原始损坏密文', !JSON.stringify(damagedCustomerList.body).includes(damagedCiphertext));

await q('update users set name=$1 where id=$2', [damagedCiphertext, tenantAdmin.id]);
const damagedNameSession = session();
const damagedNameLogin = await damagedNameSession.call('POST', '/api/auth/login', {
  account: ACC, username: TENANT_ADMIN_USERNAME, password: TENANT_ADMIN_PASSWORD,
});
check('仅用户名显示名密文损坏时有效密码登录仍成功并显示异常标记', damagedNameLogin.status === 200 && damagedNameLogin.body.user?.name === DECRYPTION_ERROR_MARKER, damagedNameLogin.status + ' ' + String(damagedNameLogin.body?.error || damagedNameLogin.body?.user?.name || ''));
check('登录响应不泄露损坏用户名密文', !JSON.stringify(damagedNameLogin.body).includes(damagedCiphertext));
const damagedNameAuthMe = await damagedNameSession.call('GET', '/api/auth/me');
check('损坏普通显示字段后当前会话读取仍成功', damagedNameAuthMe.status === 200 && damagedNameAuthMe.body.user?.name === DECRYPTION_ERROR_MARKER, damagedNameAuthMe.status + ' ' + String(damagedNameAuthMe.body?.error || ''));

await q('update users set totp_enabled=true, totp_secret=$1 where id=$2', [damagedCiphertext, tenantAdmin.id]);
const damagedTotpSession = session();
const damagedTotpLogin = await damagedTotpSession.call('POST', '/api/auth/login', {
  account: ACC, username: TENANT_ADMIN_USERNAME, password: TENANT_ADMIN_PASSWORD,
});
check('启用中的 TOTP 密钥损坏时明确拒绝登录且不签发会话', damagedTotpLogin.status === 401 && damagedTotpLogin.body?.requireTotp === true && /密钥数据损坏/.test(damagedTotpLogin.body?.error || '') && damagedTotpSession.jar.size === 0, damagedTotpLogin.status + ' ' + String(damagedTotpLogin.body?.error || ''));

// 恢复损坏夹具（走与污染相同的 DB 直连通道写回原始值），保证本套件对同租户后续套件零污染。
await q('update customers set name=$1 where id=$2', [origCustomerRow.name, X]);
await q('update users set name=$1, totp_enabled=$2, totp_secret=$3 where id=$4', [origAdminRow.name, origAdminRow.totp_enabled, origAdminRow.totp_secret, tenantAdmin.id]);
const restoredSession = session();
const restoredLogin = await restoredSession.call('POST', '/api/auth/login', {
  account: ACC, username: TENANT_ADMIN_USERNAME, password: TENANT_ADMIN_PASSWORD,
});
const restoredList = await restoredSession.call('GET', '/api/customers?page=1&pageSize=100');
const restoredCustomer = (restoredList.body.items || []).find((item) => item.id === X);
check('损坏检查后夹具已恢复：客户名还原且管理员可正常登录', restoredLogin.status === 200 && restoredCustomer?.name === '客户X' && !JSON.stringify(restoredList.body).includes(DECRYPTION_ERROR_MARKER), restoredLogin.status + ' ' + String(restoredCustomer?.name || 'missing'));

await c.end();
