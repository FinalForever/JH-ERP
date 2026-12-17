import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const route = readFileSync(join(process.cwd(), 'src/app/api/products/[id]/route.ts'), 'utf8');
const editor = readFileSync(join(process.cwd(), 'src/components/modules/ProductEditor.tsx'), 'utf8');

test('v2.0.8-product-stock: 编辑不以打开表单时的库存覆盖并发变动，缺失规格库存保持原值', () => {
  assert.match(editor, /stockQtyAtOpen: isEdit \? toStockNum\(r\.stockQtyAtOpen \?\? r\.stockQty\)/);
  assert.match(editor, /stockQtyAtOpen: isEdit \? toStockNum\(mainRow\.stockQtyAtOpen \?\? mainRow\.stockQty\)/);
  assert.match(route, /FROM products WHERE id = \$\{id\} FOR UPDATE/);
  assert.match(route, /body\.stockQtyAtOpen === undefined \|\| Math\.abs\(Number\(body\.stockQty\) - Number\(body\.stockQtyAtOpen\)\)/);
  assert.match(route, /stockQty: Number\(v\.stockQty \?\? originalVariant\?\.stockQty \?\? 0\)/);
  assert.match(route, /if \(!stockWasExplicitlyChanged\) vData\.stockQty = beforeQty/);
  assert.match(route, /stockWasExplicitlyChanged && Math\.abs\(afterQty - beforeQty\)/);
  assert.match(route, /changeQty: diff,[\s\S]*?beforeQty: oldStock,[\s\S]*?afterQty: body\.stockQty/);
});

test('多规格商品父库存总量不依赖管理员权限或客户端遗漏库存字段', () => {
  assert.match(route, /if \(body\.hasMultiSpec === true && nextHasMultiSpec && incomingVariants !== null\) \{[\s\S]*?const totalVariantStock = parentVariants\.reduce/);
  // v2.1.91（第 101 项）：成本重算改用 sensitive.costPrice 权限判定
  assert.match(route, /updateData\.stockQty = Math\.round\(totalVariantStock \* 100\) \/ 100;[\s\S]*?if \(canManageCostPrice\) \{/);
});
