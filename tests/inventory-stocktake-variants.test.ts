import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

const view = readFileSync(resolve(process.cwd(), 'src/components/modules/InventoryView.tsx'), 'utf8');
const api = readFileSync(resolve(process.cwd(), 'src/app/api/inventory/route.ts'), 'utf8');

describe('inventory stocktake variant selection regression', () => {
  it('searches the full product index by keyword and supports barcode scanning without defaulting to the first 100 products', () => {
    assert.match(view, /params\.set\('q', productSearch\.trim\(\)\)/);
    assert.match(view, /搜索\/扫码商品（条码、名称、拼音或货号）/);
    assert.match(view, /onKeyDown=\{onEnterKeyDown\(\(\) =>/);
    assert.match(view, /product\.barcode === scanned \|\| product\.variants\?\.some\(\(variant\) => variant\.barcode === scanned\)/);
    assert.match(view, /<option value="">请选择商品<\/option>/);
    assert.doesNotMatch(view, /if \(d\.items\?\.\[0\] && !stProdId\)/);
  });

  it('requires explicit confirmation before applying stocktake changes', () => {
    assert.match(view, /await appConfirm\(`确认提交库存盘点/);
    assert.match(view, /if \(!\(await appConfirm\([\s\S]*?\)\)\) return;/);
  });

  it('offers enabled concrete variants and shows each variant stock instead of the parent total', () => {
    assert.match(view, /selectedProduct\?\.hasMultiSpec && \(/);
    assert.match(view, /selectedProduct\.variants \|\| \[\]\)\.filter\(\(variant\) => variant\.id && !variant\.isDisabled\)/);
    assert.match(view, /账面库存：\{variant\.stockQty\}/);
    assert.match(view, /selectedVariant\?\.stockQty/);
    assert.doesNotMatch(view, /账面库存：\{p\.stockQty[^}]*\}[^\n]*\n[^\n]*hasMultiSpec/);
  });

  it('sends the selected variantId only for multi-spec products; API accepts and validates it', () => {
    assert.match(view, /selectedProduct\?\.hasMultiSpec \? \{ variantId: stVariantId \} : \{\}/);
    assert.match(api, /variantId: z\.string\(\)\.optional\(\)\.nullable\(\)/);
    assert.match(api, /if \(p\.has_multi_spec && !row\.variantId\)/);
    assert.match(api, /bookQty = round2\(variant\.stock_qty\)/);
  });

  it('decrypts the selected variant name before storing the stocktake detail label', () => {
    assert.match(api, /const variant = decryptResultDeep\(variants\)\[0\]/);
    assert.match(api, /variantSpec = variant\.spec_name/);
    assert.doesNotMatch(api, /variantSpec = variants\[0\]\.spec_name/);
  });

  it('keeps ordinary single-spec stock display and submission without variantId', () => {
    assert.match(view, /账面库存：\$\{p\.stockQty\} \$\{p\.primaryUnit\}/);
    assert.match(view, /Number\(selectedProduct\?\.stockQty \?\? 0\)/);
    assert.match(view, /selectedProduct\?\.hasMultiSpec \? \{ variantId: stVariantId \} : \{\}/);
  });
});
