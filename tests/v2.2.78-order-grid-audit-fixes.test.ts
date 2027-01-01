import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';

const read = (p: string) => readFileSync(join(process.cwd(), p), 'utf8');
const sales = read('src/components/modules/SalesOrderEditor.tsx');
const purchases = read('src/components/modules/PurchasesView.tsx');
const css = read('src/app/globals.css');

for (const [label, src, blankFn] of [
  ['销售开单', sales, 'isBlankSalesGridRow'],
  ['进货开单', purchases, 'isBlankPurchaseGridRow'],
] as const) {
  test(`${label}：插行/删行会清掉历史价浮层下标并取消旧的失焦关闭定时器`, () => {
    // B1：行下标变化后历史价浮层不能留在错误行
    const insertStart = src.indexOf('function insertBlankRowBelow');
    const removeStart = src.indexOf('function removeRow');
    assert.ok(insertStart >= 0 && removeStart > insertStart);
    const insertBody = src.slice(insertStart, removeStart);
    const removeBody = src.slice(removeStart, removeStart + 900);
    assert.match(insertBody, /clearTimeout\(blurCloseTimerRef\.current\)/);
    assert.match(removeBody, /clearTimeout\(blurCloseTimerRef\.current\)/);
    // B2：失焦关闭定时器改为 ref 保存，新行聚焦（searchProductsForRow）时取消旧定时器
    assert.match(src, /const blurCloseTimerRef = useRef<ReturnType<typeof setTimeout> \| null>\(null\)/);
    assert.doesNotMatch(src, /onBlur=\{\(\) => setTimeout\(\(\) => setActiveRowIdx/);
    const searchStart = src.indexOf('function searchProductsForRow');
    assert.ok(searchStart >= 0);
    assert.match(src.slice(searchStart, searchStart + 700), /clearTimeout\(blurCloseTimerRef\.current\)/);
    // 只剩 1 行时：空行禁用 -，非空行允许点 - 清空
    assert.match(src, new RegExp(`disabled=\\{rows\\.length <= 1 && ${blankFn}\\(row\\)\\}`));
  });

  test(`${label}：列锁定按字段语义判断，不随自定义列顺序绕过`, () => {
    assert.doesNotMatch(src, /productNameColIdx/);
    assert.doesNotMatch(src, /colIdx > productNameColIdx/);
    assert.match(src, /!row\.productName\.trim\(\) && col\.key !== 'productName'/);
  });
}

test('销售开单：插行/删行清掉 priceHintIdx，清空商品名时重置折扣与备注', () => {
  const removeStart = sales.indexOf('function removeRow');
  const removeBody = sales.slice(removeStart, removeStart + 900);
  assert.match(removeBody, /setPriceHintIdx\(null\)/);
  const insertStart = sales.indexOf('function insertBlankRowBelow');
  assert.match(sales.slice(insertStart, removeStart), /setPriceHintIdx\(null\)/);
  const clears = sales.match(/discountPercent: '100', remark: ''/g) || [];
  assert.ok(clears.length >= 2, '桌面端与手机端清空商品名时都重置折扣与备注');
});

test('进货开单：清空商品名时重置备注', () => {
  assert.match(purchases, /customAttrs: \{\}, remark: '' \}/);
});

test('开单明细表 CSS：Firefox 固定隐藏步进器，无 hover 设备步进箭头常显且行号按钮放大', () => {
  const firefoxBlock = css.slice(css.indexOf('@supports (-moz-appearance: none)'));
  const firefoxEnd = firefoxBlock.indexOf('}');
  assert.ok(firefoxEnd > 0);
  const firefoxHead = firefoxBlock.slice(0, firefoxBlock.indexOf('\n}\n') + 3);
  assert.match(firefoxHead, /appearance: textfield/);
  assert.doesNotMatch(firefoxHead, /appearance: auto|-moz-appearance: auto/);
  const hoverNone = css.slice(css.indexOf('@media (hover: none)', css.indexOf('.jh-order-grid')));
  const hoverNoneBlock = hoverNone.slice(0, hoverNone.indexOf('\n}\n') + 3);
  assert.match(hoverNoneBlock, /::-webkit-inner-spin-button\s*\{\s*opacity: 0\.85/);
  assert.match(hoverNoneBlock, /\.jh-row-action-btn\s*\{\s*width: 22px;\s*height: 22px;/);
  assert.match(hoverNoneBlock, /gap: 4px/);
});
