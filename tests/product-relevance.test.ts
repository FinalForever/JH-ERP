import assert from 'node:assert/strict';
import test from 'node:test';
import { scoreProductRelevance, sortProductsByRelevance } from '../src/lib/product-relevance';

const candidates = [
  { id: 'tail-match', name: 'QA真机商品-20261128-19978', pinyin: 'qazj', updatedAt: new Date('2026-11-28T12:00:00Z') },
  { id: 'prefix-match', name: '789号商品', pinyin: '789hs', updatedAt: new Date('2026-11-28T10:00:00Z') },
  { id: 'exact', name: '789', updatedAt: new Date('2026-11-27T10:00:00Z') },
  { id: 'barcode', name: '条码商品', barcode: '789', updatedAt: new Date('2026-11-26T10:00:00Z') },
];

test('exact name and barcode match outrank prefix and weak substring matches', () => {
  const ranked = sortProductsByRelevance(candidates, '789');
  assert.deepEqual(ranked.map((product) => product.id), ['barcode', 'exact', 'prefix-match', 'tail-match']);
  assert.ok(scoreProductRelevance(candidates[0], '789') > scoreProductRelevance(candidates[1], '789'));
});

test('variant barcode, model, and specification can contribute relevant matches', () => {
  const variant = {
    id: 'variant-hit',
    name: '多规格商品',
    variants: [{ specName: '大号789', skuCode: 'MODEL-789', barcode: '690789' }],
  };
  const unrelated = { id: 'other', name: '另一商品' };
  assert.ok(scoreProductRelevance(variant, '690789') < scoreProductRelevance(unrelated, '690789'));
  assert.ok(scoreProductRelevance(variant, 'MODEL-789') < scoreProductRelevance(unrelated, 'MODEL-789'));
});

test('single-specification field participates in product relevance scoring', () => {
  const specMatch = { id: 'spec-match', name: '普通商品', spec: '12mm' };
  const unrelated = { id: 'unrelated', name: '其他商品' };
  assert.ok(scoreProductRelevance(specMatch, '12mm') < scoreProductRelevance(unrelated, '12mm'));
});
