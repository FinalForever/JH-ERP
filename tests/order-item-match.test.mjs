import assert from 'node:assert/strict';
import test from 'node:test';
import { ORDER_MATCH_MAX_IDS, resolveOrderIdsByProducts } from '../src/lib/order-item-match.mjs';

function fakeItems(rows, calls = []) {
  return {
    groupBy: async (args) => {
      calls.push(args);
      return rows;
    },
    calls,
  };
}

test('按商品反查单据只查一次明细表，并用 (productId, orderId) 分组去重', async () => {
  const items = fakeItems([{ orderId: 'po-1' }, { orderId: 'po-2' }]);
  const result = await resolveOrderIdsByProducts(items, ['prod-1', 'prod-1', 'prod-2']);
  assert.deepEqual(result, { ids: ['po-1', 'po-2'], truncated: false });
  assert.equal(items.calls.length, 1, '每个请求只解析一次');
  assert.deepEqual(items.calls[0], {
    by: ['orderId'],
    where: { productId: { in: ['prod-1', 'prod-2'] } },
    orderBy: { orderId: 'asc' },
    take: ORDER_MATCH_MAX_IDS + 1,
  });
});

test('没有命中商品时不查数据库', async () => {
  const items = fakeItems([], []);
  assert.deepEqual(await resolveOrderIdsByProducts(items, []), { ids: [], truncated: false });
  assert.deepEqual(await resolveOrderIdsByProducts(items, undefined), { ids: [], truncated: false });
  assert.equal(items.calls.length, 0);
});

test('命中单据超过上限时不做截断使用，让调用方回退到子查询以保持总数精确', async () => {
  const rows = Array.from({ length: 4 }, (_, i) => ({ orderId: `po-${i}` }));
  const items = fakeItems(rows);
  assert.deepEqual(await resolveOrderIdsByProducts(items, ['prod-1'], { max: 3 }), { ids: [], truncated: true });
  assert.equal(items.calls[0].take, 4, '多取一行用于判断是否超限');

  // 刚好等于上限时不截断
  const exact = fakeItems(rows.slice(0, 3));
  assert.deepEqual(await resolveOrderIdsByProducts(exact, ['prod-1'], { max: 3 }), {
    ids: ['po-0', 'po-1', 'po-2'],
    truncated: false,
  });
});

test('商品 ID 本身超过上限时直接回退，不生成超大 IN 列表', async () => {
  const items = fakeItems([]);
  const many = Array.from({ length: ORDER_MATCH_MAX_IDS + 1 }, (_, i) => `prod-${i}`);
  assert.deepEqual(await resolveOrderIdsByProducts(items, many), { ids: [], truncated: true });
  assert.equal(items.calls.length, 0);
});

test('过滤空值并保持输入顺序，避免 where 里出现空字符串外键', async () => {
  const items = fakeItems([{ orderId: 'po-1' }]);
  await resolveOrderIdsByProducts(items, ['prod-2', '', null, undefined, 'prod-1', 'prod-2']);
  assert.deepEqual(items.calls[0].where, { productId: { in: ['prod-2', 'prod-1'] } });
});
