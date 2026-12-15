import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { DEFAULT_SALES_PRICE_HINT_FIELDS, normalizeSalesPriceHintFields } from '../src/lib/sales-price-hint';
import { SETTINGS_FIELD_NAMES } from '../src/lib/settings-validation';
import { serializeSystemSettingsForClient } from '../src/lib/system-settings-response';

const settingsRoute = readFileSync('src/app/api/settings/route.ts', 'utf8');
const settingsFields = readFileSync('src/lib/settings-validation.ts', 'utf8');
const settingsView = readFileSync('src/components/modules/SettingsView.tsx', 'utf8');
const salesEditor = readFileSync('src/components/modules/SalesOrderEditor.tsx', 'utf8');

test('price hint fields accept only known keys and remove duplicates while allowing an empty selection', () => {
  assert.deepEqual(normalizeSalesPriceHintFields(['purchasePrice', 'wholesalePrice', 'purchasePrice']), ['purchasePrice', 'wholesalePrice']);
  assert.deepEqual(normalizeSalesPriceHintFields([]), []);
  assert.equal(normalizeSalesPriceHintFields(['untrustedField']), null);
  assert.equal(normalizeSalesPriceHintFields('purchasePrice'), null);
});

test('legacy settings without a saved preference keep every existing hint visible', () => {
  assert.deepEqual(DEFAULT_SALES_PRICE_HINT_FIELDS, ['wholesalePrice', 'retailPrice', 'lastSalePrice', 'historyRange', 'purchasePrice']);
  assert.deepEqual(
    serializeSystemSettingsForClient({ salesPriceHintFields: null }).salesPriceHintFields,
    DEFAULT_SALES_PRICE_HINT_FIELDS,
  );
});

test('settings UI exposes all existing hint rows and saves selections through the settings API allowlist', () => {
  assert.match(settingsView, /销售开单价格提示显示内容/);
  assert.match(settingsView, /SALES_PRICE_HINT_OPTIONS\.map/);
  assert.ok(SETTINGS_FIELD_NAMES.includes('salesPriceHintFields'));
  assert.match(settingsFields, /salesPriceHintFields:\s*z\.array\(z\.string\(\)\)\.max\(20\)/);
  assert.match(settingsRoute, /normalizeSalesPriceHintFields\(v\)/);
  assert.match(settingsRoute, /开单价格提示字段配置无效/);
});

test('sales tooltip follows configured fields, preserves permission-gated purchase price and uses a light theme', () => {
  assert.match(salesEditor, /salesPriceHintFields\.includes\('wholesalePrice'\)/);
  assert.match(salesEditor, /salesPriceHintFields\.includes\('retailPrice'\)/);
  assert.match(salesEditor, /salesPriceHintFields\.includes\('lastSalePrice'\)/);
  assert.match(salesEditor, /salesPriceHintFields\.includes\('historyRange'\)/);
  // v2.1.91（第 82 项）：进货价提示改按 sensitive.purchasePrice，不再是 role === 'ADMIN'
  assert.match(salesEditor, /salesPriceHintFields\.includes\('purchasePrice'\) && canSeePurchasePrice/);
  assert.match(salesEditor, /const canSeePurchasePrice = hasUserPermission\(user, 'sensitive\.purchasePrice'\);/);
  assert.match(salesEditor, /bg-sky-50/);
  assert.doesNotMatch(salesEditor, /w-52 bg-slate-800 text-white/);
});
