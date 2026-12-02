import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { hasNameConflict, normalizeUniqueName } from '../src/lib/name-identity';

describe('unique master-data names', () => {
  it('normalizes surrounding/repeated whitespace and Unicode compatibility forms', () => {
    assert.equal(normalizeUniqueName('  ＡＣＭＥ　商贸  '), normalizeUniqueName('acme 商贸'));
  });

  it('detects same customer/supplier names while allowing different names', () => {
    assert.equal(hasNameConflict('华兴商贸', ['  华兴商贸  ']), true);
    assert.equal(hasNameConflict('华兴商贸', ['华新商贸']), false);
    assert.equal(hasNameConflict('', ['']), false);
  });

  it('treats normalized role and fund-account names as the same identity', () => {
    assert.equal(hasNameConflict('  Ｃａｓｈ　 Box  ', ['cash box']), true);
    assert.equal(hasNameConflict('门店   管理员', ['门店 管理员']), true);
  });
});
