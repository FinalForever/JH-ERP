import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { hasAtMostDecimalPlaces, isValidBusinessDate } from '../src/lib/input-bounds';
const routes = [
  'src/app/api/sales/route.ts', 'src/app/api/sales/[id]/route.ts',
  'src/app/api/purchases/route.ts', 'src/app/api/purchases/[id]/route.ts',
  'src/app/api/finance/orders/route.ts', 'src/app/api/finance/orders/[id]/route.ts',
];
test('v2.0.8-input-bounds: 严格拒绝无效/远未来日期，且保留历史回溯', () => {
  const now = new Date('2026-12-01T12:00:00Z');
  assert.equal(isValidBusinessDate('2026-02-28', now), true);
  assert.equal(isValidBusinessDate('1900-01-01', now), true);
  assert.equal(isValidBusinessDate('2031-12-01', now), true);
  assert.equal(isValidBusinessDate('2031-12-02', now), false);
  assert.equal(isValidBusinessDate('9999-12-31', now), false);
  assert.equal(isValidBusinessDate('2026-02-29', now), false);
  assert.equal(isValidBusinessDate('2026-2-01', now), false);
});
test('v2.0.8-input-bounds: 单据服务端创建/修改 schema 使用日期边界；销售导入逐单校验', () => {
  for (const file of routes) assert.match(readFileSync(join(process.cwd(), file), 'utf8'), /optionalBusinessDateSchema/);
  const imp = readFileSync(join(process.cwd(), 'src/app/api/sales/import/route.ts'), 'utf8');
  assert.match(imp, /isValidBusinessDate\(normalizedDate\)/);
});
test('v2.0.8-input-bounds: 销售/进货单价 schema 明确拒绝负值，数值 schema 拒绝非有限值', () => {
  for (const file of ['src/app/api/sales/route.ts','src/app/api/sales/[id]/route.ts','src/app/api/purchases/route.ts','src/app/api/purchases/[id]/route.ts']) {
    // v2.1.92：单价 schema 统一补 .finite()（清单 10 轮「数值 schema 拒绝非有限值」），负值仍由 min(0) 拒绝
    assert.match(readFileSync(join(process.cwd(), file), 'utf8'), /unitPrice:\s*z\.number\(\)\.finite\(\)\.min\(0/);
  }
});

test('销售导入拒绝会被数据库舍入为零的超精度数量', () => {
  assert.equal(hasAtMostDecimalPlaces(0.004, 2), false);
  assert.equal(hasAtMostDecimalPlaces(1.25, 2), true);
  assert.equal(hasAtMostDecimalPlaces(1.234, 2), false);
  assert.match(readFileSync(join(process.cwd(), 'src/app/api/sales/import/route.ts'), 'utf8'), /hasAtMostDecimalPlaces\(qty, 2\)/);
});

test('新账套与手动 seed 均默认禁止负库存', () => {
  const schema = readFileSync(join(process.cwd(), 'prisma/schema.prisma'), 'utf8');
  const seed = readFileSync(join(process.cwd(), 'prisma/seed.ts'), 'utf8');
  const init = readFileSync(join(process.cwd(), 'src/app/api/settings/system-init/route.ts'), 'utf8');
  assert.match(schema, /allowNegativeStock\s+Boolean\s+@default\(false\)/);
  assert.match(seed, /allowNegativeStock:\s*false/);
  assert.match(init, /allowNegativeStock:\s*false/);
});
