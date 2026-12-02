// v2.0.10：仅在一次性/可丢弃数据库上运行；通过真实 HTTP API + PostgreSQL 验证采购库存快照、改单、后续流水保护和作废恢复。
// 用法：E2E_ADMIN_PASSWORD=... TEST_DATABASE_URL=... E2E_BASE=http://127.0.0.1:3000 node scripts/e2e/e2e-purchase-inventory-history.mjs
import { BASE, check, session, tenantDb } from './lib.mjs';

const ADMIN_PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const ACCOUNT = process.env.E2E_ACCOUNT || 'jiaheng';
if (!ADMIN_PASSWORD || !process.env.TEST_DATABASE_URL) {
  console.error('需要 E2E_ADMIN_PASSWORD 和 TEST_DATABASE_URL；请仅连接一次性/可丢弃的测试数据库。');
  process.exit(2);
}

function ensure(label, condition, extra = '') {
  check(label, condition, extra);
  if (!condition) throw new Error(`E2E failed: ${label} ${extra}`);
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
const closeEnough = (actual, expected, tolerance = 0.00011) =>
  Number.isFinite(Number(actual)) && Math.abs(Number(actual) - expected) <= tolerance;

const api = session();
let result = await api.call('POST', '/api/auth/login', {
  account: ACCOUNT,
  username: 'admin',
  password: ADMIN_PASSWORD,
});
ensure('合成管理员通过真实登录 API 建立会话', result.status === 200 && api.jar.has('erp_session'), `${result.status} ${result.body?.error || ''}`);

const suffix = Date.now().toString(36).slice(-8);
result = await api.call('POST', '/api/suppliers', { name: `合成库存供应商-${suffix}` });
const supplierId = result.body?.supplier?.id;
ensure('通过供应商 API 新建合成供应商', result.status === 201 && Boolean(supplierId), `${result.status} ${result.body?.error || ''}`);

result = await api.call('POST', '/api/products', {
  name: `合成库存商品-${suffix}`,
  spec: '标准规格',
  skuCode: `E2E-${suffix}`,
  brand: '合成测试',
  primaryUnit: '件',
  purchasePrice: 9,
  initialStock: 10,
  initialCost: 8,
  retailPrice: 20,
  wholesalePrice: 15,
});
const productId = result.body?.product?.id;
ensure('通过商品 API 新建带期初库存和成本的合成商品', result.status === 201 && Boolean(productId), `${result.status} ${result.body?.error || ''}`);

const client = await tenantDb(ACCOUNT);
try {
  const getStock = async () => {
    const { rows } = await client.query(
      'SELECT stock_qty::float8 AS qty, cost_price::float8 AS cost, purchase_price::float8 AS purchase_price FROM products WHERE id = $1',
      [productId],
    );
    return rows[0];
  };
  const getSnapshot = async (orderId) => {
    const { rows } = await client.query(
      'SELECT inventory_qty_before::float8 AS qty, stock_cost_before::float8 AS cost, purchase_price_before::float8 AS purchase_price FROM purchase_order_items WHERE order_id = $1 ORDER BY line_no LIMIT 1',
      [orderId],
    );
    return rows[0];
  };
  const item = (unitPrice, qty = 5) => ({ productId, productName: `合成库存商品-${suffix}`, spec: '标准规格', skuCode: `E2E-${suffix}`, unit: '件', unitRate: 1, qty, unitPrice });
  const purchaseBody = (unitPrice, qty = 5) => ({ supplierId, paidAmount: 0, items: [item(unitPrice, qty)] });

  result = await api.call('POST', '/api/purchases', purchaseBody(12));
  const firstOrder = result.body?.order;
  ensure('新建采购单成功并完成入库', result.status === 201 && Boolean(firstOrder?.id), `${result.status} ${result.body?.error || ''}`);
  let snapshot = await getSnapshot(firstOrder.id);
  ensure('新采购明细保存精确的入库前库存/成本/采购价快照', closeEnough(snapshot?.qty, 10) && closeEnough(snapshot?.cost, 8) && closeEnough(snapshot?.purchase_price, 9), JSON.stringify(snapshot));
  let stock = await getStock();
  ensure('新建采购后库存与移动加权成本正确', closeEnough(stock?.qty, 15) && closeEnough(stock?.cost, 9.3333) && closeEnough(stock?.purchase_price, 12), JSON.stringify(stock));

  result = await api.call('PUT', `/api/purchases/${firstOrder.id}`, {
    ...purchaseBody(16),
    expectedUpdatedAt: firstOrder.updatedAt,
  });
  const editedOrder = result.body?.order;
  ensure('无后续库存流水时改单成功', result.status === 200 && Boolean(editedOrder?.id), `${result.status} ${result.body?.error || ''}`);
  snapshot = await getSnapshot(firstOrder.id);
  ensure('改单重建明细时刷新入库前成本快照', closeEnough(snapshot?.qty, 10) && closeEnough(snapshot?.cost, 8) && closeEnough(snapshot?.purchase_price, 9), JSON.stringify(snapshot));
  const afterEdit = await getStock();
  ensure('改单恢复并重新计算库存、加权成本和采购价', closeEnough(afterEdit?.qty, 15) && closeEnough(afterEdit?.cost, 10.6667) && closeEnough(afterEdit?.purchase_price, 16), JSON.stringify(afterEdit));

  await wait(30);
  result = await api.call('POST', '/api/purchases', purchaseBody(20, 1));
  const laterOrder = result.body?.order;
  ensure('同一商品建立后续采购库存流水', result.status === 201 && Boolean(laterOrder?.id), `${result.status} ${result.body?.error || ''}`);
  const afterLaterPurchase = await getStock();

  result = await api.call('PUT', `/api/purchases/${firstOrder.id}`, {
    ...purchaseBody(18),
    expectedUpdatedAt: editedOrder.updatedAt,
  });
  ensure('后续库存流水存在时安全拒绝修改旧采购单', result.status === 400 && /后续库存流水/.test(result.body?.error || ''), `${result.status} ${result.body?.error || ''}`);
  result = await api.call('PATCH', `/api/purchases/${firstOrder.id}`, { action: 'void' });
  ensure('后续库存流水存在时安全拒绝作废旧采购单', result.status === 400 && /后续库存流水/.test(result.body?.error || ''), `${result.status} ${result.body?.error || ''}`);
  const afterRejectedChanges = await getStock();
  ensure('被拦截的旧单改单/作废未改变当前库存和成本',
    closeEnough(afterRejectedChanges?.qty, afterLaterPurchase?.qty) && closeEnough(afterRejectedChanges?.cost, afterLaterPurchase?.cost) && closeEnough(afterRejectedChanges?.purchase_price, afterLaterPurchase?.purchase_price),
    `${JSON.stringify(afterLaterPurchase)} -> ${JSON.stringify(afterRejectedChanges)}`);

  result = await api.call('PATCH', `/api/purchases/${laterOrder.id}`, { action: 'void' });
  ensure('库存链尾采购单可正常作废', result.status === 200 && result.body?.order?.status === 'VOIDED', `${result.status} ${result.body?.error || ''}`);
  const afterVoid = await getStock();
  ensure('作废恢复至该采购单入库前库存、成本与最新采购价',
    closeEnough(afterVoid?.qty, afterEdit?.qty) && closeEnough(afterVoid?.cost, afterEdit?.cost) && closeEnough(afterVoid?.purchase_price, afterEdit?.purchase_price),
    `${JSON.stringify(afterEdit)} -> ${JSON.stringify(afterVoid)}`);
  const { rows: supplierRows } = await client.query('SELECT payable_balance::float8 AS payable FROM suppliers WHERE id = $1', [supplierId]);
  ensure('作废同时回滚该单新增的供应商应付', closeEnough(supplierRows[0]?.payable, 80), JSON.stringify(supplierRows[0]));
} finally {
  await client.end();
}
