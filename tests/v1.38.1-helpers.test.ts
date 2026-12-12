import assert from 'node:assert/strict';
import test from 'node:test';
import { join, resolve } from 'node:path';
import { normalizeBarcode, normalizeBarcodeFields } from '../src/lib/barcode-normalize';
import { calculateWeightedVariantCost } from '../src/lib/product-cost';
import { searchCustomerPicker } from '../src/lib/customer-picker';
import { resolvePrismaRuntimePaths } from '../src/lib/prisma-cli-path';

test('v1.38.1 条码规范化：首尾空白去除，空值归一为空', () => {
  assert.equal(normalizeBarcode('  690123  '), '690123');
  assert.equal(normalizeBarcode('\t690123\n'), '690123');
  assert.equal(normalizeBarcode('   '), null);
  assert.equal(normalizeBarcode(null), null);
});

test('v1.38.1 JSON中的主单位、辅单位与规格条码统一规范化', () => {
  assert.deepEqual(
    normalizeBarcodeFields({
      barcode: ' MAIN ',
      multiUnits: [{ unit: '箱', barcode: ' BOX ' }],
      variants: [{ barcode: ' VARIANT ', subPrices: [{ barcode: ' CASE ' }] }],
      remark: ' barcode text is not a barcode field ',
    }),
    {
      barcode: 'MAIN',
      multiUnits: [{ unit: '箱', barcode: 'BOX' }],
      variants: [{ barcode: 'VARIANT', subPrices: [{ barcode: 'CASE' }] }],
      remark: ' barcode text is not a barcode field ',
    }
  );
});

test('v1.38.1 多规格父成本按库存加权，零库存使用既定回退成本', () => {
  assert.equal(
    calculateWeightedVariantCost([
      { stockQty: 10, initialCost: 2, purchasePrice: 3 },
      { stockQty: 10, initialCost: 10, purchasePrice: 11 },
    ]),
    6
  );
  assert.equal(
    calculateWeightedVariantCost([
      { stockQty: 10, initialCost: 2, purchasePrice: 3 },
      { stockQty: 10, initialCost: 14, purchasePrice: 15 },
    ]),
    8
  );
  assert.equal(calculateWeightedVariantCost([{ stockQty: 0, initialCost: 2, purchasePrice: 3 }], 7.25), 7.25);
});

test('v1.38.1 客户选择器按名称/拼音筛选并限制渲染结果', () => {
  const customers = Array.from({ length: 1210 }, (_, index) => ({
    id: String(index),
    name: index === 1000 ? '测试客户' : `客户${index}`,
    pinyin: index === 1000 ? 'ceshikehu' : `kehu${index}`,
  }));
  const all = searchCustomerPicker(customers, '');
  assert.equal(all.matches.length, 1210);
  assert.equal(all.visible.length, 50);
  assert.equal(all.truncated, true);
  const byName = searchCustomerPicker(customers, '测试客户');
  assert.deepEqual(byName.visible.map((customer) => customer.id), ['1000']);
  const byPinyin = searchCustomerPicker(customers, 'CESHI');
  assert.deepEqual(byPinyin.visible.map((customer) => customer.id), ['1000']);
  assert.equal(searchCustomerPicker(customers, '不存在').matches.length, 0);
});

test('v1.38.1 standalone租户创建从父目录解析Prisma CLI与schema', () => {
  const appRoot = resolve('e2e-app-root');
  const expected = {
    cliPath: join(appRoot, 'node_modules', 'prisma', 'build', 'index.js'),
    schemaPath: join(appRoot, 'prisma', 'schema.prisma'),
    configPath: join(appRoot, 'prisma.config.ts'),
  };
  const existingFiles = new Set(Object.values(expected));
  assert.deepEqual(
    resolvePrismaRuntimePaths(join(appRoot, '.next', 'standalone'), (candidate) => existingFiles.has(candidate)),
    expected
  );
  assert.equal(
    resolvePrismaRuntimePaths(join(appRoot, '.next', 'standalone'), (candidate) => candidate === expected.cliPath),
    null
  );
});

test('v1.39 开单默认单位与单位价格 0 视为未设置', async () => {
  const { pickDefaultUnitOption, getSalesUnitPrice, getPurchaseUnitPrice } = await import('../src/lib/order-units');
  const options = [
    { unit: '个', rate: 1, wholesalePrice: 10, retailPrice: 12, purchasePrice: 6 },
    { unit: '箱', rate: 12, wholesalePrice: 0, retailPrice: 0, purchasePrice: 0 },
    { unit: '件', rate: 48, wholesalePrice: 450, retailPrice: 0, purchasePrice: 280 },
  ];
  assert.equal(pickDefaultUnitOption(options, '箱').unit, '箱');
  assert.equal(pickDefaultUnitOption(options, '已删除单位').unit, '个');
  assert.equal(pickDefaultUnitOption(options, null).unit, '个');
  assert.equal(getSalesUnitPrice(options[1], 10), 120);
  assert.equal(getSalesUnitPrice(options[2], 10), 450);
  assert.equal(getPurchaseUnitPrice(options[1], 6), 72);
  assert.equal(getPurchaseUnitPrice(options[2], 6), 280);
});

test('v1.50 附件随数据库一起加密备份，恢复时校验并解包到空目录', async () => {
  const { readFileSync } = await import('node:fs');
  const backup = readFileSync(join(process.cwd(), 'backup/backup.sh'), 'utf8');
  const restore = readFileSync(join(process.cwd(), 'backup/restore.sh'), 'utf8');
  const compose = readFileSync(join(process.cwd(), 'docker-compose.yaml'), 'utf8');
  assert.match(compose, /- \.\/uploads:\/uploads:ro/);
  assert.match(backup, /uploads\.tar\.gz\.enc/);
  assert.match(backup, /--exclude='\.image-cache'/);
  assert.match(restore, /verify "\$UPLOADS_ENC"/);
  assert.match(restore, /不是空目录；拒绝覆盖/);
});

test('v1.50 辅助单位上限前后端统一为 MAX_AUX_UNITS', async () => {
  const { readFileSync } = await import('node:fs');
  const { MAX_AUX_UNITS } = await import('../src/lib/order-units');
  assert.equal(MAX_AUX_UNITS, 2);
  const create = readFileSync(join(process.cwd(), 'src/app/api/products/route.ts'), 'utf8');
  const update = readFileSync(join(process.cwd(), 'src/app/api/products/[id]/route.ts'), 'utf8');
  assert.match(create, /\.max\(MAX_AUX_UNITS/);
  assert.match(update, /body\.multiUnits\.length > MAX_AUX_UNITS/);
});

test('v1.50 采购联想走轻量接口；客户下拉改为服务端搜索', async () => {
  const { readFileSync } = await import('node:fs');
  const purchases = readFileSync(join(process.cwd(), 'src/components/modules/PurchasesView.tsx'), 'utf8');
  const sales = readFileSync(join(process.cwd(), 'src/components/modules/SalesOrderEditor.tsx'), 'utf8');
  assert.match(purchases, /\/api\/products\/quick-price\?for=purchase/);
  assert.doesNotMatch(sales, /customers\?all=1/);
  assert.match(sales, /\/api\/customers\?q=\$\{encodeURIComponent\(query\)\}/);
});
