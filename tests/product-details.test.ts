import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { formatProductSpecification } from '../src/lib/product-specification';

test('商品多规格名称和规格值合并展示，普通规格不附加多规格名称', () => {
  assert.equal(formatProductSpecification('18cm / 20cm / 22cm', '尺寸', true), '尺寸：18cm / 20cm / 22cm');
  assert.equal(formatProductSpecification('', '尺寸', true, [{ specName: '18cm' }, { specName: '20cm' }]), '尺寸：18cm / 20cm');
  assert.equal(formatProductSpecification('2P/32A', '规格名称', false), '2P/32A');
  assert.equal(formatProductSpecification('', '尺寸', true), '尺寸');
  assert.equal(formatProductSpecification('', '', false), null);
});

test('v1.39 商品查看/编辑在独立标签页打开，不再替换商品列表', () => {
  const list = readFileSync(join(process.cwd(), 'src/components/modules/ProductsView.tsx'), 'utf8');
  const workspace = readFileSync(join(process.cwd(), 'src/components/ErpWorkspace.tsx'), 'utf8');
  // 列表本身不再内嵌编辑表单或详情弹窗
  assert.doesNotMatch(list, /if \(editing\)/);
  assert.doesNotMatch(list, /viewingProduct/);
  assert.match(list, /onClick=\{\(\) => onEditProduct\(p\)\}/);
  assert.match(list, /onClick=\{\(\) => onViewProduct\(p\)\}/);
  assert.match(list, /onClick=\{onCreateProduct\}/);
  // 工作区为每个商品开独立标签
  assert.match(workspace, /openTab\(`product-edit-\$\{product\.id\}`/);
  assert.match(workspace, /openTab\(`product-view-\$\{product\.id\}`/);
  assert.match(workspace, /openTab\(`product-copy-\$\{product\.id\}`/);
  assert.match(workspace, /<ProductEditor/);
  assert.match(workspace, /<ProductDetailView/);
});

test('v1.39 商品编辑页：最多两个辅单位、开单默认单位、按规格×单位的价格表', () => {
  const editor = readFileSync(join(process.cwd(), 'src/components/modules/ProductEditor.tsx'), 'utf8');
  assert.match(editor, /import \{ MAX_AUX_UNITS \} from '@\/lib\/order-units'/);
  assert.match(editor, /请选择开单默认单位/);
  assert.match(editor, /defaultSalesUnit/);
  assert.match(editor, /defaultPurchaseUnit/);
  assert.match(editor, /rows\.map\(\(r\) =>\s*unitRows\.map/);
  assert.match(editor, /自动生成/);
  // 修改已有规格时期初库存原样回传
  assert.match(editor, /initialStock: r\.id \? toStockNum\(r\.initialStock\) : toStockNum\(r\.stockQty\)/);
});
