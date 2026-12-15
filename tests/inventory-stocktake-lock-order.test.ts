import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const api = readFileSync('src/app/api/inventory/route.ts', 'utf8');
const salesApi = readFileSync('src/app/api/sales/route.ts', 'utf8');
const purchasesApi = readFileSync('src/app/api/purchases/route.ts', 'utf8');

test('stocktake locks deduplicated product ids in sorted order before touching any row', () => {
  assert.match(
    api,
    /for \(const productId of \[\.\.\.new Set\(parsed\.data\.items\.map\(\(row\) => row\.productId\)\)\]\.sort\(\)\) \{/,
    '商品行锁必须先去重、排序，再按固定顺序获取',
  );
  assert.match(
    api,
    /for \(const variantId of \[\.\.\.new Set\(parsed\.data\.items\.map\(\(row\) => row\.variantId\)\.filter\(\(id\): id is string => Boolean\(id\)\)\)\]\.sort\(\)\) \{/,
    '规格行锁必须先去重、排序，再按固定顺序获取',
  );
});

test('stocktake takes every product lock, then every variant lock, then processes items', () => {
  const productLockAt = api.indexOf('lockedProducts = new Map<string, LockedProduct>()');
  const variantLockAt = api.indexOf('lockedVariants = new Map<string, LockedVariant>()');
  const itemLoopAt = api.indexOf('for (const row of parsed.data.items) {');
  assert.ok(productLockAt > 0 && variantLockAt > productLockAt && itemLoopAt > variantLockAt,
    '加锁循环必须在逐行处理之前完成（两单相反顺序加锁会互相等待成死锁）');

  // 只有这两个确定性加锁点可以使用 FOR UPDATE；逐行处理里不能再单独取锁
  const lockStatements = api.match(/FOR UPDATE/g) ?? [];
  assert.equal(lockStatements.length, 2, `FOR UPDATE 只应出现在预加锁阶段，实际 ${lockStatements.length} 处`);
  const tail = api.slice(itemLoopAt);
  assert.doesNotMatch(tail, /FOR UPDATE/, '逐行处理阶段不得再取行锁');
});

test('stocktake keeps variant validation and decrypted spec naming after the refactor', () => {
  assert.match(api, /if \(p\.has_multi_spec && !row\.variantId\)/);
  assert.match(api, /const variant = decryptResultDeep\(variants\)\[0\]/);
  assert.match(api, /variantSpec = variant\.spec_name/);
  assert.match(api, /bookQty = round2\(variant\.stock_qty\)/);
});

test('stocktake lock ordering matches the sales and purchase posting paths', () => {
  assert.match(salesApi, /const uniqueProdIds = postsLedger \? sortedUniqueIds\(resolvedItems\.map\(\(i\) => i\.productId\)\) : \[\]/);
  assert.match(salesApi, /await lockProducts\(tx, uniqueProdIds\)/);
  assert.match(purchasesApi, /const productIds = \[\.\.\.new Set\(d\.items\.map\(\(item\) => item\.productId\)\)\]\.sort\(\)/);
  assert.match(purchasesApi, /\[\.\.\.new Set\(d\.items\.map\(\(item\) => item\.variantId\)\.filter\(\(v\): v is string => Boolean\(v\)\)\)\]\.sort\(\)/);
});
