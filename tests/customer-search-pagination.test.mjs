import assert from 'node:assert/strict';
import test from 'node:test';
import { readFileSync } from 'node:fs';
import { appendCustomerIdTieBreaker, buildCustomerSearchWhere, CUSTOMER_SEARCH_ID_FAST_PATH_LIMIT } from '../src/lib/customer-search.mjs';

const customerRoute = readFileSync('src/app/api/customers/route.ts', 'utf8');

test('customer search retains the bounded ID fast path when the match set is complete', () => {
  assert.deepEqual(
    buildCustomerSearchWhere({ ids: ['customer-a', 'customer-b'], truncated: false }, 'shop', false),
    { id: { in: ['customer-a', 'customer-b'] } },
  );
});

test('truncated customer search falls back to full name and pinyin substring conditions', () => {
  assert.deepEqual(
    buildCustomerSearchWhere({ ids: ['customer-a'], truncated: true }, 'shop', false),
    {
      OR: [
        { name: { contains: 'shop', mode: 'insensitive' } },
        { pinyin: { contains: 'shop', mode: 'insensitive' } },
      ],
    },
  );
});

test('sensitive phone and contact search is included only when authorized', () => {
  const withPermission = buildCustomerSearchWhere({ ids: [], truncated: true }, '138', true);
  assert.deepEqual(withPermission.OR.map((entry) => Object.keys(entry)[0]), ['name', 'pinyin', 'phone', 'contact']);
  const withoutPermission = buildCustomerSearchWhere({ ids: [], truncated: true }, '138', false);
  assert.deepEqual(withoutPermission.OR.map((entry) => Object.keys(entry)[0]), ['name', 'pinyin']);
});

test('customer default ordering appends a unique ascending ID key without reordering primary keys', () => {
  const orderBy = [{ debtBalance: 'desc' }, { isDefaultWalkIn: 'desc' }, { updatedAt: 'desc' }];
  appendCustomerIdTieBreaker(orderBy);
  assert.deepEqual(orderBy, [
    { debtBalance: 'desc' },
    { isDefaultWalkIn: 'desc' },
    { updatedAt: 'desc' },
    { id: 'asc' },
  ]);
});

test('customer route uses a 25,000-ID fast path, exact fallback, and stable default order', () => {
  assert.equal(CUSTOMER_SEARCH_ID_FAST_PATH_LIMIT, 25_000);
  assert.ok(20_051 <= CUSTOMER_SEARCH_ID_FAST_PATH_LIMIT);
  assert.match(customerRoute, /limitIds\(await searchCustomers\(auth\.user\.tenantSchema, q,[\s\S]*?\}\), CUSTOMER_SEARCH_ID_FAST_PATH_LIMIT\)/);
  assert.match(customerRoute, /Object\.assign\(where, buildCustomerSearchWhere\(matched, q, canViewCustomerPhone\)\)/);
  assert.match(customerRoute, /appendCustomerIdTieBreaker\(orderBy\)/);
});
