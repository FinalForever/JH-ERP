// v2.0.10+：通过真实采购/退货 HTTP API 与一次性 PostgreSQL，验收 FIFO 冲减欠款和超额退款指定资金账户。
// 用法：E2E_ADMIN_PASSWORD=... TEST_DATABASE_URL=... E2E_BASE=http://127.0.0.1:3011 node scripts/e2e/e2e-purchase-return-accounting.mjs
import { tenantDb } from './lib.mjs';

const BASE = process.env.E2E_BASE || 'http://127.0.0.1:3000';
const PASSWORD = process.env.E2E_ADMIN_PASSWORD;
const ACCOUNT = process.env.E2E_ACCOUNT || 'jiaheng';
if (!PASSWORD || !process.env.TEST_DATABASE_URL) {
  console.error('需要 E2E_ADMIN_PASSWORD 和 TEST_DATABASE_URL；请仅连接一次性/可丢弃的测试数据库。');
  process.exit(2);
}

let passed = 0;
let failed = 0;
function check(label, condition, extra = '') {
  if (condition) passed += 1;
  else failed += 1;
  console.log(`${condition ? 'PASS' : 'FAIL'}  ${label}${extra ? ` — ${extra}` : ''}`);
  if (!condition) process.exitCode = 1;
}
const closeEnough = (actual, expected, tolerance = 0.005) => Number.isFinite(Number(actual)) && Math.abs(Number(actual) - expected) <= tolerance;
function session() {
  const cookies = new Map();
  return {
    cookies,
    async call(method, path, body, extraHeaders = {}) {
      const headers = { origin: BASE, 'user-agent': 'JH-ERP purchase-return accounting E2E' , ...extraHeaders };
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (cookies.size) headers.cookie = [...cookies].map(([key, value]) => `${key}=${value}`).join('; ');
      const response = await fetch(`${BASE}${path}`, {
        method,
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        redirect: 'manual',
      });
      for (const cookie of response.headers.getSetCookie()) {
        const pair = cookie.split(';', 1)[0];
        const index = pair.indexOf('=');
        if (index > 0) cookies.set(pair.slice(0, index), pair.slice(index + 1));
      }
      const text = await response.text();
      let json;
      try { json = JSON.parse(text); } catch { json = text; }
      return { status: response.status, body: json };
    },
  };
}

