import assert from 'node:assert/strict';
import test from 'node:test';
import { validateSettingsPatch } from '../src/lib/settings-validation';

const validUpload = '/api/uploads/123e4567-e89b-12d3-a456-426614174000.png';

test('settings PATCH accepts supported decimal boundaries and valid partial updates', () => {
  for (const n of [0, 4]) {
    assert.equal(validateSettingsPatch({ priceDecimals: n }).success, true);
    assert.equal(validateSettingsPatch({ qtyDecimals: n, shopName: '店铺' }).success, true);
  }
  assert.deepEqual(validateSettingsPatch({ shopName: '新店名' }), { success: true, data: { shopName: '新店名' } });
  assert.equal(validateSettingsPatch({ shopLogoUrl: validUpload }).success, true);
  assert.equal(validateSettingsPatch({ shopLogoUrl: `${validUpload}?w=160` }).success, true);
  assert.equal(validateSettingsPatch({ shopStampUrl: null }).success, true);
  assert.equal(validateSettingsPatch({ shopStampUrl: '' }).success, true);
});

test('settings PATCH rejects unsupported decimal values without accepting a partial write', () => {
  for (const n of [-1, 5, 1.5, '2', NaN]) {
    assert.equal(validateSettingsPatch({ priceDecimals: n }).success, false, `priceDecimals=${String(n)}`);
    assert.equal(validateSettingsPatch({ qtyDecimals: n }).success, false, `qtyDecimals=${String(n)}`);
  }
  assert.equal(validateSettingsPatch({ shopName: 'should not save', qtyDecimals: 5 }).success, false);
});

test('settings PATCH accepts only strict app-upload image paths for logo and stamp', () => {
  for (const value of [
    'https://example.com/logo.png', '//example.com/logo.png', 'http://example.com/logo.png',
    'javascript:alert(1)', '/api/uploads/not-a-uuid.png',
    '/api/uploads/123e4567-e89b-12d3-a456-426614174000.pdf',
    '/api/uploads/123e4567-e89b-12d3-a456-426614174000.png?x=1',
  ]) {
    assert.equal(validateSettingsPatch({ shopLogoUrl: value }).success, false, String(value));
    assert.equal(validateSettingsPatch({ shopStampUrl: value }).success, false, String(value));
  }
});

test('settings PATCH validates scalar, enum, and JSON configuration formats', () => {
  for (const patch of [
    { enableMultiUnit: 'true' }, { defaultUnit: '' }, { orgEmail: 'not-an-email' },
    { priceRefMode: 'HISTORY' }, { roundingRule: 'UP' },
    { productFieldConfig: { barcode: 'yes' } },
    { productFieldConfig: { customAttributes: [{ id: 'x', name: 'x', type: 'script', options: [], enabled: true }] } },
    { salesPriceHintFields: 'purchasePrice' },
  ]) assert.equal(validateSettingsPatch(patch).success, false, JSON.stringify(patch));
  assert.equal(validateSettingsPatch({ productFieldConfig: { barcode: true, customAttributes: [] } }).success, true);
  assert.equal(validateSettingsPatch({ salesPriceHintFields: ['purchasePrice'] }).success, true);
  assert.equal(validateSettingsPatch({ unknownSetting: true }).success, false);
});
