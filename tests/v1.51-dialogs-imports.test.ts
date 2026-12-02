import assert from 'node:assert/strict';
import { readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { normalizeImportDate, resolveImportUnit } from '../src/lib/import-helpers';

function walk(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const full = join(dir, name);
    return statSync(full).isDirectory() ? walk(full) : [full];
  });
}

test('v1.51 全站不再使用浏览器原生 alert / confirm / prompt', () => {
  const offenders = walk(join(process.cwd(), 'src'))
    .filter((f) => /\.(tsx?|jsx?)$/.test(f) && !f.endsWith('app-dialog.ts'))
    .filter((f) => /(^|[^\w.$])(window\.)?(alert|confirm|prompt)\(/m.test(readFileSync(f, 'utf8')));
  assert.deepEqual(offenders, []);
  const layout = readFileSync(join(process.cwd(), 'src/app/layout.tsx'), 'utf8');
  assert.match(layout, /<AppDialogHost \/>/);
});

test('v1.51 导入日期只接受明确的年月日', () => {
  assert.equal(normalizeImportDate('2026-11-01'), '2026-11-01');
  assert.equal(normalizeImportDate('2026/11/1'), '2026-11-01');
  assert.equal(normalizeImportDate('2026.1.5'), '2026-01-05');
  assert.equal(normalizeImportDate('2026年11月1日'), '2026-11-01');
  assert.equal(normalizeImportDate('46327'), '2026-11-01');
  assert.equal(normalizeImportDate('2026-02-30'), null);
  assert.equal(normalizeImportDate('11/01/2026'), null);
  assert.equal(normalizeImportDate('昨天'), null);
});

test('v1.51 销售导入单位按商品档案换算，未知单位拒绝', () => {
  const units = { 个: 1, 箱: 12 };
  assert.deepEqual(resolveImportUnit(units, '个', ''), { unit: '个', rate: 1 });
  assert.deepEqual(resolveImportUnit(units, '个', '箱'), { unit: '箱', rate: 12 });
  assert.equal(resolveImportUnit(units, '个', '件'), null);
});

test('v1.51 商品联想支持上下键、Enter、Escape 的键盘选择', () => {
  const sales = readFileSync(join(process.cwd(), 'src/components/modules/SalesOrderEditor.tsx'), 'utf8');
  const purchases = readFileSync(join(process.cwd(), 'src/components/modules/PurchasesView.tsx'), 'utf8');
  for (const source of [sales, purchases]) {
    assert.match(source, /const \[activeSuggestionIdx, setActiveSuggestionIdx\] = useState\(-1\)/);
    assert.match(source, /ArrowDown/);
    assert.match(source, /ArrowUp/);
    assert.match(source, /role="listbox"/);
    assert.match(source, /role="option"/);
  }
  assert.match(sales, /handleProductSuggestionKeyDown/);
  assert.match(purchases, /handlePurchaseSuggestionKeyDown/);
});

test('v1.51 销售导入日期留空拒绝，不再自动回落到当天', () => {
  const route = readFileSync(join(process.cwd(), 'src/app/api/sales/import/route.ts'), 'utf8');
  assert.match(route, /const normalizedDate = normalizeImportDate\(rawDate\)/);
  assert.match(route, /日期「\$\{rawDate \|\| '（留空）'\}」/);
  assert.doesNotMatch(route, /new Date\(Date\.now\(\) \+ 8 \* 3600000\)\.toISOString\(\)\.slice\(0, 10\)/);
  assert.match(route, /留空或无法识别的日期会报错，不会自动改成今天/);
});
