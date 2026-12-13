import test from 'node:test';
import assert from 'node:assert/strict';
import { isDecimalInRange, isDecimalValue, isNonNegativeDecimal } from '../src/lib/decimal-validation';

test('Decimal(12,2) accepts boundaries and rejects excess scale or overflow', () => {
  assert.equal(isDecimalValue(9_999_999_999.99, 12, 2), true);
  assert.equal(isDecimalValue(10_000_000_000, 12, 2), false);
  assert.equal(isDecimalValue(1.001, 12, 2), false);
  assert.equal(isDecimalValue(-1.25, 12, 2), true);
  assert.equal(isDecimalValue(Infinity, 12, 2), false);
});

test('non-negative values and bounded discount checks preserve requested semantics', () => {
  assert.equal(isNonNegativeDecimal(0, 12, 2), true);
  assert.equal(isNonNegativeDecimal(-0.01, 12, 2), false);
  assert.equal(isDecimalValue(9_999_999_999.9999, 14, 4), true);
  assert.equal(isDecimalValue(10_000_000_000, 14, 4), false);
  assert.equal(isDecimalInRange(100, 0, 100, 5, 2), true);
  assert.equal(isDecimalInRange(100.01, 0, 100, 5, 2), false);
});
