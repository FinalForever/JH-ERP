import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';

/**
 * v2.1.81：前端列表页统一请求/解析辅助 `fetchJson` 的行为，以及 7 个列表页确实改用了它。
 *
 * 旧写法 `const data = await res.json()` 在 5xx/503 返回 HTML 或空体时会抛出未捕获的
 * SyntaxError，或者把 `data.items` 读成 undefined 而把列表清成空状态——用户只看到「没有数据」。
 */

const views = [
  ['ProductsView', 'src/components/modules/ProductsView.tsx', /fetchJson<\{ items\?: ProductItem\[\]/],
  ['CustomersView', 'src/components/modules/CustomersView.tsx', /fetchJson<\{ items\?: CustomerItem\[\]/],
  ['FinanceView', 'src/components/modules/FinanceView.tsx', /fetchJson<\{ items\?: AccountItem\[\]/],
  ['FinanceOrderManager', 'src/components/modules/FinanceOrderManager.tsx', /fetchJson<\{ items\?: FinanceOrderDetail\[\]/],
  ['InventoryView', 'src/components/modules/InventoryView.tsx', /fetchJson<\{ items\?: Array<Record<string, unknown>>/],
  ['ReconciliationView', 'src/components/modules/ReconciliationView.tsx', /fetchJson<\{ items\?: SummaryRow\[\]/],
  ['AnalyticsView', 'src/components/modules/AnalyticsView.tsx', /fetchJson<AnalyticsData>/],
] as const;

function stubFetch(impl: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>) {
  const original = globalThis.fetch;
  globalThis.fetch = impl as typeof fetch;
  return () => {
    globalThis.fetch = original;
  };
}

test('fetchJson：2xx JSON 原样返回数据', async () => {
  const { fetchJson } = await import('../src/lib/client-fetch');
  const restore = stubFetch(async () => new Response(JSON.stringify({ items: [{ id: 'a' }], total: 1 }), { status: 200 }));
  try {
    const result = await fetchJson<{ items: Array<{ id: string }>; total: number }>('/api/products');
    assert.equal(result.ok, true);
    if (result.ok) {
      assert.equal(result.status, 200);
      assert.deepEqual(result.data.items, [{ id: 'a' }]);
    }
  } finally {
    restore();
  }
});

test('fetchJson：非 2xx 时返回服务端 error 文本，不抛异常', async () => {
  const { fetchJson } = await import('../src/lib/client-fetch');
  const restore = stubFetch(async () => new Response(JSON.stringify({ error: '检索索引已刷新，请重试' }), { status: 503 }));
  try {
    const result = await fetchJson('/api/sales', undefined, '加载销售单失败');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 503);
      assert.equal(result.error, '检索索引已刷新，请重试');
    }
  } finally {
    restore();
  }
});

test('fetchJson：5xx 返回 HTML 错误页时给出可读提示，不抛 JSON 解析异常', async () => {
  const { fetchJson } = await import('../src/lib/client-fetch');
  const restore = stubFetch(async () => new Response('<html><body>502 Bad Gateway</body></html>', { status: 502, headers: { 'Content-Type': 'text/html' } }));
  try {
    const result = await fetchJson('/api/customers', undefined, '加载客户列表失败');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 502);
      assert.match(result.error, /加载客户列表失败/);
      assert.match(result.error, /服务暂时不可用（HTTP 502）/);
    }
  } finally {
    restore();
  }
});

test('fetchJson：2xx 但响应体不是 JSON 时也算失败（不把 items 读成 undefined 清空列表）', async () => {
  const { fetchJson } = await import('../src/lib/client-fetch');
  const restore = stubFetch(async () => new Response('', { status: 200 }));
  try {
    const result = await fetchJson('/api/finance', undefined, '加载资金流水失败');
    assert.equal(result.ok, false);
    if (!result.ok) assert.match(result.error, /无法解析/);
  } finally {
    restore();
  }
});

test('fetchJson：网络异常返回 status 0 与原始原因', async () => {
  const { fetchJson } = await import('../src/lib/client-fetch');
  const restore = stubFetch(async () => {
    throw new TypeError('Failed to fetch');
  });
  try {
    const result = await fetchJson('/api/inventory', undefined, '加载库存流水失败');
    assert.equal(result.ok, false);
    if (!result.ok) {
      assert.equal(result.status, 0);
      assert.match(result.error, /Failed to fetch/);
    }
  } finally {
    restore();
  }
});

test('7 个列表页都用 fetchJson 加载列表，并在失败时提示且保留已有数据', () => {
  for (const [name, path, loaderPattern] of views) {
    const source = readFileSync(path, 'utf8');
    assert.match(source, /import \{ fetchJson \} from '@\/lib\/client-fetch';/, `${name} 必须引入公共请求辅助`);
    assert.match(source, loaderPattern, `${name} 的列表加载必须走 fetchJson`);
    assert.match(source, /if \(!res\.ok\) \{[\s\S]{0,240}?appAlert\(res\.error\);[\s\S]{0,120}?return;/, `${name} 失败时必须弹出明确错误并 return（保留当前列表）`);
    assert.doesNotMatch(source, /const data = await res\.json\(\);\s*\n\s*setItems\(data\.items \|\| \[\]\)/, `${name} 不得再用裸 res.json() 直接覆盖列表`);
  }
});
