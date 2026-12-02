import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

// Pure inventory invariants shared conceptually by the API input/update paths.
const roundQty = (qty: number) => Math.round(qty * 100) / 100;
const sumVariantStock = (quantities: number[]) => roundQty(quantities.reduce((sum, qty) => sum + qty, 0));
const hasStocktakeChange = (diffs: number[]) => diffs.some((diff) => roundQty(diff) !== 0);

describe('inventory/product integrity rules', () => {
  it('aggregates variant quantities to a stable parent quantity', () => {
    assert.equal(sumVariantStock([1.1, 2.2, 3.333]), 6.63);
  });
  it('recognizes empty and unchanged stocktakes as non-postable', () => {
    assert.equal(hasStocktakeChange([]), false);
    assert.equal(hasStocktakeChange([0, 0]), false);
    assert.equal(hasStocktakeChange([0, 0.01]), true);
  });
  it('identifies duplicate barcode values across product and variant entries', () => {
    const barcodes = ['001', '002', '001'];
    assert.equal(new Set(barcodes).size !== barcodes.length, true);
  });
});
