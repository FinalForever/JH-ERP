import assert from 'node:assert/strict';
import test from 'node:test';
import {
  assertConfiguredOrderUnit,
  calculateOrderLineTotals,
  getProductOrderUnitOptions,
  getPurchaseUnitPrice,
  getSalesUnitPrice,
  withHistoricalOrderUnit,
} from '../src/lib/order-units';

const product = {
  primaryUnit: '件',
  multiUnits: [
    { unit: '箱', rate: 12, purchasePrice: 108, retailPrice: 180, wholesalePrice: 150 },
    { unit: '托', rate: 0, purchasePrice: 0 },
    { unit: '件', rate: 5 },
  ],
  purchasePrice: 10,
  retailPrice: 20,
  wholesalePrice: 16,
};

test('only saved, valid product units are selectable and configured prices take precedence', () => {
  const options = getProductOrderUnitOptions(product);
  assert.deepEqual(options.map(({ unit, rate }) => ({ unit, rate })), [
    { unit: '件', rate: 1 },
    { unit: '箱', rate: 12 },
  ]);
  assert.equal(getPurchaseUnitPrice(options[1], 10), 108);
  assert.equal(getSalesUnitPrice(options[1], 16), 150);
  assert.equal(getProductOrderUnitOptions(product, null, false).length, 1);
});

test('variant sub-price unit conversion and price override product unit details', () => {
  const options = getProductOrderUnitOptions(product, {
    purchasePrice: 11,
    retailPrice: 22,
    wholesalePrice: 17,
    subPrices: [{ unit: '箱', rate: 10, purchasePrice: 95, wholesalePrice: 135 }],
  });
  assert.equal(options[1].rate, 10);
  assert.equal(getPurchaseUnitPrice(options[1], 11), 95);
  assert.equal(getSalesUnitPrice(options[1], 17), 135);
});

test('configured unit validation rejects arbitrary units and mismatched rates but permits unchanged history', () => {
  const options = getProductOrderUnitOptions(product);
  assert.equal(assertConfiguredOrderUnit(product, null, '箱', 12).unit, '箱');
  assert.throws(() => assertConfiguredOrderUnit(product, null, '打', 12), /不是该商品已配置的单位/);
  assert.throws(() => assertConfiguredOrderUnit(product, null, '箱', 10), /换算率不匹配/);
  assert.throws(() => assertConfiguredOrderUnit(product, null, '箱', 12, false), /不是该商品已配置的单位/);
  const historical = withHistoricalOrderUnit(options, '箱旧制', 6);
  assert.equal(assertConfiguredOrderUnit(product, null, '箱旧制', 6, true, { unit: '箱旧制', rate: 6 }).rate, 6);
  assert.throws(() => assertConfiguredOrderUnit(product, null, '箱旧制', 6), /不是该商品已配置的单位/);
});

test('line amount uses entered-unit quantity and price while inventory uses converted base quantity', () => {
  const line = calculateOrderLineTotals({ qty: 2, unitRate: 12, unitPrice: 108, discountPercent: 90 });
  assert.deepEqual(line, { qty: 2, baseQty: 24, unitRate: 12, unitPrice: 108, amount: 194.4 });
  assert.throws(() => calculateOrderLineTotals({ qty: 0.004, unitRate: 1, unitPrice: 1000 }), /最多支持 2 位小数/);
  assert.throws(() => calculateOrderLineTotals({ qty: 1.234, unitRate: 1, unitPrice: 1000 }), /最多支持 2 位小数/);
  const fractional = calculateOrderLineTotals({ qty: 0.01, unitRate: 1, unitPrice: 1000 });
  assert.equal(fractional.qty, 0.01);
  assert.equal(fractional.amount, 10);
  assert.throws(() => calculateOrderLineTotals({ qty: 2, unitRate: 0, unitPrice: 20 }), /换算率必须大于 0/);
  assert.throws(() => calculateOrderLineTotals({ qty: 0, unitRate: 1, unitPrice: 20 }), /数量必须大于 0/);
});
