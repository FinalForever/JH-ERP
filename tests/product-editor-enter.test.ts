import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const editor = readFileSync('src/components/modules/ProductEditor.tsx', 'utf8');
const safety = readFileSync('src/components/NumericInputSafety.tsx', 'utf8');
const layout = readFileSync('src/app/layout.tsx', 'utf8');

test('商品编辑表单拦截扫码枪 Enter，不能隐式保存并关闭', () => {
  assert.match(editor, /onKeyDownCapture=\{\(event\) => \{/);
  assert.match(editor, /event\.key !== 'Enter'/);
  assert.match(editor, /event\.preventDefault\(\);/);
  assert.doesNotMatch(editor, /event\.stopPropagation\(\);/);
  assert.match(editor, /<form onSubmit=\{handleSave\} onKeyDownCapture=/);
});

test('数字框聚焦全选且滚轮不改变当前值，并在应用根布局全局启用', () => {
  assert.match(safety, /target\.type !== 'number'/);
  assert.match(safety, /target\.type = 'text'/);
  assert.match(safety, /target\.select\(\)/);
  assert.match(safety, /target\.type = 'number'/);
  assert.match(safety, /document\.addEventListener\('focusout', onFocusOut, true\)/);
  assert.match(layout, /<NumericInputSafety \/>/);
});