const api = session();
const db = await tenantDb(ACCOUNT);
try {
  let response = await api.call('POST', '/api/auth/login', { account: ACCOUNT, username: 'admin', password: PASSWORD });
  check('合成账套管理员通过真实登录 API 建立会话', response.status === 200 && api.cookies?.size !== 0,
    `${response.status} ${response.body?.error || ''}`);

  const suffix = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`;
  response = await api.call('POST', '/api/suppliers', { name: `合成FIFO退货供应商-${suffix}` });
  const supplierId = response.body?.supplier?.id;
  check('经供应商 API 创建隔离的合成供应商', response.status === 201 && Boolean(supplierId), `${response.status} ${response.body?.error || ''}`);

  response = await api.call('POST', '/api/products', {
    name: `合成FIFO退货商品-${suffix}`,
    spec: '单一规格',
    skuCode: `RET-${suffix}`,
    brand: 'E2E合成数据',
    primaryUnit: '件',
    purchasePrice: 10,
    initialStock: 0,
    initialCost: 10,
    retailPrice: 20,
    wholesalePrice: 15,
  });
  const productId = response.body?.product?.id;
  check('经商品 API 创建库存为零的合成商品', response.status === 201 && Boolean(productId), `${response.status} ${response.body?.error || ''}`);

  const accountRows = await db.query(
    'SELECT id, balance::float8 AS balance FROM fund_accounts WHERE is_active = true ORDER BY is_default DESC, id ASC LIMIT 1',
  );
  const account = accountRows.rows[0];
  check('临时数据库中找到可用的退款资金账户', Boolean(account?.id) && Number(account?.balance) >= 100, JSON.stringify(account || null));
  const accountId = account?.id;
  let balanceBeforeSource = Number(account?.balance || 0);

  const item = (qty, unitPrice) => ({
    productId,
    productName: `合成FIFO退货商品-${suffix}`,
    spec: '单一规格',
    skuCode: `RET-${suffix}`,
    unit: '件',
    unitRate: 1,
    qty,
    unitPrice,
  });
  const purchase = async (date, qty, price, paidAmount = 0) => api.call('POST', '/api/purchases', {
    supplierId,
    orderDate: date,
    paidAmount,
    ...(paidAmount > 0 ? { accountId } : {}),
    items: [item(qty, price)],
  });

  response = await purchase('2026-11-10', 2, 10);
  const oldest = response.body?.order;
  check('创建最早一笔欠款采购单 $20', response.status === 201 && Boolean(oldest?.id) && closeEnough(oldest?.unpaidAmount, 20), `${response.status} ${response.body?.error || ''}`);
  response = await purchase('2026-11-20', 1, 10);
  const newer = response.body?.order;
  check('创建第二笔欠款采购单 $10', response.status === 201 && Boolean(newer?.id) && closeEnough(newer?.unpaidAmount, 10), `${response.status} ${response.body?.error || ''}`);

  const sourceResponse = await purchase('2026-11-30', 5, 20, 100);
  const source = sourceResponse.body?.order;
  check('创建 $100 全额已付的来源采购单，留出可退款余额', sourceResponse.status === 201 && Boolean(source?.id) && closeEnough(source?.unpaidAmount, 0), `${sourceResponse.status} ${sourceResponse.body?.error || ''}`);
  const sourceItemId = source?.items?.[0]?.id;
  const beforeReturn = await db.query('SELECT balance::float8 AS balance FROM fund_accounts WHERE id = $1', [accountId]);
  const balanceAfterSource = Number(beforeReturn.rows[0]?.balance);
  check('来源采购单随单付款 $100 已从资金账户扣除', closeEnough(balanceBeforeSource - balanceAfterSource, 100), `${balanceBeforeSource} -> ${balanceAfterSource}`);

  response = await api.call('GET', `/api/purchases/returns?sourceOrders=1&supplierId=${encodeURIComponent(supplierId)}`);
  const listedSource = response.body?.sourceOrders?.find((order) => order.id === source?.id);
  const listedAccount = response.body?.accounts?.find((entry) => entry.id === accountId);
  check('退货来源查询返回来源单、未退数量及可选退款账户', response.status === 200 && Number(listedSource?.items?.[0]?.remainingQty) === 5 && Boolean(listedAccount), `${response.status}; remaining=${listedSource?.items?.[0]?.remainingQty}; account=${Boolean(listedAccount)}`);

  const intent = {
    sourcePurchaseOrderId: source.id,
    accountId,
    remark: '合成 E2E：FIFO 欠款抵扣与超额退款到账户',
    items: [{ sourcePurchaseOrderItemId: sourceItemId, qty: 5 }],
  };
  const idempotencyKey = cryptoRandomUUID();
  response = await api.call('POST', '/api/purchases/returns', intent, { 'idempotency-key': idempotencyKey });
  const returned = response.body?.order;
  const returnId = returned?.id;
  check('采购退货 API 创建 $100 退货单', response.status === 200 && Boolean(returnId), `${response.status} ${response.body?.error || ''}`);
  check('API 结果金额拆分为 FIFO 抵欠款 $30 与现金退款 $70',
    closeEnough(returned?.totalAmount, 100) && closeEnough(returned?.debtOffsetAmount, 30) && closeEnough(returned?.cashRefundAmount, 70),
    JSON.stringify({ total: returned?.totalAmount, offset: returned?.debtOffsetAmount, cash: returned?.cashRefundAmount }));

  const allocationRows = await db.query(
    `SELECT a.purchase_order_id AS order_id, a.amount::float8 AS amount
       FROM purchase_return_debt_allocations a
       JOIN purchase_orders p ON p.id = a.purchase_order_id
      WHERE a.return_id = $1
      ORDER BY p.order_date ASC, p.created_at ASC, p.id ASC`,
    [returnId],
  );
  check('PostgreSQL 分摊明细严格按 FIFO：最早单 $20、次新单 $10',
    allocationRows.rows.length === 2 && allocationRows.rows[0].order_id === oldest?.id && closeEnough(allocationRows.rows[0].amount, 20)
      && allocationRows.rows[1].order_id === newer?.id && closeEnough(allocationRows.rows[1].amount, 10),
    JSON.stringify(allocationRows.rows));

  const balances = await db.query(
    `SELECT s.payable_balance::float8 AS supplier_payable,
            old.unpaid_amount::float8 AS oldest_unpaid,
            newer.unpaid_amount::float8 AS newer_unpaid,
            source.unpaid_amount::float8 AS source_unpaid,
            account.balance::float8 AS account_balance
       FROM suppliers s
       JOIN purchase_orders old ON old.id = $2
       JOIN purchase_orders newer ON newer.id = $3
       JOIN purchase_orders source ON source.id = $4
       JOIN fund_accounts account ON account.id = $5
      WHERE s.id = $1`,
    [supplierId, oldest?.id, newer?.id, source?.id, accountId],
  );
  const after = balances.rows[0];
  check('PostgreSQL 供应商应付及两笔 FIFO 单据欠款均降为 $0，已付来源单不变',
    closeEnough(after?.supplier_payable, 0) && closeEnough(after?.oldest_unpaid, 0) && closeEnough(after?.newer_unpaid, 0) && closeEnough(after?.source_unpaid, 0),
    JSON.stringify(after));
  check('超额 $70 只记入用户选择的资金账户', closeEnough(Number(after?.account_balance) - balanceAfterSource, 70),
    `${balanceAfterSource} -> ${after?.account_balance}; expected account=${accountId}`);

  const flowRows = await db.query(
    `SELECT account_id, amount::float8 AS amount, direction, flow_type, status
       FROM fund_flows WHERE purchase_return_id = $1`,
    [returnId],
  );
  const flow = flowRows.rows[0];
  check('PostgreSQL 只生成一条关联该退货的指定账户退款流水',
    flowRows.rows.length === 1 && flow.account_id === accountId && closeEnough(flow.amount, 70)
      && flow.direction === 'IN' && flow.flow_type === 'SUPPLIER_REFUND' && flow.status === 'COMPLETED',
    JSON.stringify(flowRows.rows));

  const stockRows = await db.query('SELECT stock_qty::float8 AS qty FROM products WHERE id = $1', [productId]);
  const inventoryRows = await db.query(
    "SELECT change_qty::float8 AS change_qty, biz_type FROM inventory_logs WHERE biz_id = $1",
    [returnId],
  );
  check('退货同时按 5 件扣减库存并写采购退货库存流水',
    closeEnough(stockRows.rows[0]?.qty, 3) && inventoryRows.rows.length === 1 && closeEnough(inventoryRows.rows[0].change_qty, -5)
      && inventoryRows.rows[0].biz_type === 'PURCHASE_RETURN',
    JSON.stringify({ stock: stockRows.rows[0], inventory: inventoryRows.rows }));

  response = await api.call('GET', `/api/purchases/returns/${encodeURIComponent(returnId)}`);
  check('退货详情 API 能读取 FIFO 分摊与指定退款账户', response.status === 200 && response.body?.order?.accountId === accountId
    && response.body?.order?.allocations?.length === 2, `${response.status}; allocations=${response.body?.order?.allocations?.length}`);

  response = await api.call('POST', '/api/purchases/returns', intent, { 'idempotency-key': idempotencyKey });
  const replayFlows = await db.query('SELECT count(*)::int AS n FROM fund_flows WHERE purchase_return_id = $1', [returnId]);
  const replayAccount = await db.query('SELECT balance::float8 AS balance FROM fund_accounts WHERE id = $1', [accountId]);
  check('相同幂等键重试返回原退货单且不重复入账', response.status === 200 && response.body?.replayed === true
    && response.body?.order?.id === returnId && Number(replayFlows.rows[0]?.n) === 1
    && closeEnough(replayAccount.rows[0]?.balance, after?.account_balance),
    `HTTP ${response.status}; replayed=${response.body?.replayed}; flows=${replayFlows.rows[0]?.n}`);
} catch (error) {
  failed += 1;
  process.exitCode = 1;
  console.error('E2E abort:', error?.stack || error);
} finally {
  await db.end().catch(() => {});
  console.log(`E2E summary: ${passed}/${passed + failed} passed, ${failed} failed`);
}

function cryptoRandomUUID() {
  return globalThis.crypto.randomUUID();
}
