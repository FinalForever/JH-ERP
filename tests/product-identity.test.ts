import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  hasDuplicateProductIdentities,
  multiSpecParentKey,
  productIdentityKey,
  productIdentityKeys,
} from '../src/lib/product-identity';

describe('product identity uniqueness', () => {
  it('normalizes spacing and unicode forms before comparing identity fields', () => {
    assert.equal(
      productIdentityKey({ name: '  高压锅 ', spec: ' 35cm ', skuCode: ' M-01 ', brand: ' 恒昌 ' }),
      productIdentityKey({ name: '高压锅', spec: '35cm', skuCode: 'M-01', brand: '恒昌' })
    );
  });

  it('treats a product as duplicate only when name, spec, model and brand all match', () => {
    const original = { name: '高压锅', spec: '35cm', skuCode: 'M-01', brand: '恒昌' };
    assert.equal(hasDuplicateProductIdentities([original, { ...original }]), true);
    assert.equal(hasDuplicateProductIdentities([original, { ...original, spec: '40cm' }]), false);
    assert.equal(hasDuplicateProductIdentities([original, { ...original, skuCode: 'M-02' }]), false);
    assert.equal(hasDuplicateProductIdentities([original, { ...original, brand: '华兴' }]), false);
    assert.equal(hasDuplicateProductIdentities([original, { ...original, name: '压力锅' }]), false);
  });

  it('uses each enabled variant as the identity of a multi-spec product', () => {
    const existing = {
      name: '高压锅',
      spec: '35cm / 40cm',
      skuCode: null,
      brand: '恒昌',
      hasMultiSpec: true,
      variants: [
        { specName: '35cm', skuCode: 'M-35' },
        { specName: '40cm', skuCode: 'M-40' },
      ],
    };
    assert.deepEqual(productIdentityKeys(existing), [
      productIdentityKey({ name: '高压锅', spec: '35cm', skuCode: 'M-35', brand: '恒昌' }),
      productIdentityKey({ name: '高压锅', spec: '40cm', skuCode: 'M-40', brand: '恒昌' }),
    ]);
    assert.equal(
      multiSpecParentKey('高压锅', '恒昌', '尺寸'),
      multiSpecParentKey(' 高压锅 ', ' 恒昌 ', '尺寸')
    );
  });
});
