import assert from 'node:assert/strict';
import test from 'node:test';

import { resolveLineTaxCode } from '../src/lib/line-tax-code';

/**
 * v2.1.78：销售 Excel 导出的「税收分类编码」列按「规格优先、商品回退」取值。
 *
 * 销售明细表没有 taxCode 列，编码只在商品主数据（`ProductVariant.taxCode` 明文 /
 * `Product.taxCode` 密文），而明细与规格之间只有 `variantId`。税控编码是按规格维护的，
 * 所以这一行的规格有编码就必须用它；规格没填或这一行没有规格时才退回商品编码。
 */
test('明细行税收编码：规格编码优先，规格未填或没有规格时回退商品编码', () => {
  // 1. 有规格且规格有编码：必须用规格的（即使商品级也有编码）
  assert.equal(
    resolveLineTaxCode({
      variantId: 'v2',
      product: {
        taxCode: '1090101020000000000',
        variants: [
          { id: 'v1', taxCode: '1090101010000000000' },
          { id: 'v2', taxCode: '1090202000000000000' },
        ],
      },
    }),
    '1090202000000000000',
  );

  // 2. 有规格但规格没填编码（null / 空串）：回退商品编码
  assert.equal(
    resolveLineTaxCode({ variantId: 'v1', product: { taxCode: '1090101020000000000', variants: [{ id: 'v1', taxCode: null }] } }),
    '1090101020000000000',
  );
  assert.equal(
    resolveLineTaxCode({ variantId: 'v1', product: { taxCode: '1090101020000000000', variants: [{ id: 'v1', taxCode: '' }] } }),
    '1090101020000000000',
  );

  // 3. 单规格商品（明细不带 variantId）：用商品编码
  assert.equal(resolveLineTaxCode({ variantId: null, product: { taxCode: '1090101020000000000' } }), '1090101020000000000');
  assert.equal(resolveLineTaxCode({ product: { taxCode: '1090101020000000000' } }), '1090101020000000000');

  // 4. 规格 ID 在商品规格里找不到（数据陈旧 / 规格已删）：回退商品编码，不能因此整列空白
  assert.equal(
    resolveLineTaxCode({ variantId: 'gone', product: { taxCode: '1090101020000000000', variants: [{ id: 'v1', taxCode: 'X' }] } }),
    '1090101020000000000',
  );

  // 5. 都没有编码 / 没有商品：空串（导出单元格留空，不写 undefined）
  assert.equal(resolveLineTaxCode({ variantId: 'v1', product: { taxCode: null, variants: [{ id: 'v1', taxCode: null }] } }), '');
  assert.equal(resolveLineTaxCode({ variantId: 'v1', product: null }), '');
  assert.equal(resolveLineTaxCode({}), '');
});
